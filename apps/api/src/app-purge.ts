import { randomUUID } from 'node:crypto';
import {
  ConflictException, Controller, ForbiddenException, Get, Injectable, NotFoundException,
  Param, Post, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, apiTokens, appPurgeTaskFiles, appPurgeTasks, apps, eq, files, isNull, portalAuditEvents, portalVersions,
  recordReferences, records, runtimeIndexes, searchDocuments, spaces, sql, tenantMembers, TenantContext, TenantTransaction,
  withTenantTransaction, type AppPurgeTaskStep, type PortalPage,
} from '@suzubase/db';
import { AuthorizationService } from './authorization';
import { AppSchemaService } from './app-schema';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { attachmentKey, localAttachmentStorage, type StorageAdapter } from './storage';
import { writeTenantAudit } from './tenant-audit';
import { identifier, parseInput, postgresErrorCode } from './validation';

// R7 wave 2 (Q11): permanent purge of a soft-deleted application as a
// leased, checkpointed task. State machine:
//   PENDING -> RUNNING -> (VERIFYING) -> COMPLETED
//   RUNNING -> FAILED_RETRYABLE (transient failure; resume at checkpoint)
//   RUNNING -> MANUAL (inbound references appeared, or the application
//   left the recycle bin; a human retries after resolving the cause)
// Steps: references -> database -> files -> portals -> verify.
// Execution is fenced by a lease token exactly like bulk delete: every
// progress/final write must prove it still owns the task. The API drives a
// task synchronously on demand; the worker drives queued tasks in its
// maintenance cycle through the same drive() core (worker contexts are
// system principals, so authorization lives in the API methods only).

type Task = typeof appPurgeTasks.$inferSelect;
type Step = AppPurgeTaskStep;

export interface PurgeProblem {
  kind: 'record-reference' | 'field-reference';
  appId: string;
  appName: string;
  appDeleted: boolean;
  fieldId?: string;
  dependency?: string;
}

const ACTIVE_STATUSES = sql`${appPurgeTasks.status} IN ('PENDING', 'RUNNING', 'VERIFYING')`;

// The database step itself runs through the SECURITY DEFINER function
// public.purge_application_data (migration 0076): the runtime role holds
// no DELETE grant on the core record/schema tables by design -- the same
// pattern as purge_imported_app for staged imports. The function clears
// every per-application table in FK-safe order after checking the
// application is still in the recycle bin.

@Injectable()
export class AppPurgeService {
  private readonly storage: StorageAdapter = localAttachmentStorage();

  constructor(
    private readonly authorization: AuthorizationService,
    private readonly schema: AppSchemaService,
  ) {}

  private async requirePurgeAccess(tx: TenantTransaction, context: TenantContext) {
    if (!await this.authorization.requireRecycleAccess(tx, context)) {
      throw new ForbiddenException('Permission denied');
    }
  }

  private async isTenantAdmin(tx: TenantTransaction, context: TenantContext) {
    const [member] = await tx.select({ isAdmin: tenantMembers.isAdmin }).from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
      isNull(tenantMembers.disabledAt),
    ));
    return Boolean(member?.isAdmin);
  }

  /** Q11-CODE-02: one authorization rule for list / execute / retry --
   * recycle access alone never suffices. While the application row exists
   * the caller must manage it (the tenant-admin disposition fallback for
   * space-orphaned applications mirrors restore/create). Once the row is
   * gone, the task snapshot governs: its creator or a tenant admin. */
  private async taskActionAllowed(tx: TenantTransaction, context: TenantContext,
    appId: string, tasks: Task[]): Promise<boolean> {
    try {
      await this.schema.managedApp(tx, context, appId, true);
      return true;
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
    }
    const [row] = await tx.select({ deletedAt: apps.deletedAt, spaceId: apps.spaceId }).from(apps).where(and(
      eq(apps.tenantId, context.tenantId), eq(apps.id, appId),
    ));
    if (row) {
      // Q11-CODE-02-R1: the tenant-admin fallback exists ONLY for the
      // deleted-space orphan case the normal management scope cannot
      // reach. A soft-deleted application in a live space never
      // qualifies, whatever else made managedApp fail.
      if (!row.deletedAt || !row.spaceId) return false;
      const [space] = await tx.select({ deletedAt: spaces.deletedAt }).from(spaces).where(and(
        eq(spaces.tenantId, context.tenantId), eq(spaces.id, row.spaceId),
      ));
      return Boolean(space?.deletedAt) && await this.isTenantAdmin(tx, context);
    }
    if (!tasks.length) return false;
    return tasks.some((task) => task.createdBy === context.userId)
      || await this.isTenantAdmin(tx, context);
  }

  /** Inbound references that block a permanent purge. Unlike the schema
   * editor's inboundReferences() (live dependents only), a purge is blocked
   * by dependents in ANY lifecycle state -- a soft-deleted dependent still
   * holds the reference and would resurrect broken. */
  async inboundProblems(tx: TenantTransaction, context: TenantContext, appId: string): Promise<PurgeProblem[]> {
    const problems: PurgeProblem[] = [];
    const recordRefs = await tx.select({
      sourceAppId: recordReferences.appId, appName: apps.name,
      appDeleted: sql<boolean>`${apps.deletedAt} IS NOT NULL`,
    }).from(recordReferences)
      .innerJoin(apps, and(eq(apps.tenantId, recordReferences.tenantId), eq(apps.id, recordReferences.appId)))
      .where(and(
        eq(recordReferences.tenantId, context.tenantId), eq(recordReferences.targetAppId, appId),
        sql`${recordReferences.appId} <> ${appId}`,
      ));
    const seenRecord = new Set<string>();
    for (const row of recordRefs) {
      if (seenRecord.has(row.sourceAppId)) continue;
      seenRecord.add(row.sourceAppId);
      problems.push({ kind: 'record-reference', appId: row.sourceAppId, appName: row.appName, appDeleted: row.appDeleted });
    }
    const others = await tx.select({
      id: apps.id, name: apps.name, deletedAt: apps.deletedAt, version: apps.publishedSchemaVersion,
    }).from(apps).where(and(eq(apps.tenantId, context.tenantId), sql`${apps.id} <> ${appId}`));
    for (const other of others) {
      const versions = new Set([other.version]);
      const bound = await tx.selectDistinct({ version: records.schemaVersion }).from(records)
        .where(and(eq(records.tenantId, context.tenantId), eq(records.appId, other.id)));
      for (const { version } of bound) versions.add(version);
      for (const version of versions) {
        const definitions = await this.schema.getFields(tx, context, other.id, version);
        for (const field of definitions) {
          const config = field.lookup ?? field.related;
          if (config?.appId !== appId) continue;
          problems.push({
            kind: 'field-reference', appId: other.id, appName: other.name,
            appDeleted: Boolean(other.deletedAt), fieldId: field.fieldId,
            dependency: field.lookup ? 'lookup' : 'related',
          });
        }
      }
    }
    return problems;
  }

  async create(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requirePurgeAccess(tx, context);
      let app: typeof apps.$inferSelect;
      try {
        app = await this.schema.managedApp(tx, context, appId, true);
      } catch (error) {
        if (!(error instanceof NotFoundException)) throw error;
        // Q11 disposition (as in changeLifecycle): an application in a
        // deleted space is outside the management scope, but purge is the
        // only remaining disposition for it -- a tenant administrator with
        // recycle access may create the task.
        const [row] = await tx.select().from(apps).where(and(
          eq(apps.tenantId, context.tenantId), eq(apps.id, appId), sql`${apps.deletedAt} IS NOT NULL`,
        ));
        const [space] = row?.spaceId ? await tx.select({ status: spaces.status }).from(spaces).where(and(
          eq(spaces.tenantId, context.tenantId), eq(spaces.id, row.spaceId),
        )) : [];
        const [member] = await tx.select({ isAdmin: tenantMembers.isAdmin }).from(tenantMembers).where(and(
          eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
          isNull(tenantMembers.disabledAt),
        ));
        if (!row || space?.status !== 'deleted' || !member?.isAdmin) throw error;
        app = row;
      }
      // Q11-P2-01: the bin membership requirement is explicit, not a side
      // effect of stepReferences parking the task in MANUAL later.
      if (!app.deletedAt) throw new ConflictException('Application is not in the recycle bin');
      const problems = await this.inboundProblems(tx, context, appId);
      if (problems.length) throw new ConflictException({ message: 'Dependency check failed', problems });
      try {
        const [task] = await tx.insert(appPurgeTasks).values({
          tenantId: context.tenantId, appId, appCode: app.code, appName: app.name, createdBy: context.userId,
        }).returning();
        await writeTenantAudit(tx, context, 'app.purge.create', 'app', appId, { taskId: task!.id });
        return task!;
      } catch (error) {
        if (postgresErrorCode(error) === '23505') {
          throw new ConflictException('A purge task is already active for this application');
        }
        throw error;
      }
    });
  }

  async list(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requirePurgeAccess(tx, context);
      const tasks = await tx.select().from(appPurgeTasks).where(and(
        eq(appPurgeTasks.tenantId, context.tenantId), eq(appPurgeTasks.appId, appId),
      )).orderBy(sql`${appPurgeTasks.createdAt} DESC`).limit(50);
      // After completion the application row is gone; the task list is the
      // audit trail, readable under the unified task authorization.
      if (!await this.taskActionAllowed(tx, context, appId, tasks)) {
        throw new NotFoundException('Permission denied');
      }
      return tasks;
    });
  }

  async retry(context: TenantContext, appId: string, taskId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requirePurgeAccess(tx, context);
      const [task] = await tx.select().from(appPurgeTasks).where(and(
        eq(appPurgeTasks.tenantId, context.tenantId), eq(appPurgeTasks.appId, appId), eq(appPurgeTasks.id, taskId),
      ));
      if (!task) throw new NotFoundException('Purge task not found');
      if (!await this.taskActionAllowed(tx, context, appId, [task])) {
        throw new NotFoundException('Permission denied');
      }
      if (task.status !== 'FAILED_RETRYABLE' && task.status !== 'MANUAL') {
        throw new ConflictException('Only a failed or manually-held purge task can be retried');
      }
      const [row] = await tx.update(appPurgeTasks).set({
        status: 'PENDING', error: null, leaseToken: null, leaseExpiresAt: null,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(appPurgeTasks.tenantId, context.tenantId), eq(appPurgeTasks.id, taskId),
        eq(appPurgeTasks.status, task.status),
      )).returning();
      if (!row) throw new ConflictException('Purge task changed while retrying');
      await writeTenantAudit(tx, context, 'app.purge.retry', 'app', appId, { taskId });
      return row;
    });
  }

  /** API entry: authorize, then drive the task to a terminal or held state. */
  async execute(context: TenantContext, appId: string, taskId: string) {
    await withTenantTransaction(context, async (tx) => {
      await this.requirePurgeAccess(tx, context);
      const [task] = await tx.select().from(appPurgeTasks).where(and(
        eq(appPurgeTasks.tenantId, context.tenantId), eq(appPurgeTasks.appId, appId), eq(appPurgeTasks.id, taskId),
      ));
      if (!task) throw new NotFoundException('Purge task not found');
      if (!await this.taskActionAllowed(tx, context, appId, [task])) {
        throw new NotFoundException('Permission denied');
      }
    });
    return this.drive(context, appId, taskId);
  }

  /** Worker entry: drive queued tasks for one tenant (system principal). */
  async processPending(context: TenantContext, limit = 3) {
    const queued = await withTenantTransaction(context, async (tx) => tx.select({
      id: appPurgeTasks.id, appId: appPurgeTasks.appId,
    }).from(appPurgeTasks).where(and(
      eq(appPurgeTasks.tenantId, context.tenantId), eq(appPurgeTasks.status, 'PENDING'),
    )).orderBy(appPurgeTasks.createdAt).limit(limit));
    let processed = 0;
    for (const { id, appId } of queued) {
      try {
        await this.drive(context, appId, id);
        processed++;
      } catch {
        // A busy or vanished task must not stop the maintenance cycle.
      }
    }
    return processed;
  }

  private leaseLost() {
    return new ConflictException('Purge task lease was lost during execution');
  }

  private async claim(context: TenantContext, appId: string, taskId: string, leaseToken: string) {
    return withTenantTransaction(context, async (tx) => {
      const [current] = await tx.select().from(appPurgeTasks).where(and(
        eq(appPurgeTasks.tenantId, context.tenantId), eq(appPurgeTasks.appId, appId), eq(appPurgeTasks.id, taskId),
      ));
      if (!current) throw new NotFoundException('Purge task not found');
      if (current.status === 'COMPLETED') return { kind: 'done' as const, task: current };
      if (current.status === 'MANUAL') {
        throw new ConflictException('Purge task is held for manual disposition; retry it to requeue');
      }
      const [row] = await tx.update(appPurgeTasks).set({
        status: 'RUNNING', leaseToken, leaseExpiresAt: sql`clock_timestamp() + interval '10 minutes'`,
        error: null, updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(appPurgeTasks.tenantId, context.tenantId), eq(appPurgeTasks.appId, appId), eq(appPurgeTasks.id, taskId),
        sql`(${appPurgeTasks.status} IN ('PENDING', 'FAILED_RETRYABLE')
          OR (${appPurgeTasks.status} IN ('RUNNING', 'VERIFYING') AND ${appPurgeTasks.leaseExpiresAt} < clock_timestamp()))`,
      )).returning();
      if (!row) return { kind: 'busy' as const, task: current };
      return { kind: 'claimed' as const, task: row };
    });
  }

  /** Fenced in-transaction guard: extends the lease and proves ownership. */
  private async leaseGuard(tx: TenantTransaction, context: TenantContext, taskId: string, leaseToken: string) {
    const rows = await tx.update(appPurgeTasks).set({
      leaseExpiresAt: sql`clock_timestamp() + interval '10 minutes'`,
    }).where(and(
      eq(appPurgeTasks.tenantId, context.tenantId), eq(appPurgeTasks.id, taskId),
      eq(appPurgeTasks.leaseToken, leaseToken),
      sql`${appPurgeTasks.status} IN ('RUNNING', 'VERIFYING')`,
    )).returning({ id: appPurgeTasks.id });
    if (!rows.length) throw this.leaseLost();
  }

  private async updateTaskInTx(tx: TenantTransaction, context: TenantContext, taskId: string,
    leaseToken: string, values: Record<string, unknown>) {
    const [row] = await tx.update(appPurgeTasks).set({
      ...(values as Partial<Task>), updatedAt: sql`clock_timestamp()`,
    }).where(and(
      eq(appPurgeTasks.tenantId, context.tenantId), eq(appPurgeTasks.id, taskId),
      eq(appPurgeTasks.leaseToken, leaseToken),
      sql`${appPurgeTasks.status} IN ('RUNNING', 'VERIFYING')`,
    )).returning();
    if (!row) throw this.leaseLost();
    return row;
  }

  async drive(context: TenantContext, appId: string, taskId: string): Promise<Task> {
    // Identifiers reaching the bound SQL functions are UUIDs by
    // construction (controller-validated / database-generated) and are
    // re-asserted here before any call is built.
    const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidShape.test(context.tenantId) || !uuidShape.test(appId) || !uuidShape.test(taskId)) {
      throw new Error('Purge identifiers must be UUIDs');
    }
    const leaseToken = randomUUID();
    const claimed = await this.claim(context, appId, taskId, leaseToken);
    if (claimed.kind === 'done') return claimed.task;
    if (claimed.kind === 'busy') throw new ConflictException('Purge task is already running');
    let task = claimed.task;
    let step: Step = task.step ?? 'references';
    try {
      for (;;) {
        if (step === 'references') {
          const held = await this.stepReferences(context, task, leaseToken);
          if (held) return held;
          step = 'database';
        } else if (step === 'database') {
          task = await this.stepDatabase(context, task, leaseToken);
          step = 'files';
        } else if (step === 'files') {
          task = await this.stepFiles(context, task, leaseToken);
          step = 'portals';
        } else if (step === 'portals') {
          task = await this.stepPortals(context, task, leaseToken);
          step = 'verify';
        } else {
          return await this.stepVerify(context, task, leaseToken);
        }
      }
    } catch (error) {
      if (error instanceof ConflictException && error.message === 'Purge task lease was lost during execution') throw error;
      const message = error instanceof Error ? error.message.slice(0, 500) : 'Purge step failed';
      const [row] = await withTenantTransaction(context, async (tx) => tx.update(appPurgeTasks).set({
        status: 'FAILED_RETRYABLE', step, error: message,
        leaseToken: null, leaseExpiresAt: null, updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(appPurgeTasks.tenantId, context.tenantId), eq(appPurgeTasks.id, taskId),
        eq(appPurgeTasks.leaseToken, leaseToken),
      )).returning());
      if (!row) throw this.leaseLost();
      return row;
    }
  }

  /** Returns the held task when execution must stop for manual disposition,
   * or null when the reference check passed and the checkpoint advanced. */
  private async stepReferences(context: TenantContext, task: Task, leaseToken: string): Promise<Task | null> {
    return withTenantTransaction(context, async (tx) => {
      await this.leaseGuard(tx, context, task.id, leaseToken);
      const [app] = await tx.select().from(apps).where(and(
        eq(apps.tenantId, context.tenantId), eq(apps.id, task.appId),
      )).for('update');
      if (!app || !app.deletedAt) {
        return this.updateTaskInTx(tx, context, task.id, leaseToken, {
          status: 'MANUAL', step: 'references', leaseToken: null, leaseExpiresAt: null,
          error: 'The application is no longer in the recycle bin; purge cannot proceed',
        });
      }
      const problems = await this.inboundProblems(tx, context, task.appId);
      if (problems.length) {
        return this.updateTaskInTx(tx, context, task.id, leaseToken, {
          status: 'MANUAL', step: 'references', leaseToken: null, leaseExpiresAt: null,
          details: { ...(task.details ?? {}), problems },
          error: 'Inbound references block this purge; resolve them and retry',
        });
      }
      await this.updateTaskInTx(tx, context, task.id, leaseToken, { step: 'database' });
      return null;
    });
  }

  private async stepDatabase(context: TenantContext, task: Task, leaseToken: string): Promise<Task> {
    return withTenantTransaction(context, async (tx) => {
      await this.leaseGuard(tx, context, task.id, leaseToken);
      // Snapshot the storage objects into the persistent pending-delete
      // list BEFORE the file rows disappear; the files step works the list
      // off and the verify step proves every object is gone.
      const fileRows = await tx.select({ id: files.id, sha256: files.sha256 }).from(files)
        .where(and(eq(files.tenantId, context.tenantId), eq(files.appId, task.appId)));
      for (const file of fileRows) {
        await tx.insert(appPurgeTaskFiles).values({
          tenantId: context.tenantId, taskId: task.id, fileId: file.id,
          storageKey: attachmentKey(context.tenantId, task.appId, file.id), sha256: file.sha256,
        }).onConflictDoNothing();
      }
      // Q11-CODE-05: capture the runtime index job identities BEFORE the
      // registry rows are deleted; the physical index objects are dropped
      // below through the bound SQL function and re-verified at VERIFYING.
      const indexRows = await tx.select({ id: runtimeIndexes.id }).from(runtimeIndexes)
        .where(and(eq(runtimeIndexes.tenantId, context.tenantId), eq(runtimeIndexes.appId, task.appId)));
      const capturedIndexIds = [...new Set([...(task.runtimeIndexIds ?? []), ...indexRows.map(({ id }) => id)])];
      if (capturedIndexIds.length !== (task.runtimeIndexIds ?? []).length) {
        await this.updateTaskInTx(tx, context, task.id, leaseToken, { runtimeIndexIds: capturedIndexIds });
      }
      const { rows } = await tx.execute(sql`
        SELECT public.purge_application_data(${context.tenantId}::uuid, ${task.appId}::uuid,
          ${task.id}::uuid, ${leaseToken}::uuid) AS outcome`);
      const outcome = (rows[0] as { outcome?: { purged?: boolean; reason?: string } } | undefined)?.outcome;
      if (!outcome?.purged) {
        throw new Error('Database purge refused: ' + (outcome?.reason ?? 'unknown reason'));
      }
      for (const indexId of capturedIndexIds) {
        const { rows: dropRows } = await tx.execute(sql`
          SELECT public.purge_drop_runtime_index(${context.tenantId}::uuid, ${task.appId}::uuid,
            ${task.id}::uuid, ${leaseToken}::uuid, ${indexId}::uuid) AS dropped`);
        if (!(dropRows[0] as { dropped?: boolean } | undefined)?.dropped) {
          throw new Error('Runtime index drop refused for ' + indexId);
        }
      }
      return this.updateTaskInTx(tx, context, task.id, leaseToken, {
        step: 'files', details: { ...(task.details ?? {}), filesQueued: fileRows.length },
      });
    });
  }

  private async stepFiles(context: TenantContext, task: Task, leaseToken: string): Promise<Task> {
    const pending = await withTenantTransaction(context, async (tx) => {
      await this.leaseGuard(tx, context, task.id, leaseToken);
      return tx.select().from(appPurgeTaskFiles).where(and(
        eq(appPurgeTaskFiles.tenantId, context.tenantId), eq(appPurgeTaskFiles.taskId, task.id),
        eq(appPurgeTaskFiles.status, 'PENDING'),
      ));
    });
    for (const file of pending) {
      // Q11-CODE-03-R1: the DELETED mark is fenced by the task row lock.
      // The external remove runs first (idempotent); then, inside ONE
      // transaction, the executor locks the task row (SELECT ... FOR
      // UPDATE) under its lease conditions -- a takeover claim UPDATE
      // cannot interleave, because it must wait for the row lock and
      // then re-evaluates its expiry predicate under READ COMMITTED --
      // and only then registers the file progress. A stale executor
      // whose lease is gone locks nothing and stops.
      await this.storage.remove(file.storageKey);
      const marked = await withTenantTransaction(context, async (tx) => {
        const locked = await tx.execute(sql`
          SELECT id FROM app_purge_tasks
          WHERE tenant_id = ${context.tenantId} AND id = ${task.id}
            AND lease_token = ${leaseToken} AND lease_expires_at > clock_timestamp()
            AND status IN ('RUNNING', 'VERIFYING')
          FOR UPDATE`);
        if (!locked.rowCount) return 0;
        const updated = await tx.execute(sql`
          UPDATE app_purge_task_files SET status = 'DELETED', updated_at = clock_timestamp()
          WHERE tenant_id = ${context.tenantId} AND task_id = ${task.id} AND file_id = ${file.fileId}
            AND status = 'PENDING'`);
        return updated.rowCount;
      });
      if (!marked) throw this.leaseLost();
    }
    return withTenantTransaction(context, async (tx) =>
      this.updateTaskInTx(tx, context, task.id, leaseToken, { step: 'portals' }));
  }

  private async stepPortals(context: TenantContext, task: Task, leaseToken: string): Promise<Task> {
    return withTenantTransaction(context, async (tx) => {
      await this.leaseGuard(tx, context, task.id, leaseToken);
      const versions = await tx.select().from(portalVersions)
        .where(eq(portalVersions.tenantId, context.tenantId));
      const affected = new Map<string, number>();
      for (const version of versions) {
        let removed = 0;
        const pages: PortalPage[] = version.pages.map((page) => ({
          ...page,
          widgets: page.widgets.filter((widget) => {
            if (widget.config?.appId === task.appId) { removed++; return false; }
            return true;
          }),
        }));
        if (!removed) continue;
        await tx.update(portalVersions).set({ pages }).where(and(
          eq(portalVersions.tenantId, context.tenantId), eq(portalVersions.portalId, version.portalId),
          eq(portalVersions.version, version.version),
        ));
        affected.set(version.portalId, (affected.get(version.portalId) ?? 0) + removed);
      }
      for (const [portalId, removedBlocks] of affected) {
        await tx.insert(portalAuditEvents).values({
          tenantId: context.tenantId, portalId, actorId: task.createdBy, action: 'app.purge',
          details: { appId: task.appId, taskId: task.id, removedBlocks },
        });
      }
      return this.updateTaskInTx(tx, context, task.id, leaseToken, { step: 'verify', status: 'VERIFYING' });
    });
  }

  private async stepVerify(context: TenantContext, task: Task, leaseToken: string): Promise<Task> {
    const surfaces = await withTenantTransaction(context, async (tx) => {
      await this.leaseGuard(tx, context, task.id, leaseToken);
      // Database surfaces are counted by the SECURITY DEFINER companion
      // function (migration 0076): the runtime role cannot read every
      // surface (permission_audit is owner-only), so the counts that gate
      // COMPLETED are computed next to the data.
      const { rows } = await tx.execute(sql`
        SELECT public.purge_application_verify(${context.tenantId}::uuid, ${task.appId}::uuid,
          ${task.id}::uuid, ${leaseToken}::uuid) AS outcome`);
      const outcome = (rows[0] as {
        outcome?: { databaseRows?: number; searchDocuments?: number; apiTokens?: number; runtimeIndexObjects?: number };
      } | undefined)?.outcome;
      if (!outcome) throw new Error('Verification returned no outcome');
      const versions = await tx.select({ pages: portalVersions.pages }).from(portalVersions)
        .where(eq(portalVersions.tenantId, context.tenantId));
      let portalReferences = 0;
      for (const { pages } of versions) {
        for (const page of pages) {
          for (const widget of page.widgets) if (widget.config?.appId === task.appId) portalReferences++;
        }
      }
      const taskFiles = await tx.select().from(appPurgeTaskFiles).where(and(
        eq(appPurgeTaskFiles.tenantId, context.tenantId), eq(appPurgeTaskFiles.taskId, task.id),
      ));
      return {
        databaseRows: outcome.databaseRows ?? -1, searchDocuments: outcome.searchDocuments ?? -1,
        apiTokens: outcome.apiTokens ?? -1, runtimeIndexObjects: outcome.runtimeIndexObjects ?? -1,
        portalReferences, taskFiles,
      };
    });
    let storageObjects = 0;
    for (const file of surfaces.taskFiles) {
      if (file.status !== 'DELETED' || await this.storage.exists(file.storageKey)) storageObjects++;
    }
    const counts = {
      databaseRows: surfaces.databaseRows, searchDocuments: surfaces.searchDocuments,
      apiTokens: surfaces.apiTokens, runtimeIndexObjects: surfaces.runtimeIndexObjects,
      portalReferences: surfaces.portalReferences, storageObjects,
    };
    const clean = Object.values(counts).every((value) => value === 0);
    return withTenantTransaction(context, async (tx) => {
      if (clean) {
        const row = await this.updateTaskInTx(tx, context, task.id, leaseToken, {
          status: 'COMPLETED', step: null, error: null, leaseToken: null, leaseExpiresAt: null,
          completedAt: sql`clock_timestamp()`,
          details: { ...(task.details ?? {}), surfaces: counts },
        });
        // Completion is audited under the identity that requested the purge
        // (the worker may be the executing principal; the audit trail must
        // name the accountable human).
        await writeTenantAudit(tx, { ...context, userId: task.createdBy }, 'app.purge.completed', 'app',
          task.appId, { taskId: task.id, appCode: task.appCode, appName: task.appName, surfaces: counts });
        return row;
      }
      const resumeStep: Step = counts.databaseRows > 0 || counts.searchDocuments > 0 || counts.apiTokens > 0
        || counts.runtimeIndexObjects > 0
        ? 'database' : counts.storageObjects > 0 ? 'files' : 'portals';
      return this.updateTaskInTx(tx, context, task.id, leaseToken, {
        status: 'FAILED_RETRYABLE', step: resumeStep, leaseToken: null, leaseExpiresAt: null,
        error: 'Verification found remaining application data', details: { ...(task.details ?? {}), surfaces: counts },
      });
    });
  }
}

@ApiTags('application purge')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('apps/:appId/purge-tasks')
export class AppPurgeController {
  constructor(private readonly purge: AppPurgeService) {}

  @Post()
  create(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.purge.create(context, parseInput(identifier, appId));
  }

  @Get()
  list(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.purge.list(context, parseInput(identifier, appId));
  }

  @Post(':taskId/execute')
  execute(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('taskId') taskId: string) {
    return this.purge.execute(context, parseInput(identifier, appId), parseInput(identifier, taskId));
  }

  @Post(':taskId/retry')
  retry(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('taskId') taskId: string) {
    return this.purge.retry(context, parseInput(identifier, appId), parseInput(identifier, taskId));
  }
}
