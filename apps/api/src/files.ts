import {
  BadRequestException, Body, Controller, Get, Header, Injectable, NotFoundException, Param, Post, Query,
  StreamableFile, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import {
  and, apps, eq, guestFileBindings, inArray, fileExtractions, fileReferences, files, isNull, records, sql, tableFileReferences, TenantContext, TenantTransaction, withTenantTransaction,
} from '@suzubase/db';
import { z } from 'zod';
import { AppSchemaService } from './app-schema';
import { writeStandaloneTenantAudit } from './tenant-audit';
import { AuthorizationService } from './authorization';
import { AllowApiToken, AllowOAuth, AuthenticatedTenant, GuestAccessible, SessionGuard } from './identity';
import { attachmentKey, localAttachmentStorage } from './storage';
import { makeThumbnail, thumbnailCache } from './thumbnails';
import { SamplePolicy } from './sample';
import { identifier, parseInput } from './validation';

export const attachmentTypes = [
  'image/png', 'image/jpeg', 'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain', 'text/csv', 'text/markdown',
] as const;
export const maxAttachmentBytes = 8 * 1024 * 1024;
export const fileIds = z.array(identifier).refine((ids) => new Set(ids).size === ids.length);
const uploadInput = z.strictObject({
  name: z.string().min(1).max(240).refine((name) => !/[\x00-\x1f\x7f/\\\p{Surrogate}]/u.test(name)),
  type: z.enum(attachmentTypes),
  // R7 sub-gate B plan B: guest uploads must name the attachment field
  // they are bound to (and the existing record, when uploading onto one).
  // Ignored for member uploads.
  fieldId: identifier.optional(),
  recordId: identifier.optional(),
});

const extractionStatus = z.object({
  status: z.enum(['pending', 'processing', 'done', 'failed', 'unsupported']),
  reasonCode: z.string().nullable(),
  extractedChars: z.int(),
  textTruncated: z.boolean(),
  updatedAt: z.string().nullable(),
});

const thumbnailQuery = z.strictObject({
  size: z.enum(['50', '150', '250', '500']).optional(),
});

export const fileHttp = { uploadInput, extractionStatus, thumbnailQuery };

export function hasSignature(type: (typeof attachmentTypes)[number], data: Buffer) {
  // Plain-text types have no magic bytes: the authenticity check is that
  // the payload is not binary (no NUL in the sampled prefix). OOXML types
  // are ZIP containers; the extraction pipeline verifies the OOXML marker
  // entries before trusting the classification.
  if (type === 'text/plain' || type === 'text/csv' || type === 'text/markdown') {
    return !data.subarray(0, 8192).includes(0);
  }
  const signature = {
    'image/png': '89504e470d0a1a0a', 'image/jpeg': 'ffd8ff', 'application/pdf': '255044462d',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '504b0304',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '504b0304',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': '504b0304',
  }[type];
  return data.toString('hex', 0, signature.length / 2) === signature;
}

@Injectable()
export class FileService {
  private readonly storage = localAttachmentStorage();

  constructor(private readonly schema: AppSchemaService, private readonly authorization: AuthorizationService) {}

  private fileScope(tenantId: string, appId: string, id: string) {
    return and(eq(files.tenantId, tenantId), eq(files.appId, appId), eq(files.id, id));
  }

  async upload(context: TenantContext, appId: string, input: z.infer<typeof uploadInput>, body: Buffer) {
    const { tenantId, userId } = context;
    if (!Buffer.isBuffer(body)) throw new BadRequestException('Expected a binary upload');
    if (context.principalKind === 'guest') {
      const binding = input.fieldId
        ? { fieldId: input.fieldId, recordId: input.recordId }
        : undefined;
      return this.uploadGuest(context, appId, input, body, binding);
    }
    const pending = await withTenantTransaction(context, async (tx) => {
      const { app } = await this.schema.writable(tx, context, appId, 'edit').catch((error) => {
        if (!(error instanceof NotFoundException)) throw error;
        return this.schema.writable(tx, context, appId, 'create');
      });
      if (body.length > app.attachmentMaxBytes) {
        // C6 (U-11): state the app's limit and the file's actual size.
        throw new BadRequestException({
          file: input.name, limitBytes: app.attachmentMaxBytes, fileBytes: body.length,
          message: `File exceeds the application size limit of ${app.attachmentMaxBytes} bytes (this file is ${body.length} bytes)`,
        });
      }
      if (!app.attachmentTypes.includes(input.type) || !hasSignature(input.type, body)) {
        throw new BadRequestException({ file: input.name, message: 'File type is not allowed or failed its signature check' });
      }
      const [file] = await tx.insert(files).values({
        tenantId, appId, uploadedBy: userId, name: input.name, contentType: input.type, bytes: body.length,
      }).returning();
      return file;
    });
    const key = attachmentKey(tenantId, appId, pending.id);
    try {
      return await withTenantTransaction(context, async (tx) => {
        const [temporary] = await tx.select({ id: files.id }).from(files)
          .where(and(this.fileScope(tenantId, appId, pending.id), eq(files.state, 'TEMPORARY'))).for('update');
        if (!temporary) throw new Error('Pending file expired during upload');
        const result = await this.storage.put(key, body);
        const [ready] = await tx.update(files).set({ state: 'READY', sha256: result.sha256 })
          .where(and(this.fileScope(tenantId, appId, pending.id), eq(files.state, 'TEMPORARY')))
          .returning({ id: files.id, state: files.state, name: files.name, bytes: files.bytes, sha256: files.sha256 });
        if (!ready) throw new Error('Pending file changed during upload');
        return ready;
      });
    } catch (error) {
      // If storage failed, its staging file is cleaned internally. An uncertain final
      // database commit is resolved by checking the persisted state before deleting bytes.
      await withTenantTransaction(context, async (tx) => {
        const [failed] = await tx.update(files).set({ state: 'DELETED', deletedAt: sql`clock_timestamp()` })
          .where(and(this.fileScope(tenantId, appId, pending.id), eq(files.state, 'TEMPORARY'))).returning();
        if (failed) await this.storage.removeIncomplete(key);
      });
      throw error;
    }
  }

  /**
   * R7 sub-gate B, upload plan B (guests only): the upload is bound at
   * creation to (user, app, attachment field, optional existing record).
   * Existing-record mode requires edit access to that record and edit
   * permission on the field; staging mode (no record yet) requires the
   * app-level create grant, and the binding is consumed atomically when
   * the file is attached through exactly that field (see reconcile()).
   * Size/type/signature constraints are the app's own, unchanged.
   */
  private async uploadGuest(context: TenantContext, appId: string, input: z.infer<typeof uploadInput>,
    body: Buffer, binding: { fieldId: string; recordId?: string } | undefined) {
    const { tenantId, userId } = context;
    if (!binding) throw new BadRequestException('Guest uploads require a field binding');
    const pending = await withTenantTransaction(context, async (tx) => {
      // 'create' for staging (app-level grant decides), 'view' + record
      // scope for the existing-record mode.
      // SGB-CODE-01R (sub-gate B rework SGB-CODE-02): the existing-record
      // mode requires the app-level EDIT grant, not view; record scope and
      // field edit are checked separately below.
      const { app, fields, access } = await this.schema.access(tx, context, appId,
        binding.recordId ? 'edit' : 'create');
      const field = fields.find(({ fieldId }) => fieldId === binding.fieldId);
      if (!field || field.type !== 'attachment'
        || !this.authorization.fieldDecision(access, binding.fieldId, 'edit').allowed) {
        throw new NotFoundException('无权限');
      }
      if (binding.recordId) {
        const [record] = await tx.select({ id: records.id }).from(records).where(and(
          eq(records.tenantId, tenantId), eq(records.appId, appId), eq(records.id, binding.recordId),
          isNull(records.deletedAt), this.authorization.recordScope(access, 'edit'),
        ));
        if (!record) throw new NotFoundException('无权限');
      }
      if (body.length > app.attachmentMaxBytes) {
        // C6 (U-11): state the app's limit and the file's actual size.
        throw new BadRequestException({
          file: input.name, limitBytes: app.attachmentMaxBytes, fileBytes: body.length,
          message: `File exceeds the application size limit of ${app.attachmentMaxBytes} bytes (this file is ${body.length} bytes)`,
        });
      }
      if (!app.attachmentTypes.includes(input.type) || !hasSignature(input.type, body)) {
        throw new BadRequestException({ file: input.name, message: 'File type is not allowed or failed its signature check' });
      }
      const [file] = await tx.insert(files).values({
        tenantId, appId, uploadedBy: userId, name: input.name, contentType: input.type, bytes: body.length,
      }).returning();
      return file;
    });
    const key = attachmentKey(tenantId, appId, pending.id);
    try {
      return await withTenantTransaction(context, async (tx) => {
        const [temporary] = await tx.select({ id: files.id }).from(files)
          .where(and(this.fileScope(tenantId, appId, pending.id), eq(files.state, 'TEMPORARY'))).for('update');
        if (!temporary) throw new Error('Pending file expired during upload');
        const result = await this.storage.put(key, body);
        const [ready] = await tx.update(files).set({ state: 'READY', sha256: result.sha256 })
          .where(and(this.fileScope(tenantId, appId, pending.id), eq(files.state, 'TEMPORARY')))
          .returning({ id: files.id, state: files.state, name: files.name, bytes: files.bytes, sha256: files.sha256 });
        if (!ready) throw new Error('Pending file changed during upload');
        await tx.insert(guestFileBindings).values({
          tenantId, fileId: pending.id, userId, appId, fieldId: binding.fieldId,
          recordId: binding.recordId ?? null,
          expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
        });
        return ready;
      });
    } catch (error) {
      await withTenantTransaction(context, async (tx) => {
        const [failed] = await tx.update(files).set({ state: 'DELETED', deletedAt: sql`clock_timestamp()` })
          .where(and(this.fileScope(tenantId, appId, pending.id), eq(files.state, 'TEMPORARY'))).returning();
        if (failed) await this.storage.removeIncomplete(key);
      });
      throw error;
    }
  }

  /**
   * P4-T2: `table` carries the subtable attachment references of the table
   * fields being replaced in this write (managedFieldIds) together with
   * the full requested reference set for them. The per-record attachment
   * count limit applies to record-level and subtable files COMBINED —
   * one attachment subsystem, one counting rule.
   */
  async reconcile(
    tx: TenantTransaction, context: TenantContext, appId: string, recordId: string,
    attachments: { fieldId: string; ids: string[] }[],
    table?: { managedFieldIds: string[]; refs: { fieldId: string; rowId: string; subFieldId: string; fileId: string }[] },
    // R1-07 (GPT P0-01): history restore may re-reference files that appear
    // in the record's own history even when another user uploaded them; the
    // caller pre-validates every id in this set against the record's past.
    restorableFileIds?: ReadonlySet<string>,
    // Sub-gate B rework SGB-CODE-02: guest bindings are mode-bound. A
    // staging binding (recordId null) may only be consumed by a record
    // CREATE; a binding naming a record may only be consumed by an UPDATE
    // of exactly that record. Undefined mode fails closed for guests.
    bindingMode?: 'create' | 'update',
  ) {
    const { tenantId } = context;
    const scope = and(eq(fileReferences.tenantId, tenantId), eq(fileReferences.appId, appId), eq(fileReferences.recordId, recordId));
    const current = await tx.select().from(fileReferences).where(scope);
    const requested = attachments.flatMap(({ fieldId, ids }) => ids.map((fileId) => ({ fieldId, fileId })));
    const tableScope = and(eq(tableFileReferences.tenantId, tenantId), eq(tableFileReferences.appId, appId),
      eq(tableFileReferences.recordId, recordId));
    const currentTable = table ? await tx.select().from(tableFileReferences).where(tableScope) : [];
    const requestedTable = table?.refs ?? [];
    const same = (a: { fieldId: string; fileId: string }, b: { fieldId: string; fileId: string }) =>
      a.fieldId === b.fieldId && a.fileId === b.fileId;
    const sameCell = (a: { fieldId: string; rowId: string; subFieldId: string; fileId: string },
      b: { fieldId: string; rowId: string; subFieldId: string; fileId: string }) =>
      a.fieldId === b.fieldId && a.rowId === b.rowId && a.subFieldId === b.subFieldId && a.fileId === b.fileId;
    const [app] = await tx.select({ limit: apps.attachmentMaxCount }).from(apps).where(and(
      eq(apps.tenantId, tenantId), eq(apps.id, appId),
    ));
    const combined = [...requested, ...requestedTable];
    if (combined.length > app.limit) {
      const overflow = combined.slice(app.limit);
      const names = await tx.select({ id: files.id, name: files.name }).from(files).where(and(
        eq(files.tenantId, tenantId), eq(files.appId, appId), eq(files.uploadedBy, context.userId),
        inArray(files.id, [...new Set(overflow.map(({ fileId }) => fileId))]),
      ));
      const byId = new Map(names.map(({ id, name }) => [id, name]));
      throw new BadRequestException({
        message: 'Attachment limit exceeded: ' + overflow.map(({ fileId }) => byId.get(fileId) ?? fileId).join(', '),
        limit: app.limit,
        files: overflow.map(({ fieldId, fileId }) => ({ fieldId, fileId, name: byId.get(fileId) ?? null })),
      });
    }
    const attach = async (fileId: string, fieldId: string) => {
      const fileScope = this.fileScope(tenantId, appId, fileId);
      const [file] = await tx.select().from(files).where(fileScope).for('update');
      const restorable = restorableFileIds?.has(fileId) ?? false;
      if (!file || (file.uploadedBy !== context.userId && !restorable) ||
        (file.state !== 'READY' && file.state !== 'ATTACHED' && !(restorable && file.state === 'DELETED'))) {
        throw new BadRequestException([{ field: fieldId, file: fileId, message: 'Attachment is unavailable' }]);
      }
      if (context.principalKind === 'guest') {
        // R7 sub-gate B plan B: a guest may attach only a file carrying a
        // live binding for exactly this (user, app, field) and, when the
        // binding names a record, exactly this record. The binding is
        // consumed by the attach. Subtable (table-field) attaches never
        // have bindings and therefore always fail for guests.
        const [binding] = await tx.select().from(guestFileBindings).where(and(
          eq(guestFileBindings.tenantId, tenantId), eq(guestFileBindings.fileId, fileId),
        )).for('update');
        if (!binding || binding.userId !== context.userId || binding.appId !== appId
          || binding.fieldId !== fieldId
          || (binding.recordId === null && bindingMode !== 'create')
          || (binding.recordId !== null && (bindingMode !== 'update' || binding.recordId !== recordId))
          || new Date(binding.expiresAt).getTime() <= Date.now()) {
          throw new BadRequestException([{ field: fieldId, file: fileId, message: 'Attachment is unavailable' }]);
        }
        await tx.delete(guestFileBindings).where(and(
          eq(guestFileBindings.tenantId, tenantId), eq(guestFileBindings.fileId, fileId),
        ));
      }
      await tx.update(files).set({ state: 'ATTACHED', referenceCount: file.referenceCount + 1 }).where(fileScope);
    };
    const release = async (fileId: string) => {
      await tx.update(files).set({
        referenceCount: sql`${files.referenceCount} - 1`,
        state: sql`CASE WHEN ${files.referenceCount} = 1 THEN 'DELETED'::file_state ELSE ${files.state} END`,
        deletedAt: sql`CASE WHEN ${files.referenceCount} = 1 THEN clock_timestamp() ELSE NULL END`,
      }).where(this.fileScope(tenantId, appId, fileId));
    };
    for (const target of requested.filter((item) => !current.some((entry) => same(item, entry)))) {
      await attach(target.fileId, target.fieldId);
      await tx.insert(fileReferences).values({ tenantId, appId, recordId, ...target });
    }
    for (const stale of current.filter((item) => attachments.some(({ fieldId }) => fieldId === item.fieldId) &&
      !requested.some((entry) => same(item, entry)))) {
      await tx.delete(fileReferences).where(and(scope, eq(fileReferences.fieldId, stale.fieldId), eq(fileReferences.fileId, stale.fileId)));
      await release(stale.fileId);
    }
    for (const target of requestedTable.filter((item) => !currentTable.some((entry) => sameCell(item, entry)))) {
      await attach(target.fileId, target.fieldId);
      await tx.insert(tableFileReferences).values({ tenantId, appId, recordId, ...target });
    }
    const managed = new Set(table?.managedFieldIds ?? []);
    for (const stale of currentTable.filter((item) => managed.has(item.fieldId) &&
      !requestedTable.some((entry) => sameCell(item, entry)))) {
      await tx.delete(tableFileReferences).where(and(tableScope,
        eq(tableFileReferences.fieldId, stale.fieldId), eq(tableFileReferences.rowId, stale.rowId),
        eq(tableFileReferences.subFieldId, stale.subFieldId), eq(tableFileReferences.fileId, stale.fileId)));
      await release(stale.fileId);
    }
  }

  private async findAuthorizedFile(tx: TenantTransaction, context: TenantContext, appId: string, id: string) {
      const { access, fields } = await this.schema.access(tx, context, appId, 'view');
      const fieldIds = fields.filter(({ fieldId, type }) => type === 'attachment' &&
        this.authorization.fieldDecision(access, fieldId, 'view').allowed).map(({ fieldId }) => fieldId);
      // P4-T2: a subtable file is authorized through its TABLE field —
      // the same three layers (app scope, record scope, field view).
      const tableFieldIds = fields.filter(({ fieldId, type }) => type === 'table' &&
        this.authorization.fieldDecision(access, fieldId, 'view').allowed).map(({ fieldId }) => fieldId);
      if (!fieldIds.length && !tableFieldIds.length) throw new NotFoundException('无权限');
      let found: { file: typeof files.$inferSelect } | undefined;
      if (fieldIds.length) {
        [found] = await tx.select({ file: files }).from(files).innerJoin(apps, and(
          eq(apps.tenantId, files.tenantId), eq(apps.id, files.appId), this.authorization.appScope(context, appId),
        )).innerJoin(fileReferences, and(
          eq(fileReferences.tenantId, files.tenantId), eq(fileReferences.appId, files.appId), eq(fileReferences.fileId, files.id),
        )).innerJoin(records, and(
          eq(records.tenantId, fileReferences.tenantId), eq(records.appId, fileReferences.appId), eq(records.id, fileReferences.recordId),
        )).where(and(this.fileScope(context.tenantId, appId, id), eq(files.state, 'ATTACHED'), isNull(records.deletedAt),
          inArray(fileReferences.fieldId, fieldIds), this.authorization.recordScope(access, 'view'))).limit(1).for('share', { of: files });
      }
      if (!found?.file.sha256 && tableFieldIds.length) {
        [found] = await tx.select({ file: files }).from(files).innerJoin(apps, and(
          eq(apps.tenantId, files.tenantId), eq(apps.id, files.appId), this.authorization.appScope(context, appId),
        )).innerJoin(tableFileReferences, and(
          eq(tableFileReferences.tenantId, files.tenantId), eq(tableFileReferences.appId, files.appId),
          eq(tableFileReferences.fileId, files.id),
        )).innerJoin(records, and(
          eq(records.tenantId, tableFileReferences.tenantId), eq(records.appId, tableFileReferences.appId),
          eq(records.id, tableFileReferences.recordId),
        )).where(and(this.fileScope(context.tenantId, appId, id), eq(files.state, 'ATTACHED'), isNull(records.deletedAt),
          inArray(tableFileReferences.fieldId, tableFieldIds), this.authorization.recordScope(access, 'view'))).limit(1).for('share', { of: files });
      }
      if (!found?.file.sha256) throw new NotFoundException('无权限');
      return found.file;
  }

  async readAuthorized(context: TenantContext, appId: string, id: string) {
    return withTenantTransaction(context, async (tx) => {
      const file = await this.findAuthorizedFile(tx, context, appId, id);
      const data = await this.storage.read(attachmentKey(context.tenantId, appId, id), file.sha256!);
      return { file, data };
    });
  }

  /**
   * R5 gate 2: per-file extraction status, visible under exactly the same
   * authorization as the file download itself (reference plus app, record
   * and field ACL). A file whose current content version has no extraction
   * row yet reports 'pending' -- never a replaced version's stale outcome.
   */
  async extractionStatus(context: TenantContext, appId: string, id: string) {
    return withTenantTransaction(context, async (tx) => {
      const file = await this.findAuthorizedFile(tx, context, appId, id);
      const [row] = await tx.select().from(fileExtractions).where(and(
        eq(fileExtractions.tenantId, context.tenantId), eq(fileExtractions.fileId, id),
      ));
      if (!row || row.sha256 !== file.sha256) {
        return {
          status: 'pending' as const, reasonCode: null, extractedChars: 0,
          textTruncated: false, updatedAt: null,
        };
      }
      return {
        status: row.status, reasonCode: row.reasonCode, extractedChars: row.extractedChars,
        textTruncated: row.textTruncated, updatedAt: row.updatedAt,
      };
    });
  }

  // B2-G X-S9 (difference 1): attachment download and thumbnail are one
  // audited egress action (record.file.downloaded) told apart by the
  // variant detail (the frozen B2-G accounting rule). Only the
  // authorization refusal inside readAuthorized counts as a denial —
  // thumbnail availability 404s (non-image, switch off, generation
  // failure) share the surface but are not authorization events.
  async download(context: TenantContext, appId: string, id: string) {
    let authorized: Awaited<ReturnType<FileService['readAuthorized']>>;
    try {
      authorized = await this.readAuthorized(context, appId, id);
    } catch (error) {
      if (error instanceof NotFoundException) {
        await writeStandaloneTenantAudit(context, 'record.file.downloaded', {
          targetType: 'file', targetId: id, denied: true, detail: { variant: 'file', appId },
        });
      }
      throw error;
    }
    const { file, data } = authorized;
    await writeStandaloneTenantAudit(context, 'record.file.downloaded', {
      targetType: 'file', targetId: id, detail: { variant: 'file', appId, bytes: data.length },
    });
    return new StreamableFile(data, {
      type: 'application/octet-stream',
      disposition: "attachment; filename*=UTF-8''" + encodeURIComponent(file.name).replace(/[!'()*]/g,
        (character) => '%' + character.charCodeAt(0).toString(16)),
    });
  }

  /**
   * R7 wave 1 (P2): server-generated thumbnail of an attached image.
   * Authorization is exactly the download's (app scope, record scope and
   * field view via findAuthorizedFile, inside readAuthorized); the
   * app-level thumbnailsEnabled switch then gates supply. Non-image
   * files and switch-off answer the same 404 surface as an unauthorized
   * file. Generation runs outside any transaction and is memoized in
   * the process-level cache (file bytes are immutable per file id).
   */
  async thumbnail(context: TenantContext, appId: string, id: string, size: number) {
    let authorized: Awaited<ReturnType<FileService['readAuthorized']>>;
    try {
      authorized = await this.readAuthorized(context, appId, id);
    } catch (error) {
      if (error instanceof NotFoundException) {
        await writeStandaloneTenantAudit(context, 'record.file.downloaded', {
          targetType: 'file', targetId: id, denied: true, detail: { variant: 'thumbnail', appId, size },
        });
      }
      throw error;
    }
    const { file, data } = authorized;
    if (file.contentType !== 'image/png' && file.contentType !== 'image/jpeg') {
      throw new NotFoundException('Thumbnail not available');
    }
    const enabled = await withTenantTransaction(context, async (tx) => {
      const [app] = await tx.select({ thumbnailsEnabled: apps.thumbnailsEnabled }).from(apps).where(and(
        eq(apps.tenantId, context.tenantId), eq(apps.id, appId),
      ));
      return app?.thumbnailsEnabled ?? false;
    });
    if (!enabled) throw new NotFoundException('Thumbnail not available');
    const cacheKey = file.id + ':' + size + ':' + file.sha256;
    const cached = thumbnailCache.get(cacheKey);
    if (cached) {
      await writeStandaloneTenantAudit(context, 'record.file.downloaded', {
        targetType: 'file', targetId: id, detail: { variant: 'thumbnail', appId, size, bytes: cached.data.length },
      });
      return new StreamableFile(cached.data, { type: cached.contentType });
    }
    const generated = makeThumbnail(data, file.contentType, size);
    if (!generated) throw new NotFoundException('Thumbnail not available');
    thumbnailCache.set(cacheKey, generated);
    await writeStandaloneTenantAudit(context, 'record.file.downloaded', {
      targetType: 'file', targetId: id, detail: { variant: 'thumbnail', appId, size, bytes: generated.data.length },
    });
    return new StreamableFile(generated.data, { type: generated.contentType });
  }
}

@ApiTags('files')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('apps/:appId/files')
export class FileController {
  constructor(private readonly files: FileService, private readonly sample: SamplePolicy) {}

  @Post()
  @ApiConsumes('application/octet-stream')
  @GuestAccessible()
  async upload(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Query() query: unknown, @Body() body: Buffer) {
    await this.sample.assertNotGuest(context, '添付ファイルのアップロード');
    return this.files.upload(context, parseInput(identifier, appId), parseInput(uploadInput, query), body);
  }

  @Get(':id')
  @AllowApiToken('view')
  @AllowOAuth('files:view')
  @GuestAccessible()
  download(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('id') id: string) {
    return this.files.download(context, parseInput(identifier, appId), parseInput(identifier, id));
  }

  @Get(':id/extraction')
  @GuestAccessible()
  extraction(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('id') id: string) {
    return this.files.extractionStatus(context, parseInput(identifier, appId), parseInput(identifier, id));
  }

  @Get(':id/thumbnail')
  @AllowApiToken('view')
  @GuestAccessible()
  @Header('Cache-Control', 'private, no-store')
  thumbnail(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('id') id: string,
    @Query() query: unknown) {
    const { size } = parseInput(thumbnailQuery, query);
    return this.files.thumbnail(context, parseInput(identifier, appId), parseInput(identifier, id),
      size ? Number(size) : 150);
  }
}
