import { and, eq, files, fileReferences, guestFileBindings, isNull, spaceAuditEvents, spaceFileCleanupTasks, spaceFiles, spacePostAttachments, sql, tableFileReferences, type TenantContext, type TenantTransaction, withTenantTransaction } from '@suzubase/db';
import { attachmentKey, localAttachmentStorage, spaceAttachmentKey, type StorageAdapter } from './storage';

export interface FileRetention {
  deletedHours: number;
  temporaryHours: number;
}

/**
 * SPA-CODE-02: cleanup outcomes are auditable in the same ledger as the
 * user-driven space file actions (space_audit_events). The insert rides
 * the same (sub)transaction as the state change it records, so a cleanup
 * success is audited exactly once -- a rolled-back pass leaves no event,
 * and a completed pass is never a candidate again.
 */
function auditSpaceCleanup(tx: TenantTransaction, context: TenantContext, action: string,
  spaceId: string, details: Record<string, unknown>) {
  return tx.insert(spaceAuditEvents).values({
    tenantId: context.tenantId, spaceId, appId: null, actorId: context.userId, action, details,
  });
}

export async function cleanupFiles(context: TenantContext, retention: FileRetention,
  storage: StorageAdapter = localAttachmentStorage()) {
  return withTenantTransaction(context, async (tx) => {
    const candidates = await tx.select().from(files).where(and(
      eq(files.tenantId, context.tenantId), isNull(files.purgedAt), eq(files.referenceCount, 0),
      sql`NOT EXISTS (SELECT 1 FROM ${fileReferences}
        WHERE ${fileReferences.tenantId} = ${files.tenantId} AND ${fileReferences.appId} = ${files.appId}
        AND ${fileReferences.fileId} = ${files.id})`,
      sql`NOT EXISTS (SELECT 1 FROM ${tableFileReferences}
        WHERE ${tableFileReferences.tenantId} = ${files.tenantId} AND ${tableFileReferences.appId} = ${files.appId}
        AND ${tableFileReferences.fileId} = ${files.id})`,
      sql`((${files.state} = 'DELETED' AND ${files.deletedAt} <= now() - make_interval(hours => ${retention.deletedHours}))
        OR (${files.state} = 'TEMPORARY' AND ${files.createdAt} <= now() - make_interval(hours => ${retention.temporaryHours}))
        OR (${files.state} = 'READY' AND EXISTS (SELECT 1 FROM ${guestFileBindings}
          WHERE ${guestFileBindings.tenantId} = ${files.tenantId} AND ${guestFileBindings.fileId} = ${files.id}
          AND ${guestFileBindings.expiresAt} <= now())))`,
    )).orderBy(files.createdAt, files.id).limit(100).for('update', { skipLocked: true });
    const result = { expiredTemporary: 0, purgedDeleted: 0, expiredGuestStaged: 0, failed: 0 };
    for (const file of candidates) {
      const key = attachmentKey(file.tenantId, file.appId, file.id);
      try {
        await tx.transaction(async (item) => {
          await storage.removeIncomplete(key);
          await item.update(files).set({
            state: 'DELETED', purgedAt: sql`clock_timestamp()`, deletedAt: file.deletedAt ?? sql`clock_timestamp()`,
          }).where(and(eq(files.tenantId, file.tenantId), eq(files.appId, file.appId), eq(files.id, file.id)));
          await item.delete(guestFileBindings).where(and(
            eq(guestFileBindings.tenantId, file.tenantId), eq(guestFileBindings.fileId, file.id)));
        });
        if (file.state === 'TEMPORARY') result.expiredTemporary++;
        else if (file.state === 'READY') result.expiredGuestStaged++;
        else result.purgedDeleted++;
      } catch (error) {
        result.failed++;
        console.error('Attachment cleanup failed', { tenantId: file.tenantId, fileId: file.id, error });
      }
    }
    // Sweep expired bindings whose file is already gone or purged (the
    // per-file pass above removes the bindings of files it purges). A
    // binding whose file is still live and unpurged keeps its row so a
    // failed purge can be retried on the next pass.
    await tx.delete(guestFileBindings).where(and(
      eq(guestFileBindings.tenantId, context.tenantId),
      sql`${guestFileBindings.expiresAt} <= now()`,
      sql`NOT EXISTS (SELECT 1 FROM ${files}
        WHERE ${files.tenantId} = ${guestFileBindings.tenantId} AND ${files.id} = ${guestFileBindings.fileId}
        AND ${files.purgedAt} IS NULL AND ${files.state} IN ('READY', 'TEMPORARY'))`,
    ));
    return result;
  });
}

export interface SpaceFileCleanupResult {
  expiredStaged: number;
  purgedDeleted: number;
  failed: number;
}

/**
 * R7 wave 2 (SPA): space-file retention, mirroring cleanupFiles semantics.
 * Staged uploads that were never activated expire with the temporary
 * window: the reference is released and the object removed in the same
 * pass. Files released by post edit/delete (state DELETED) keep their
 * bytes for the deleted retention window, then are purged. Active files
 * are never candidates: post/space visibility governs readability, not
 * retention.
 */
export async function cleanupSpaceFiles(context: TenantContext, retention: FileRetention,
  storage: StorageAdapter = localAttachmentStorage()) {
  return withTenantTransaction(context, async (tx) => {
    const result: SpaceFileCleanupResult = { expiredStaged: 0, purgedDeleted: 0, failed: 0 };
    const purgeRow = async (item: TenantTransaction, file: typeof spaceFiles.$inferSelect) => {
      await storage.removeIncomplete(spaceAttachmentKey(file.tenantId, file.spaceId, file.id));
      await item.update(spaceFiles).set({
        state: 'DELETED', purgedAt: sql`clock_timestamp()`,
        deletedAt: file.deletedAt ?? sql`clock_timestamp()`,
      }).where(and(
        eq(spaceFiles.tenantId, file.tenantId), eq(spaceFiles.spaceId, file.spaceId),
        eq(spaceFiles.id, file.id),
      ));
    };
    const stagedExpired = await tx.select().from(spaceFiles).where(and(
      eq(spaceFiles.tenantId, context.tenantId), isNull(spaceFiles.purgedAt),
      sql`EXISTS (SELECT 1 FROM ${spacePostAttachments}
        WHERE ${spacePostAttachments.tenantId} = ${spaceFiles.tenantId}
        AND ${spacePostAttachments.fileId} = ${spaceFiles.id}
        AND ${spacePostAttachments.state} = 'staged'
        AND ${spacePostAttachments.createdAt} <= now() - make_interval(hours => ${retention.temporaryHours}))`,
    )).orderBy(spaceFiles.createdAt, spaceFiles.id).limit(100).for('update', { skipLocked: true });
    for (const file of stagedExpired) {
      try {
        await tx.transaction(async (item) => {
          await purgeRow(item, file);
          await item.update(spacePostAttachments).set({
            state: 'released', releasedAt: sql`clock_timestamp()`,
          }).where(and(
            eq(spacePostAttachments.tenantId, file.tenantId),
            eq(spacePostAttachments.fileId, file.id), eq(spacePostAttachments.state, 'staged'),
          ));
          await auditSpaceCleanup(item, context, 'space.file.expired', file.spaceId, {
            fileId: file.id, reason: 'staged-expired', result: 'purged',
          });
        });
        result.expiredStaged++;
      } catch (error) {
        result.failed++;
        console.error('Space attachment cleanup failed', { tenantId: file.tenantId, fileId: file.id, error });
      }
    }
    const deletedExpired = await tx.select().from(spaceFiles).where(and(
      eq(spaceFiles.tenantId, context.tenantId), isNull(spaceFiles.purgedAt),
      eq(spaceFiles.state, 'DELETED'),
      sql`${spaceFiles.deletedAt} <= now() - make_interval(hours => ${retention.deletedHours})`,
    )).orderBy(spaceFiles.createdAt, spaceFiles.id).limit(100).for('update', { skipLocked: true });
    for (const file of deletedExpired) {
      try {
        await tx.transaction(async (item) => {
          await purgeRow(item, file);
          await auditSpaceCleanup(item, context, 'space.file.purged', file.spaceId, {
            fileId: file.id, reason: 'deleted-retention', result: 'purged',
          });
        });
        result.purgedDeleted++;
      } catch (error) {
        result.failed++;
        console.error('Space attachment cleanup failed', { tenantId: file.tenantId, fileId: file.id, error });
      }
    }
    return result;
  });
}

/**
 * R7 wave 2 (SPA): work off the persistent space-purge storage cleanup
 * queue. A task completes only when the object is verifiably absent
 * (exists() throws on any non-ENOENT error, so an unknown storage state
 * can never sign completion). Failures retry on later passes; a task
 * that fails 10 times is parked as FAILED with its error recorded.
 */
export async function processSpaceFileCleanup(context: TenantContext,
  storage: StorageAdapter = localAttachmentStorage()) {
  return withTenantTransaction(context, async (tx) => {
    const tasks = await tx.select().from(spaceFileCleanupTasks).where(and(
      eq(spaceFileCleanupTasks.tenantId, context.tenantId),
      eq(spaceFileCleanupTasks.state, 'PENDING'),
    )).orderBy(spaceFileCleanupTasks.createdAt, spaceFileCleanupTasks.id)
      .limit(100).for('update', { skipLocked: true });
    let done = 0;
    let failed = 0;
    for (const task of tasks) {
      try {
        await storage.removeIncomplete(task.storageKey);
        if (await storage.exists(task.storageKey)) {
          throw new Error('Storage object still present after removal');
        }
        await tx.update(spaceFileCleanupTasks).set({
          state: 'DONE', completedAt: sql`clock_timestamp()`, error: null,
        }).where(and(
          eq(spaceFileCleanupTasks.tenantId, task.tenantId),
          eq(spaceFileCleanupTasks.id, task.id),
        ));
        await auditSpaceCleanup(tx, context, 'space.file.cleanup-done', task.spaceId, {
          fileId: task.fileId, taskId: task.id, reason: 'space-purge', result: 'done',
        });
        done++;
      } catch (error) {
        failed++;
        const attempts = task.attempts + 1;
        await tx.update(spaceFileCleanupTasks).set({
          attempts,
          error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
          state: attempts >= 10 ? 'FAILED' : 'PENDING',
        }).where(and(
          eq(spaceFileCleanupTasks.tenantId, task.tenantId),
          eq(spaceFileCleanupTasks.id, task.id),
        ));
        console.error('Space file cleanup task failed', { tenantId: task.tenantId, taskId: task.id, error });
      }
    }
    return { done, failed, pending: tasks.length - done - failed };
  });
}
