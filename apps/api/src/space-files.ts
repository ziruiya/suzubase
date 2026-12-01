import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Header, Injectable, NotFoundException, Param, Post, Query,
  StreamableFile, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import {
  and, eq, inArray, isNull, spaceAuditEvents, spaceFileCleanupTasks, spaceFiles, spacePostAttachments,
  spaceTopicPosts, spaceTopics, sql, tenantMembers, type TenantContext, type TenantTransaction, withTenantTransaction,
} from '@suzubase/db';
import { z } from 'zod';
import { AuthorizationService } from './authorization';
import { attachmentTypes, hasSignature, maxAttachmentBytes } from './files';
import { AuthenticatedTenant, GuestAccessible, SessionGuard } from './identity';
import { SamplePolicy } from './sample';
import { spaceAttachmentKey, localAttachmentStorage } from './storage';
import { identifier, parseInput } from './validation';

/**
 * R7 wave 2 (SPA): attachments for space topic posts.
 *
 * Dual ownership: app files live in `files` keyed by (tenant, app, id);
 * space files live in `space_files` keyed by (tenant, space, id) with a
 * separate storage-key namespace (spaceAttachmentKey, version segment 2).
 * The app domain is untouched.
 *
 * Lifecycle: an upload lands as a STAGED reference bound to (space, topic,
 * uploader) with the object in a controlled temporary state. Activation
 * happens inside the post create/edit transaction and re-checks space
 * entry (membership / guest intersection / space active), topic and post
 * visibility, and that the actor is the uploader. The per-post limit of
 * 10 is enforced under the post row lock, so concurrent activations
 * serialize. Post soft-delete releases references in the same transaction;
 * space soft-delete makes references unreadable immediately (every read
 * re-evaluates space status) without touching objects; space purge
 * snapshots cleanup tasks that delete the objects with retry and proof.
 * A space_files row is one stored object, so tenant usage sums retained
 * rows and never double-counts.
 */
export const spacePostAttachmentLimit = 10;

const uploadInput = z.strictObject({
  name: z.string().min(1).max(240).refine((name) => !/[\x00-\x1f\x7f\\\p{Surrogate}]/u.test(name)),
  type: z.enum(attachmentTypes),
});

export const spaceFileHttp = { uploadInput };

type SpaceFileRow = typeof spaceFiles.$inferSelect;

@Injectable()
export class SpaceFilesService {
  private readonly storage = localAttachmentStorage();

  constructor(private readonly authorization: AuthorizationService) {}

  private audit(tx: TenantTransaction, context: TenantContext, action: string,
    spaceId: string, details: Record<string, unknown>) {
    return tx.insert(spaceAuditEvents).values({
      tenantId: context.tenantId, spaceId, appId: null, actorId: context.userId, action, details,
    });
  }

  private async requireTopic(tx: TenantTransaction, tenantId: string, spaceId: string, topicId: string) {
    const [topic] = await tx.select({ id: spaceTopics.id }).from(spaceTopics).where(and(
      eq(spaceTopics.tenantId, tenantId), eq(spaceTopics.spaceId, spaceId), eq(spaceTopics.id, topicId),
      isNull(spaceTopics.archivedAt),
    ));
    if (!topic) throw new NotFoundException('无权限');
  }

  async upload(context: TenantContext, spaceId: string, topicId: string,
    input: z.infer<typeof uploadInput>, body: Buffer) {
    const { tenantId, userId } = context;
    if (!Buffer.isBuffer(body)) throw new BadRequestException('Expected a binary upload');
    if (body.length > maxAttachmentBytes) {
      throw new BadRequestException({ file: input.name, message: 'File exceeds the size limit' });
    }
    if (!hasSignature(input.type, body)) {
      throw new BadRequestException({ file: input.name, message: 'File type is not allowed or failed its signature check' });
    }
    const pending = await withTenantTransaction(context, async (tx) => {
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      if (!access.canEnter || access.space.status !== 'active') throw new NotFoundException('无权限');
      await this.requireTopic(tx, tenantId, spaceId, topicId);
      const [file] = await tx.insert(spaceFiles).values({
        tenantId, spaceId, uploadedBy: userId, name: input.name, contentType: input.type, bytes: body.length,
      }).returning();
      await tx.insert(spacePostAttachments).values({
        tenantId, spaceId, topicId, postId: null, fileId: file.id, uploadedBy: userId, state: 'staged',
      });
      await this.audit(tx, context, 'space.file.upload', spaceId, {
        topicId, fileId: file.id, name: input.name, bytes: body.length, state: 'staged',
      });
      return file;
    });
    const key = spaceAttachmentKey(tenantId, spaceId, pending.id);
    try {
      return await withTenantTransaction(context, async (tx) => {
        const [temporary] = await tx.select({ id: spaceFiles.id }).from(spaceFiles).where(and(
          eq(spaceFiles.tenantId, tenantId), eq(spaceFiles.spaceId, spaceId), eq(spaceFiles.id, pending.id),
          eq(spaceFiles.state, 'TEMPORARY'),
        )).for('update');
        if (!temporary) throw new Error('Pending file expired during upload');
        const result = await this.storage.put(key, body);
        const [ready] = await tx.update(spaceFiles).set({ state: 'READY', sha256: result.sha256 }).where(and(
          eq(spaceFiles.tenantId, tenantId), eq(spaceFiles.spaceId, spaceId), eq(spaceFiles.id, pending.id),
          eq(spaceFiles.state, 'TEMPORARY'),
        )).returning({
          id: spaceFiles.id, state: spaceFiles.state, name: spaceFiles.name,
          bytes: spaceFiles.bytes, contentType: spaceFiles.contentType,
        });
        if (!ready) throw new Error('Pending file changed during upload');
        return ready;
      });
    } catch (error) {
      await withTenantTransaction(context, async (tx) => {
        const [failed] = await tx.update(spaceFiles).set({
          state: 'DELETED', deletedAt: sql`clock_timestamp()`,
        }).where(and(
          eq(spaceFiles.tenantId, tenantId), eq(spaceFiles.spaceId, spaceId), eq(spaceFiles.id, pending.id),
          eq(spaceFiles.state, 'TEMPORARY'),
        )).returning();
        if (failed) {
          await tx.update(spacePostAttachments).set({
            state: 'released', releasedAt: sql`clock_timestamp()`,
          }).where(and(
            eq(spacePostAttachments.tenantId, tenantId), eq(spacePostAttachments.fileId, pending.id),
            eq(spacePostAttachments.state, 'staged'),
          ));
          await this.storage.removeIncomplete(key);
        }
      });
      throw error;
    }
  }

  /**
   * Activate staged files onto a post inside the post write transaction.
   * Re-checks (activation-time, per the frozen contract): the caller still
   * enters the space, the topic is live, the post is live, every file is
   * staged for this (space, topic) by this uploader and READY. The post
   * row lock serializes concurrent activations; the limit counts active
   * references after the lock is held.
   */
  async activate(tx: TenantTransaction, context: TenantContext, spaceId: string, topicId: string,
    postId: string, fileIds: string[]) {
    if (!fileIds.length) return;
    const { tenantId } = context;
    const access = await this.authorization.spaceAccess(tx, context, spaceId);
    if (!access.canEnter || access.space.status !== 'active') throw new NotFoundException('无权限');
    await this.requireTopic(tx, tenantId, spaceId, topicId);
    const [post] = await tx.select({ id: spaceTopicPosts.id }).from(spaceTopicPosts).where(and(
      eq(spaceTopicPosts.tenantId, tenantId), eq(spaceTopicPosts.spaceId, spaceId),
      eq(spaceTopicPosts.topicId, topicId), eq(spaceTopicPosts.id, postId),
      isNull(spaceTopicPosts.deletedAt),
    )).for('update');
    if (!post) throw new NotFoundException('无权限');
    const active = await tx.select({ fileId: spacePostAttachments.fileId }).from(spacePostAttachments)
      .where(and(
        eq(spacePostAttachments.tenantId, tenantId), eq(spacePostAttachments.postId, postId),
        eq(spacePostAttachments.state, 'active'),
      ));
    if (active.length + fileIds.length > spacePostAttachmentLimit) {
      throw new BadRequestException({
        message: 'Attachment limit exceeded', limit: spacePostAttachmentLimit,
        files: fileIds.map((fileId) => ({ fileId })),
      });
    }
    for (const fileId of fileIds) {
      const [ref] = await tx.select().from(spacePostAttachments).where(and(
        eq(spacePostAttachments.tenantId, tenantId), eq(spacePostAttachments.fileId, fileId),
      )).for('update');
      if (!ref || ref.state !== 'staged' || ref.spaceId !== spaceId || ref.topicId !== topicId
        || ref.uploadedBy !== context.userId) {
        throw new BadRequestException([{ file: fileId, message: 'Attachment is unavailable' }]);
      }
      const [file] = await tx.select({ state: spaceFiles.state }).from(spaceFiles).where(and(
        eq(spaceFiles.tenantId, tenantId), eq(spaceFiles.spaceId, spaceId), eq(spaceFiles.id, fileId),
      )).for('update');
      if (!file || file.state !== 'READY') {
        throw new BadRequestException([{ file: fileId, message: 'Attachment is unavailable' }]);
      }
      await tx.update(spacePostAttachments).set({
        postId, state: 'active', activatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(spacePostAttachments.tenantId, tenantId), eq(spacePostAttachments.fileId, fileId),
      ));
      await tx.update(spaceFiles).set({ state: 'ATTACHED' }).where(and(
        eq(spaceFiles.tenantId, tenantId), eq(spaceFiles.spaceId, spaceId), eq(spaceFiles.id, fileId),
      ));
    }
    await this.audit(tx, context, 'space.file.attach', spaceId, { topicId, postId, fileIds });
  }

  /** Release one active reference (post edit replacement / post delete). */
  private async releaseRef(tx: TenantTransaction, context: TenantContext, spaceId: string,
    ref: { fileId: string; postId: string | null; topicId: string }, reason: string) {
    await tx.update(spacePostAttachments).set({
      state: 'released', releasedAt: sql`clock_timestamp()`,
    }).where(and(
      eq(spacePostAttachments.tenantId, context.tenantId),
      eq(spacePostAttachments.fileId, ref.fileId), eq(spacePostAttachments.state, 'active'),
    ));
    await tx.update(spaceFiles).set({
      state: 'DELETED', deletedAt: sql`clock_timestamp()`,
    }).where(and(
      eq(spaceFiles.tenantId, context.tenantId), eq(spaceFiles.spaceId, spaceId),
      eq(spaceFiles.id, ref.fileId), eq(spaceFiles.state, 'ATTACHED'),
    ));
    await this.audit(tx, context, 'space.file.release', spaceId, {
      topicId: ref.topicId, postId: ref.postId, fileId: ref.fileId, reason,
    });
  }

  /**
   * Post edit: the requested attachment set replaces the current one in
   * the same transaction. Already-active files in the set stay; missing
   * ones are released; new ones go through activate() re-checks.
   */
  async syncPostAttachments(tx: TenantTransaction, context: TenantContext, spaceId: string,
    topicId: string, postId: string, fileIds: string[]) {
    const current = await tx.select({
      fileId: spacePostAttachments.fileId, postId: spacePostAttachments.postId,
      topicId: spacePostAttachments.topicId,
    }).from(spacePostAttachments).where(and(
      eq(spacePostAttachments.tenantId, context.tenantId),
      eq(spacePostAttachments.postId, postId), eq(spacePostAttachments.state, 'active'),
    ));
    const wanted = new Set(fileIds);
    for (const ref of current) {
      if (!wanted.has(ref.fileId)) await this.releaseRef(tx, context, spaceId, ref, 'post-edit');
    }
    const kept = new Set(current.map(({ fileId }) => fileId));
    await this.activate(tx, context, spaceId, topicId, postId,
      fileIds.filter((fileId) => !kept.has(fileId)));
  }

  /** Post soft-delete: references are invalidated in the same transaction. */
  async releasePostAttachments(tx: TenantTransaction, context: TenantContext, spaceId: string,
    topicId: string, postId: string) {
    const current = await tx.select({
      fileId: spacePostAttachments.fileId, postId: spacePostAttachments.postId,
      topicId: spacePostAttachments.topicId,
    }).from(spacePostAttachments).where(and(
      eq(spacePostAttachments.tenantId, context.tenantId),
      eq(spacePostAttachments.postId, postId), eq(spacePostAttachments.state, 'active'),
    ));
    for (const ref of current) await this.releaseRef(tx, context, spaceId, ref, 'post-delete');
  }

  async listForPosts(tx: TenantTransaction, tenantId: string, postIds: string[]) {
    const result = new Map<string, {
      fileId: string; name: string; contentType: string; bytes: number; uploadedBy: string;
    }[]>();
    if (!postIds.length) return result;
    const rows = await tx.select({
      postId: spacePostAttachments.postId, fileId: spaceFiles.id, name: spaceFiles.name,
      contentType: spaceFiles.contentType, bytes: spaceFiles.bytes, uploadedBy: spaceFiles.uploadedBy,
    }).from(spacePostAttachments).innerJoin(spaceFiles, and(
      eq(spaceFiles.tenantId, spacePostAttachments.tenantId),
      eq(spaceFiles.spaceId, spacePostAttachments.spaceId),
      eq(spaceFiles.id, spacePostAttachments.fileId),
    )).where(and(
      eq(spacePostAttachments.tenantId, tenantId), inArray(spacePostAttachments.postId, postIds),
      eq(spacePostAttachments.state, 'active'), eq(spaceFiles.state, 'ATTACHED'),
    )).orderBy(spacePostAttachments.activatedAt, spacePostAttachments.fileId);
    for (const row of rows) {
      const list = result.get(row.postId!) ?? [];
      list.push({
        fileId: row.fileId, name: row.name, contentType: row.contentType,
        bytes: row.bytes, uploadedBy: row.uploadedBy,
      });
      result.set(row.postId!, list);
    }
    return result;
  }

  /**
   * Space purge: snapshot one persistent cleanup task per retained space
   * file BEFORE the space row (and, by cascade, its files and references)
   * is deleted. The worker deletes the objects with retry; completion of
   * every task plus the cascaded reference rows proves zero residue.
   */
  async snapshotPurgeTasks(tx: TenantTransaction, context: TenantContext, spaceId: string) {
    const retained = await tx.select({ id: spaceFiles.id }).from(spaceFiles).where(and(
      eq(spaceFiles.tenantId, context.tenantId), eq(spaceFiles.spaceId, spaceId),
      isNull(spaceFiles.purgedAt),
    ));
    for (const file of retained) {
      await tx.insert(spaceFileCleanupTasks).values({
        tenantId: context.tenantId, spaceId, fileId: file.id,
        storageKey: spaceAttachmentKey(context.tenantId, spaceId, file.id),
      });
    }
    if (retained.length) {
      await this.audit(tx, context, 'space.file.purge-tasks', spaceId, {
        fileIds: retained.map(({ id }) => id), count: retained.length,
      });
    }
    return retained.length;
  }

  private async requireTenantAdmin(tx: TenantTransaction, context: TenantContext) {
    const [member] = await tx.select({ isAdmin: tenantMembers.isAdmin }).from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
      isNull(tenantMembers.disabledAt),
    ));
    if (!member?.isAdmin) throw new ForbiddenException('无权限');
  }

  /**
   * SPA-CODE-01: the ops surface for space-purge cleanup tasks. A task
   * that exhausts its automatic retries is parked FAILED -- never
   * silently dropped -- and a tenant admin can requeue it here. The
   * requeue keeps the original storageKey and the worker still only
   * completes the task after exists() proves the object is gone.
   */
  async listCleanupTasks(context: TenantContext, spaceId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireTenantAdmin(tx, context);
      // No space-existence check: cleanup tasks exist precisely because
      // their space was purged, so the task rows outlive the space row.
      // Tenant scope plus the admin gate is the authorization boundary.
      const tasks = await tx.select({
        id: spaceFileCleanupTasks.id, fileId: spaceFileCleanupTasks.fileId,
        state: spaceFileCleanupTasks.state, attempts: spaceFileCleanupTasks.attempts,
        error: spaceFileCleanupTasks.error, createdAt: spaceFileCleanupTasks.createdAt,
        completedAt: spaceFileCleanupTasks.completedAt,
      }).from(spaceFileCleanupTasks).where(and(
        eq(spaceFileCleanupTasks.tenantId, context.tenantId),
        eq(spaceFileCleanupTasks.spaceId, spaceId),
      )).orderBy(sql`${spaceFileCleanupTasks.createdAt} DESC`, spaceFileCleanupTasks.id).limit(100);
      return { tasks };
    });
  }

  async retryCleanupTask(context: TenantContext, spaceId: string, taskId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireTenantAdmin(tx, context);
      const [task] = await tx.select().from(spaceFileCleanupTasks).where(and(
        eq(spaceFileCleanupTasks.tenantId, context.tenantId),
        eq(spaceFileCleanupTasks.spaceId, spaceId), eq(spaceFileCleanupTasks.id, taskId),
      )).for('update');
      if (!task) throw new NotFoundException('无权限');
      if (task.state !== 'FAILED') {
        throw new ConflictException('Only a FAILED cleanup task can be requeued');
      }
      await tx.update(spaceFileCleanupTasks).set({ state: 'PENDING' }).where(and(
        eq(spaceFileCleanupTasks.tenantId, context.tenantId),
        eq(spaceFileCleanupTasks.id, task.id),
      ));
      await this.audit(tx, context, 'space.file.cleanup-retry', spaceId, {
        fileId: task.fileId, taskId: task.id, reason: 'ops-requeue', result: 'pending',
        attempts: task.attempts,
      });
      return { id: task.id, state: 'PENDING' as const, attempts: task.attempts };
    });
  }

  async download(context: TenantContext, spaceId: string, topicId: string, postId: string, fileId: string) {
    const { file, data } = await withTenantTransaction(context, async (tx) => {
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      if (!access.canEnter || access.space.status !== 'active') throw new NotFoundException('无权限');
      await this.requireTopic(tx, context.tenantId, spaceId, topicId);
      const [post] = await tx.select({ id: spaceTopicPosts.id }).from(spaceTopicPosts).where(and(
        eq(spaceTopicPosts.tenantId, context.tenantId), eq(spaceTopicPosts.spaceId, spaceId),
        eq(spaceTopicPosts.topicId, topicId), eq(spaceTopicPosts.id, postId),
        isNull(spaceTopicPosts.deletedAt),
      ));
      if (!post) throw new NotFoundException('无权限');
      const [found] = await tx.select({ file: spaceFiles }).from(spaceFiles)
        .innerJoin(spacePostAttachments, and(
          eq(spacePostAttachments.tenantId, spaceFiles.tenantId),
          eq(spacePostAttachments.spaceId, spaceFiles.spaceId),
          eq(spacePostAttachments.fileId, spaceFiles.id),
        )).where(and(
          eq(spaceFiles.tenantId, context.tenantId), eq(spaceFiles.spaceId, spaceId),
          eq(spaceFiles.id, fileId), eq(spacePostAttachments.postId, postId),
          eq(spacePostAttachments.state, 'active'), eq(spaceFiles.state, 'ATTACHED'),
        )).limit(1);
      if (!found?.file.sha256) throw new NotFoundException('无权限');
      const data = await this.storage.read(
        spaceAttachmentKey(context.tenantId, spaceId, fileId), found.file.sha256);
      return { file: found.file as SpaceFileRow, data };
    });
    return new StreamableFile(data, {
      type: 'application/octet-stream',
      disposition: "attachment; filename*=UTF-8''" + encodeURIComponent(file.name).replace(/[!'()*]/g,
        (character) => '%' + character.charCodeAt(0).toString(16)),
    });
  }
}

@ApiTags('space-files')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('spaces/:id/topics/:topicId')
export class SpaceFilesController {
  constructor(private readonly spaceFiles: SpaceFilesService, private readonly sample: SamplePolicy) {}

  @Post('files')
  @ApiConsumes('application/octet-stream')
  @GuestAccessible()
  async upload(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Param('topicId') topicId: string, @Query() query: unknown, @Body() body: Buffer) {
    await this.sample.assertNotGuest(context, '添付ファイルのアップロード');
    return this.spaceFiles.upload(context, parseInput(identifier, id), parseInput(identifier, topicId),
      parseInput(uploadInput, query), body);
  }

  @Get('posts/:postId/files/:fileId')
  @GuestAccessible()
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Cache-Control', 'private, no-store')
  download(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Param('topicId') topicId: string, @Param('postId') postId: string, @Param('fileId') fileId: string) {
    return this.spaceFiles.download(context, parseInput(identifier, id), parseInput(identifier, topicId),
      parseInput(identifier, postId), parseInput(identifier, fileId));
  }
}

@ApiTags('space-files')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('spaces/:id')
export class SpaceFileCleanupController {
  constructor(private readonly spaceFiles: SpaceFilesService) {}

  @Get('file-cleanup-tasks')
  list(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.spaceFiles.listCleanupTasks(context, parseInput(identifier, id));
  }

  @Post('file-cleanup-tasks/:taskId/retry')
  retry(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Param('taskId') taskId: string) {
    return this.spaceFiles.retryCleanupTask(context, parseInput(identifier, id),
      parseInput(identifier, taskId));
  }
}
