import { randomBytes, randomUUID } from 'node:crypto';
import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Header, HttpException,
  Injectable, NotFoundException, Param, Post, Put, Query, Req, StreamableFile, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import {
  and, apps, eq, files, inArray, isNull, notifications, publicFormFileBindings,
  publicFormSubmissions, publicFormTenantSettings, publicForms, resolvePublicForm, sql,
  tenantMembers, withTenantTransaction,
  type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import {
  isRecordInput, tableRowLimit,
  type FieldDefinition, type FormLayout, type RecordData, type TableField,
} from '@suzubase/shared-types';
import { z } from 'zod';
import { AppSchemaService } from './app-schema';
import { formLayoutInput } from './schema-preflight';
import { AuthorizationService } from './authorization';
import { clientIp } from './client-ip';
import { FeatureGateService } from './feature-gates';
import { normalizeValue } from './field-values';
import { hasSignature } from './files';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { SYSTEM_PRINCIPAL_ID } from './ip-policy';
import { RecordService } from './records';
import { SamplePolicy } from './sample';
import { attachmentKey, localAttachmentStorage, type StorageAdapter } from './storage';
import { writeStandaloneTenantAudit, writeTenantAudit } from './tenant-audit';
import { identifier, parseInput } from './validation';

// J2 external public forms (migration 0117; brief
// J2-CONSTRUCTION-BRIEF-20261213, ledger rulings U-J-05 + U-J2-01..07).
//
// Three gate layers plus one quarantine:
//   layer 0  FeatureGate 'j2-public-forms' (factory deferred);
//   layer 1  public_form_tenant_settings.enabled (tenant administrator);
//   layer 2  public_form_tenant_settings.allowed_app_ids;
//   layer 3  public_forms.enabled + acceptance window + submission cap.
// Anonymous submissions NEVER become records directly: they land in
// public_form_submissions as 'pending' and only a reviewer holding the
// app 'create' grant can import one, through RecordService with
// source 'import' (deliberately stricter than the official kintone
// form, which stores submissions straight as records -- U-J-05).
export const PUBLIC_FORMS_GATE = 'j2-public-forms';

const NOT_ACCEPTING_BODY = { code: 'not_accepting', message: 'This form is not accepting submissions' };

const settingsInput = z.strictObject({
  enabled: z.boolean(),
  allowedAppIds: z.array(identifier).max(500),
});

const formInput = z.strictObject({
  name: z.string().trim().min(1).max(200),
  title: z.string().max(500).default(''),
  description: z.string().max(5000).default(''),
  completionMessage: z.string().max(5000).default(''),
  layout: formLayoutInput,
  enabled: z.boolean().default(false),
  startsAt: z.iso.datetime({ offset: true }).nullable().default(null),
  endsAt: z.iso.datetime({ offset: true }).nullable().default(null),
  maxSubmissions: z.number().int().min(0).max(1_000_000).nullable().default(null),
});

const submissionListQuery = z.strictObject({
  status: z.enum(['pending', 'imported', 'discarded', 'expired']).optional(),
  after: z.string().uuid().optional(),
});

const discardInput = z.strictObject({
  reason: z.string().max(2000).optional(),
});

const submissionBody = z.strictObject({
  data: z.record(z.string(), z.string()),
});

const uploadQuery = z.strictObject({
  name: z.string().trim().min(1).max(255),
  type: z.string().min(1).max(255),
  fieldId: identifier,
});

export const publicFormsHttp = {
  settingsInput, formInput, submissionListQuery, discardInput, submissionBody, uploadQuery,
  settingsReply: z.object({
    enabled: z.boolean(), allowedAppIds: z.array(z.string()),
    apps: z.array(z.object({ id: z.string(), name: z.string() })),
  }),
  formReply: z.object({
    id: z.string(), appId: z.string(), name: z.string(), title: z.string(),
    description: z.string(), completionMessage: z.string(), layout: z.array(z.object({}).passthrough()),
    publicToken: z.string(), publicPath: z.string(), enabled: z.boolean(),
    startsAt: z.string().nullable(), endsAt: z.string().nullable(),
    maxSubmissions: z.number().nullable(), pendingCount: z.number(),
    createdAt: z.string(), updatedAt: z.string(),
  }),
  formListReply: z.object({ forms: z.array(z.object({}).passthrough()) }),
  tokenReply: z.object({ publicToken: z.string(), publicPath: z.string() }),
  definitionReply: z.object({
    title: z.string(), description: z.string(), completionMessage: z.string(),
    turnstileSiteKey: z.string().nullable(), fields: z.array(z.object({}).passthrough()),
  }),
  uploadReply: z.object({
    id: z.string(), name: z.string(), contentType: z.string(), bytes: z.number(), state: z.string(),
  }),
  submitReply: z.object({ id: z.string(), status: z.string() }),
  submissionReply: z.object({}).passthrough(),
  submissionListReply: z.object({ submissions: z.array(z.object({}).passthrough()) }),
};

/** Sliding-window limiter with a configurable window (the platform
 * WindowLimiter is fixed at 60 seconds; the J2 rulings fix 10-minute
 * windows, so the same algorithm is re-run with the ruled window). */
class SlidingWindowLimiter {
  private windows = new Map<string, number[]>();
  constructor(private readonly windowMs: number) {}
  exceeded(key: string, limit: number): boolean {
    const now = Date.now();
    const fresh = (this.windows.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (fresh.length >= limit) {
      this.windows.set(key, fresh);
      return true;
    }
    if (!this.windows.has(key) && this.windows.size >= 20_000) {
      for (const [oldKey, entries] of this.windows) {
        if (!entries.length || now - entries[entries.length - 1] >= this.windowMs) this.windows.delete(oldKey);
        if (this.windows.size < 20_000) break;
      }
      if (this.windows.size >= 20_000) this.windows.delete(this.windows.keys().next().value!);
    }
    fresh.push(now);
    this.windows.set(key, fresh);
    return false;
  }
}

const writeLimiter = new SlidingWindowLimiter(600_000);
const definitionLimiter = new SlidingWindowLimiter(600_000);
const rateLimitAuditAt = new Map<string, number>();

type PublicFormRow = typeof publicForms.$inferSelect;
type PublicSubmissionRow = typeof publicFormSubmissions.$inferSelect;

/** Field types an anonymous submitter may never see or fill: directory
 * selectors would leak the tenant member directory, and the rest are
 * excluded by isRecordInput (autoNumber / calculation / layout /
 * lookup / related) or carry a formula. */
const DIRECTORY_FIELD_TYPES = new Set(['user', 'organization', 'group']);

export function isPublicFormField(field: { type: string; formula: unknown }): boolean {
  return isRecordInput(field.type as never) && !field.formula && !DIRECTORY_FIELD_TYPES.has(field.type);
}

function subsetFieldIds(layout: FormLayout): string[] {
  const ids: string[] = [];
  for (const row of layout) for (const cell of row.cells) ids.push(cell.fieldId);
  return ids;
}

function newPublicToken(): string {
  return randomBytes(32).toString('base64url');
}

function systemContext(tenantId: string): TenantContext {
  return { tenantId, userId: SYSTEM_PRINCIPAL_ID };
}

@Injectable()
export class PublicFormsService {
  private readonly storage: StorageAdapter = localAttachmentStorage();
  constructor(
    private readonly schemas: AppSchemaService,
    private readonly records: RecordService,
    private readonly gates: FeatureGateService,
    private readonly authorization: AuthorizationService,
    private readonly sample: SamplePolicy,
  ) {}

  // ----- shared gate helpers -----

  private async requireGateUsable(tx: TenantTransaction, context: TenantContext) {
    if (!await this.gates.isUsable(tx, context, PUBLIC_FORMS_GATE)) {
      throw new NotFoundException('Public forms are not available');
    }
  }

  private async requireTenantAdmin(tx: TenantTransaction, context: TenantContext) {
    const [member] = await tx.select().from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
    ));
    if (!member || !member.isAdmin || member.disabledAt || member.memberKind === 'guest') {
      throw new ForbiddenException('Tenant administrator access is required');
    }
    return member;
  }

  private async settingsRow(tx: TenantTransaction, tenantId: string) {
    const [row] = await tx.select().from(publicFormTenantSettings)
      .where(eq(publicFormTenantSettings.tenantId, tenantId));
    return row;
  }

  /** Layers 1+2 for definition writes: tenant switch on AND the app
   * on the allowed list, else the definition surface refuses (403). */
  private async requireDefinitionLayers(tx: TenantTransaction, tenantId: string, appId: string) {
    const settings = await this.settingsRow(tx, tenantId);
    if (!settings?.enabled || !settings.allowedAppIds.includes(appId)) {
      throw new ForbiddenException('Public forms are not enabled for this application');
    }
    return settings;
  }

  // ----- tenant settings (segment 1) -----

  async getSettings(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGateUsable(tx, context);
      await this.requireTenantAdmin(tx, context);
      const row = await this.settingsRow(tx, context.tenantId);
      const appRows = await tx.select({ id: apps.id, name: apps.name }).from(apps)
        .where(and(eq(apps.tenantId, context.tenantId), isNull(apps.deletedAt)))
        .orderBy(apps.name, apps.id);
      return {
        enabled: row?.enabled ?? false,
        allowedAppIds: row?.allowedAppIds ?? [],
        apps: appRows,
      };
    });
  }

  async updateSettings(context: TenantContext, input: z.infer<typeof settingsInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGateUsable(tx, context);
      await this.requireTenantAdmin(tx, context);
      const allowedAppIds = [...new Set(input.allowedAppIds)];
      if (allowedAppIds.length) {
        const found = await tx.select({ id: apps.id }).from(apps).where(and(
          eq(apps.tenantId, context.tenantId), isNull(apps.deletedAt), inArray(apps.id, allowedAppIds),
        ));
        if (found.length !== allowedAppIds.length) {
          throw new BadRequestException('allowedAppIds contains an unknown application');
        }
      }
      await tx.insert(publicFormTenantSettings).values({
        tenantId: context.tenantId, enabled: input.enabled, allowedAppIds,
        updatedBy: context.userId,
      }).onConflictDoUpdate({
        target: publicFormTenantSettings.tenantId,
        set: { enabled: input.enabled, allowedAppIds, updatedBy: context.userId, updatedAt: sql`now()` },
      });
      await writeTenantAudit(tx, context, 'public_form.settings.updated', 'tenant', context.tenantId, {
        enabled: input.enabled, allowedAppIds,
      });
      const appRows = await tx.select({ id: apps.id, name: apps.name }).from(apps)
        .where(and(eq(apps.tenantId, context.tenantId), isNull(apps.deletedAt)))
        .orderBy(apps.name, apps.id);
      return { enabled: input.enabled, allowedAppIds, apps: appRows };
    });
  }

  // ----- form definitions (segment 1) -----

  private validateLayout(fields: FieldDefinition[], layout: FormLayout) {
    const byId = new Map(fields.map((field) => [field.fieldId, field]));
    const seen = new Set<string>();
    const errors: { field: string; message: string }[] = [];
    for (const row of layout) {
      for (const cell of row.cells) {
        const field = byId.get(cell.fieldId);
        if (!field) {
          errors.push({ field: cell.fieldId, message: 'Unknown field' });
        } else if (!isPublicFormField(field)) {
          errors.push({ field: cell.fieldId, message: 'This field type cannot be published on a public form' });
        } else if (seen.has(cell.fieldId)) {
          errors.push({ field: cell.fieldId, message: 'Field is selected more than once' });
        }
        seen.add(cell.fieldId);
      }
    }
    if (!seen.size) errors.push({ field: 'layout', message: 'Select at least one field' });
    if (errors.length) throw new BadRequestException(errors);
  }

  private async formView(tx: TenantTransaction, tenantId: string, form: PublicFormRow) {
    const [pending] = await tx.select({ value: sql<number>`count(*)::int` }).from(publicFormSubmissions)
      .where(and(eq(publicFormSubmissions.tenantId, tenantId),
        eq(publicFormSubmissions.formId, form.id), eq(publicFormSubmissions.status, 'pending')));
    return {
      id: form.id, appId: form.appId, name: form.name, title: form.title,
      description: form.description, completionMessage: form.completionMessage,
      layout: form.layout, publicToken: form.publicToken,
      publicPath: `/public/forms/${form.publicToken}`,
      enabled: form.enabled, startsAt: form.startsAt, endsAt: form.endsAt,
      maxSubmissions: form.maxSubmissions, pendingCount: pending?.value ?? 0,
      createdAt: form.createdAt, updatedAt: form.updatedAt,
    };
  }

  private async loadForm(tx: TenantTransaction, context: TenantContext, appId: string, formId: string) {
    const [form] = await tx.select().from(publicForms).where(and(
      eq(publicForms.tenantId, context.tenantId), eq(publicForms.appId, appId),
      eq(publicForms.id, formId), isNull(publicForms.deletedAt),
    ));
    if (!form) throw new NotFoundException('Public form not found');
    return form;
  }

  async listForms(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGateUsable(tx, context);
      await this.schemas.managedApp(tx, context, appId);
      const rows = await tx.select().from(publicForms).where(and(
        eq(publicForms.tenantId, context.tenantId), eq(publicForms.appId, appId),
        isNull(publicForms.deletedAt),
      )).orderBy(publicForms.createdAt, publicForms.id);
      const forms = [];
      for (const row of rows) forms.push(await this.formView(tx, context.tenantId, row));
      return { forms };
    });
  }

  async createForm(context: TenantContext, appId: string, input: z.infer<typeof formInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGateUsable(tx, context);
      const app = await this.schemas.managedApp(tx, context, appId);
      await this.requireDefinitionLayers(tx, context.tenantId, appId);
      if (input.startsAt && input.endsAt && input.startsAt >= input.endsAt) {
        throw new BadRequestException('startsAt must be before endsAt');
      }
      const fields = await this.schemas.getFields(tx, context, appId, app.publishedSchemaVersion);
      this.validateLayout(fields, input.layout);
      const [form] = await tx.insert(publicForms).values({
        tenantId: context.tenantId, appId, name: input.name, title: input.title,
        description: input.description, completionMessage: input.completionMessage,
        layout: input.layout, publicToken: newPublicToken(), enabled: input.enabled,
        startsAt: input.startsAt, endsAt: input.endsAt, maxSubmissions: input.maxSubmissions,
        createdBy: context.userId, updatedBy: context.userId,
      }).returning();
      await writeTenantAudit(tx, context, 'public_form.created', 'public_form', form.id, {
        appId, name: input.name, enabled: input.enabled,
        fieldIds: subsetFieldIds(input.layout),
      });
      return this.formView(tx, context.tenantId, form);
    });
  }

  async getForm(context: TenantContext, appId: string, formId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGateUsable(tx, context);
      await this.schemas.managedApp(tx, context, appId);
      const form = await this.loadForm(tx, context, appId, formId);
      return this.formView(tx, context.tenantId, form);
    });
  }

  async updateForm(context: TenantContext, appId: string, formId: string, input: z.infer<typeof formInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGateUsable(tx, context);
      const app = await this.schemas.managedApp(tx, context, appId);
      await this.requireDefinitionLayers(tx, context.tenantId, appId);
      const form = await this.loadForm(tx, context, appId, formId);
      if (input.startsAt && input.endsAt && input.startsAt >= input.endsAt) {
        throw new BadRequestException('startsAt must be before endsAt');
      }
      const fields = await this.schemas.getFields(tx, context, appId, app.publishedSchemaVersion);
      this.validateLayout(fields, input.layout);
      const [updated] = await tx.update(publicForms).set({
        name: input.name, title: input.title, description: input.description,
        completionMessage: input.completionMessage, layout: input.layout,
        enabled: input.enabled, startsAt: input.startsAt, endsAt: input.endsAt,
        maxSubmissions: input.maxSubmissions, updatedBy: context.userId, updatedAt: sql`now()`,
      }).where(and(eq(publicForms.tenantId, context.tenantId), eq(publicForms.id, form.id))).returning();
      await writeTenantAudit(tx, context, 'public_form.updated', 'public_form', form.id, {
        appId, name: input.name, enabled: input.enabled,
        fieldIds: subsetFieldIds(input.layout),
      });
      return this.formView(tx, context.tenantId, updated);
    });
  }

  async deleteForm(context: TenantContext, appId: string, formId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGateUsable(tx, context);
      await this.schemas.managedApp(tx, context, appId);
      const form = await this.loadForm(tx, context, appId, formId);
      await tx.update(publicForms).set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
        .where(and(eq(publicForms.tenantId, context.tenantId), eq(publicForms.id, form.id)));
      await writeTenantAudit(tx, context, 'public_form.deleted', 'public_form', form.id, { appId });
      return { id: form.id, deleted: true };
    });
  }

  async regenerateToken(context: TenantContext, appId: string, formId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGateUsable(tx, context);
      await this.schemas.managedApp(tx, context, appId);
      const form = await this.loadForm(tx, context, appId, formId);
      const publicToken = newPublicToken();
      await tx.update(publicForms).set({ publicToken, updatedBy: context.userId, updatedAt: sql`now()` })
        .where(and(eq(publicForms.tenantId, context.tenantId), eq(publicForms.id, form.id)));
      await writeTenantAudit(tx, context, 'public_form.token_regenerated', 'public_form', form.id, { appId });
      return { publicToken, publicPath: `/public/forms/${publicToken}` };
    });
  }

  // ----- public surface (segment 2) -----

  /** Resolve + load everything the public path needs. Every refusal
   * before the acceptance check is a 404 so the surface cannot be used
   * to probe which layer is closed. */
  private async loadPublicForm(tx: TenantTransaction, tenantId: string, formId: string) {
    const [form] = await tx.select().from(publicForms).where(and(
      eq(publicForms.tenantId, tenantId), eq(publicForms.id, formId), isNull(publicForms.deletedAt),
    ));
    if (!form) throw new NotFoundException('Public form not found');
    const state = await this.gates.effectiveState(tx, tenantId, PUBLIC_FORMS_GATE);
    if (state !== 'available') throw new NotFoundException('Public form not found');
    const settings = await this.settingsRow(tx, tenantId);
    if (!settings?.enabled || !settings.allowedAppIds.includes(form.appId)) {
      throw new NotFoundException('Public form not found');
    }
    const [app] = await tx.select().from(apps).where(and(
      eq(apps.tenantId, tenantId), eq(apps.id, form.appId), isNull(apps.deletedAt),
    ));
    if (!app || app.archivedAt) throw new NotFoundException('Public form not found');
    return { form, app };
  }

  private async requireAccepting(tx: TenantTransaction, form: PublicFormRow) {
    const now = new Date();
    let accepting = form.enabled
      && (!form.startsAt || new Date(form.startsAt) <= now)
      && (!form.endsAt || now < new Date(form.endsAt));
    if (accepting && form.maxSubmissions !== null) {
      const [row] = await tx.select({ value: sql<number>`count(*)::int` }).from(publicFormSubmissions)
        .where(and(eq(publicFormSubmissions.tenantId, form.tenantId),
          eq(publicFormSubmissions.formId, form.id), sql`${publicFormSubmissions.status} <> 'discarded'`));
      accepting = (row?.value ?? 0) < form.maxSubmissions;
    }
    if (!accepting) throw new ForbiddenException(NOT_ACCEPTING_BODY);
  }

  /** The live public subset: layout cells whose field still exists in
   * the published schema and is still publishable. Schema drift after
   * definition simply drops the cell from the public surface. */
  private publicSubset(form: PublicFormRow, fields: FieldDefinition[]) {
    const byId = new Map(fields.map((field) => [field.fieldId, field]));
    const subset: FieldDefinition[] = [];
    for (const fieldId of subsetFieldIds(form.layout)) {
      const field = byId.get(fieldId);
      if (field && isPublicFormField(field)) subset.push(field);
    }
    return subset;
  }

  private publicFieldView(field: FieldDefinition) {
    const view: Record<string, unknown> = {
      fieldId: field.fieldId, name: field.name, type: field.type, required: field.required,
      options: field.options.filter((option) => !option.disabled)
        .map((option) => ({ value: option.value, label: option.label })),
    };
    if (field.type === 'table' && field.table) {
      view.table = {
        minRows: field.table.minRows, maxRows: field.table.maxRows,
        fields: field.table.fields.filter((sub) => isPublicFormField(sub)).map((sub) => ({
          fieldId: sub.fieldId, name: sub.name, type: sub.type, required: sub.required,
          options: sub.options.filter((option) => !option.disabled)
            .map((option) => ({ value: option.value, label: option.label })),
        })),
      };
    }
    return view;
  }

  async getDefinition(token: string, ip: string) {
    if (definitionLimiter.exceeded(`get:${ip}`, 300)) {
      throw new HttpException('Too many requests', 429);
    }
    const resolved = await resolvePublicForm(token);
    if (!resolved) throw new NotFoundException('Public form not found');
    const context = systemContext(resolved.tenantId);
    return withTenantTransaction(context, async (tx) => {
      const { form, app } = await this.loadPublicForm(tx, resolved.tenantId, resolved.formId);
      await this.requireAccepting(tx, form);
      const fields = await this.schemas.getFields(tx, context, form.appId, app.publishedSchemaVersion);
      const subset = this.publicSubset(form, fields);
      return {
        title: form.title, description: form.description,
        completionMessage: form.completionMessage,
        turnstileSiteKey: process.env.TURNSTILE_SITE_KEY ?? null,
        fields: subset.map((field) => this.publicFieldView(field)),
      };
    });
  }

  private checkWriteLimits(tenantId: string, formId: string, ip: string) {
    const limited = writeLimiter.exceeded(`form-ip:${formId}:${ip}`, 10)
      || writeLimiter.exceeded(`form:${formId}`, 60)
      || writeLimiter.exceeded(`ip:${ip}`, 30);
    if (limited) {
      const last = rateLimitAuditAt.get(formId) ?? 0;
      if (Date.now() - last >= 60_000) {
        rateLimitAuditAt.set(formId, Date.now());
        void writeStandaloneTenantAudit(systemContext(tenantId), 'public_form.submission.received',
          { targetType: 'public_form', targetId: formId, detail: { result: 'rate_limited', ip }, denied: true });
      }
      throw new HttpException('Too many requests', 429);
    }
  }

  private async requireTurnstile(token: string | undefined, ip: string) {
    if (!await this.sample.verifyTurnstile(token, ip)) {
      throw new ForbiddenException('Turnstile verification failed');
    }
  }

  async uploadPublicFile(token: string, input: z.infer<typeof uploadQuery>, body: Buffer,
    turnstileToken: string | undefined, ip: string) {
    if (!Buffer.isBuffer(body)) throw new BadRequestException('Expected a binary upload');
    const resolved = await resolvePublicForm(token);
    if (!resolved) throw new NotFoundException('Public form not found');
    this.checkWriteLimits(resolved.tenantId, resolved.formId, ip);
    await this.requireTurnstile(turnstileToken, ip);
    const context = systemContext(resolved.tenantId);
    const pending = await withTenantTransaction(context, async (tx) => {
      const { form, app } = await this.loadPublicForm(tx, resolved.tenantId, resolved.formId);
      await this.requireAccepting(tx, form);
      const fields = await this.schemas.getFields(tx, context, form.appId, app.publishedSchemaVersion);
      const subset = this.publicSubset(form, fields);
      // The upload is addressed either at a top-level attachment field
      // of the subset or at an attachment subfield of a subset table.
      const field = subset.find((candidate) => candidate.fieldId === input.fieldId
        && candidate.type === 'attachment')
        ?? subset.find((candidate) => candidate.type === 'table' && candidate.table
          && candidate.table.fields.some((sub) => sub.fieldId === input.fieldId
            && sub.type === 'attachment' && isPublicFormField(sub)));
      if (!field) {
        throw new BadRequestException('Field is not an attachment field of this form');
      }
      if (body.length > app.attachmentMaxBytes) {
        throw new BadRequestException({ file: input.name, message: 'File exceeds the application size limit' });
      }
      if (!app.attachmentTypes.includes(input.type) || !hasSignature(input.type as never, body)) {
        throw new BadRequestException({ file: input.name, message: 'File type is not allowed or failed its signature check' });
      }
      const [file] = await tx.insert(files).values({
        tenantId: resolved.tenantId, appId: form.appId, uploadedBy: SYSTEM_PRINCIPAL_ID,
        name: input.name, contentType: input.type, bytes: body.length,
      }).returning();
      return { file, formId: form.id, appId: form.appId };
    });
    const key = attachmentKey(resolved.tenantId, pending.appId, pending.file.id);
    try {
      return await withTenantTransaction(context, async (tx) => {
        const [temporary] = await tx.select({ id: files.id }).from(files).where(and(
          eq(files.tenantId, resolved.tenantId), eq(files.appId, pending.appId),
          eq(files.id, pending.file.id), eq(files.state, 'TEMPORARY'),
        )).for('update');
        if (!temporary) throw new Error('Pending file expired during upload');
        const result = await this.storage.put(key, body);
        const [ready] = await tx.update(files).set({ state: 'READY', sha256: result.sha256 })
          .where(and(eq(files.tenantId, resolved.tenantId), eq(files.appId, pending.appId),
            eq(files.id, pending.file.id), eq(files.state, 'TEMPORARY')))
          .returning({ id: files.id, name: files.name, contentType: files.contentType, bytes: files.bytes, state: files.state });
        if (!ready) throw new Error('Pending file changed during upload');
        await tx.insert(publicFormFileBindings).values({
          tenantId: resolved.tenantId, fileId: pending.file.id, appId: pending.appId,
          formId: pending.formId, expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        });
        return ready;
      });
    } catch (error) {
      await withTenantTransaction(context, async (tx) => {
        const [failed] = await tx.update(files).set({ state: 'DELETED', deletedAt: sql`clock_timestamp()` })
          .where(and(eq(files.tenantId, resolved.tenantId), eq(files.appId, pending.appId),
            eq(files.id, pending.file.id), eq(files.state, 'TEMPORARY'))).returning();
        if (failed) await this.storage.removeIncomplete(key);
      }).catch(() => undefined);
      throw error;
    }
  }

  /** Strict per-field validation of one submission against the live
   * public subset. Returns the normalized record-shaped data plus the
   * attachment file ids it references (top-level and inside tables). */
  private async validateSubmissionData(tx: TenantTransaction, tenantId: string,
    form: PublicFormRow, app: { attachmentMaxCount: number },
    subset: FieldDefinition[], data: Record<string, string>) {
    const errors: { field: string; message: string }[] = [];
    const byId = new Map(subset.map((field) => [field.fieldId, field]));
    const normalized: RecordData = {};
    const fileIds: string[] = [];
    for (const fieldId of Object.keys(data)) {
      if (!byId.has(fieldId)) errors.push({ field: fieldId, message: 'Field is not part of this form' });
    }
    const parseFileIds = (fieldId: string, value: string): string[] | undefined => {
      try {
        const parsed: unknown = JSON.parse(value || '[]');
        if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== 'string')) return undefined;
        if (parsed.length > app.attachmentMaxCount) {
          errors.push({ field: fieldId, message: 'Too many files' });
          return undefined;
        }
        return parsed as string[];
      } catch {
        return undefined;
      }
    };
    for (const field of subset) {
      const raw = data[field.fieldId];
      const present = raw !== undefined && raw !== '' && raw !== '[]';
      if (field.required && !present) {
        errors.push({ field: field.fieldId, message: 'This field is required' });
        continue;
      }
      if (raw === undefined) continue;
      if (field.type === 'attachment') {
        const ids = parseFileIds(field.fieldId, raw);
        if (!ids) {
          errors.push({ field: field.fieldId, message: 'Invalid attachment value' });
          continue;
        }
        fileIds.push(...ids);
        normalized[field.fieldId] = JSON.stringify(ids);
        continue;
      }
      if (field.type === 'table' && field.table) {
        const table = this.validateTableValue(field, raw, parseFileIds, errors);
        if (table) {
          fileIds.push(...table.fileIds);
          normalized[field.fieldId] = table.value;
        }
        continue;
      }
      const value = raw === '' ? '' : normalizeValue(field.type, raw, field.options, field.attributes ?? undefined);
      if (value === undefined) {
        errors.push({ field: field.fieldId, message: `Invalid ${field.type} value` });
        continue;
      }
      normalized[field.fieldId] = value;
    }
    if (errors.length) throw new BadRequestException(errors);
    // Attachment provenance: every referenced file must carry a live,
    // unconsumed binding issued by THIS form's upload endpoint.
    if (fileIds.length) {
      const unique = [...new Set(fileIds)];
      const bindings = await tx.select({ fileId: publicFormFileBindings.fileId })
        .from(publicFormFileBindings).where(and(
          eq(publicFormFileBindings.tenantId, tenantId),
          eq(publicFormFileBindings.formId, form.id),
          inArray(publicFormFileBindings.fileId, unique),
          isNull(publicFormFileBindings.submissionId),
          sql`${publicFormFileBindings.expiresAt} > now()`,
        ));
      if (bindings.length !== unique.length) {
        throw new BadRequestException('Attachment files are not staged for this form');
      }
    }
    return { normalized, fileIds };
  }

  private validateTableValue(field: FieldDefinition, raw: string,
    parseFileIds: (fieldId: string, value: string) => string[] | undefined,
    errors: { field: string; message: string }[]) {
    const table = field.table!;
    let rows: { rowId: string; data: Record<string, string> }[];
    try {
      const parsed: unknown = JSON.parse(raw || '[]');
      if (!Array.isArray(parsed)) throw new Error('not an array');
      rows = parsed as { rowId: string; data: Record<string, string> }[];
    } catch {
      errors.push({ field: field.fieldId, message: 'Invalid subtable rows' });
      return undefined;
    }
    if (rows.length > Math.min(table.maxRows, tableRowLimit) || rows.length < table.minRows) {
      errors.push({ field: field.fieldId, message: `Expected ${table.minRows} to ${table.maxRows} rows` });
      return undefined;
    }
    const subfields = new Map(table.fields.filter((sub) => isPublicFormField(sub))
      .map((sub) => [sub.fieldId, sub]));
    const fileIds: string[] = [];
    const normalizedRows: { rowId: string; data: Record<string, string> }[] = [];
    for (const [index, row] of rows.entries()) {
      if (!row || typeof row.rowId !== 'string' || !row.data || typeof row.data !== 'object') {
        errors.push({ field: field.fieldId, message: `Invalid row ${index + 1}` });
        return undefined;
      }
      const normalizedData: Record<string, string> = {};
      for (const subId of Object.keys(row.data)) {
        if (!subfields.has(subId)) {
          errors.push({ field: field.fieldId, message: `Field is not part of this form in row ${index + 1}` });
          return undefined;
        }
      }
      for (const sub of subfields.values()) {
        const value = row.data[sub.fieldId];
        const present = value !== undefined && value !== '' && value !== '[]';
        if (sub.required && !present) {
          errors.push({ field: field.fieldId, message: `A required subfield is empty in row ${index + 1}` });
          return undefined;
        }
        if (value === undefined) continue;
        if (sub.type === 'attachment') {
          const ids = parseFileIds(field.fieldId, value);
          if (!ids) {
            errors.push({ field: field.fieldId, message: `Invalid attachment value in row ${index + 1}` });
            return undefined;
          }
          fileIds.push(...ids);
          normalizedData[sub.fieldId] = JSON.stringify(ids);
          continue;
        }
        const normalizedValue = value === '' ? ''
          : normalizeValue(sub.type, value, sub.options, sub.attributes ?? undefined);
        if (normalizedValue === undefined) {
          errors.push({ field: field.fieldId, message: `Invalid ${sub.type} value in row ${index + 1}` });
          return undefined;
        }
        normalizedData[sub.fieldId] = normalizedValue;
      }
      normalizedRows.push({ rowId: row.rowId, data: normalizedData });
    }
    return { value: JSON.stringify(normalizedRows), fileIds };
  }

  async submitPublic(token: string, input: z.infer<typeof submissionBody>,
    turnstileToken: string | undefined, ip: string, userAgent: string | undefined) {
    const resolved = await resolvePublicForm(token);
    if (!resolved) throw new NotFoundException('Public form not found');
    this.checkWriteLimits(resolved.tenantId, resolved.formId, ip);
    await this.requireTurnstile(turnstileToken, ip);
    const context = systemContext(resolved.tenantId);
    return withTenantTransaction(context, async (tx) => {
      const { form, app } = await this.loadPublicForm(tx, resolved.tenantId, resolved.formId);
      await this.requireAccepting(tx, form);
      const fields = await this.schemas.getFields(tx, context, form.appId, app.publishedSchemaVersion);
      const subset = this.publicSubset(form, fields);
      const { normalized, fileIds } = await this.validateSubmissionData(
        tx, resolved.tenantId, form, app, subset, input.data);
      const [submission] = await tx.insert(publicFormSubmissions).values({
        tenantId: resolved.tenantId, formId: form.id, appId: form.appId, status: 'pending',
        data: normalized, submitterIp: ip, submitterUserAgent: userAgent ?? null,
      }).returning();
      if (fileIds.length) {
        const consumed = await tx.update(publicFormFileBindings)
          .set({ submissionId: submission.id })
          .where(and(eq(publicFormFileBindings.tenantId, resolved.tenantId),
            eq(publicFormFileBindings.formId, form.id),
            inArray(publicFormFileBindings.fileId, [...new Set(fileIds)]),
            isNull(publicFormFileBindings.submissionId)))
          .returning({ fileId: publicFormFileBindings.fileId });
        if (consumed.length !== new Set(fileIds).size) {
          throw new BadRequestException('Attachment files are not staged for this form');
        }
      }
      await writeTenantAudit(tx, context, 'public_form.submission.received', 'public_form', form.id, {
        appId: form.appId, submissionId: submission.id, ip,
        fieldCount: Object.keys(normalized).length,
      });
      await this.notifyAppManagers(tx, form, app, submission.id);
      return { id: submission.id, status: submission.status };
    });
  }

  /** New-submission notification for the app's managers (tenant
   * administrators included by the manage scope itself). Direct insert
   * on the SYSTEM channel, following the people/automation precedent:
   * the title names the form, the body and payload never carry
   * submission field values. */
  private async notifyAppManagers(tx: TenantTransaction, form: PublicFormRow,
    app: { id: string; name: string }, submissionId: string) {
    const members = await tx.select({
      userId: tenantMembers.userId, isAdmin: tenantMembers.isAdmin,
    }).from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, form.tenantId), isNull(tenantMembers.disabledAt),
      sql`${tenantMembers.memberKind} <> 'guest'`,
    ));
    const recipients: string[] = [];
    for (const member of members) {
      if (member.isAdmin) {
        recipients.push(member.userId);
        continue;
      }
      const memberContext: TenantContext = { tenantId: form.tenantId, userId: member.userId };
      const [managed] = await tx.select({ id: apps.id }).from(apps).where(and(
        eq(apps.id, app.id), this.authorization.appManagementScope(memberContext),
      ));
      if (managed) recipients.push(member.userId);
    }
    for (const userId of recipients) {
      await tx.insert(notifications).values({
        tenantId: form.tenantId, sourceType: 'SYSTEM', appId: null, recordId: null, eventId: null,
        userId, ruleKey: 'public_form:submission',
        title: `公開フォーム「${form.name}」に新しい投稿があります`,
        body: '隔離受信箱に新しい投稿が届きました。内容はアプリ設定の外部公開フォーム受信箱で確認できます。',
        sourceEventId: randomUUID(),
        dedupKey: `public-form-submission:${submissionId}:${userId}`,
        eventType: 'PUBLIC_FORM_SUBMISSION', targetRole: null,
        payload: { kind: 'public_form_submission', appId: app.id, formId: form.id, submissionId },
        occurredAt: new Date().toISOString(), emailState: 'skipped',
      }).onConflictDoNothing();
    }
  }

  // ----- quarantine review (segment 3) -----

  /** The review surface is fenced by the app 'create' grant: members
   * without it cannot even list the inbox (the platform writable()
   * answers NotFound; the J2 brief freezes the refusal as 403). */
  private async requireCreateGrant(tx: TenantTransaction, context: TenantContext, appId: string) {
    try {
      return await this.schemas.writable(tx, context, appId, 'create');
    } catch (error) {
      if (error instanceof NotFoundException) throw new ForbiddenException('无权限');
      throw error;
    }
  }

  private async loadSubmission(tx: TenantTransaction, context: TenantContext,
    appId: string, submissionId: string) {
    const [submission] = await tx.select().from(publicFormSubmissions).where(and(
      eq(publicFormSubmissions.tenantId, context.tenantId),
      eq(publicFormSubmissions.appId, appId), eq(publicFormSubmissions.id, submissionId),
    ));
    if (!submission) throw new NotFoundException('Submission not found');
    return submission;
  }

  /** The files staged for one submission, per the binding ledger --
   * the provenance record written at submit time. */
  private async submissionFileIds(tx: TenantTransaction, tenantId: string, submissionId: string) {
    const rows = await tx.select({ fileId: publicFormFileBindings.fileId })
      .from(publicFormFileBindings).where(and(
        eq(publicFormFileBindings.tenantId, tenantId),
        eq(publicFormFileBindings.submissionId, submissionId),
      ));
    return rows.map((row) => row.fileId);
  }

  private submissionPreview(app: { titleFieldId: string | null },
    fields: FieldDefinition[], form: PublicFormRow, submission: PublicSubmissionRow) {
    const byId = new Map(fields.map((field) => [field.fieldId, field]));
    const orderedIds: string[] = [];
    if (app.titleFieldId && submission.data[app.titleFieldId] !== undefined) orderedIds.push(app.titleFieldId);
    for (const fieldId of subsetFieldIds(form.layout)) {
      if (submission.data[fieldId] !== undefined && !orderedIds.includes(fieldId)) orderedIds.push(fieldId);
    }
    for (const fieldId of Object.keys(submission.data)) {
      if (!orderedIds.includes(fieldId)) orderedIds.push(fieldId);
    }
    return {
      id: submission.id, formId: submission.formId, formName: form.name,
      status: submission.status, submittedAt: submission.submittedAt,
      reviewedBy: submission.reviewedBy, reviewedAt: submission.reviewedAt,
      importedRecordId: submission.importedRecordId,
      preview: orderedIds.slice(0, 4).map((fieldId) => ({
        fieldId, name: byId.get(fieldId)?.name ?? fieldId,
        value: String(submission.data[fieldId] ?? '').slice(0, 100),
      })),
    };
  }

  async listSubmissions(context: TenantContext, appId: string,
    query: z.infer<typeof submissionListQuery>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGateUsable(tx, context);
      const { app } = await this.requireCreateGrant(tx, context, appId);
      const fields = await this.schemas.getFields(tx, context, appId, app.publishedSchemaVersion);
      const conditions = [
        eq(publicFormSubmissions.tenantId, context.tenantId),
        eq(publicFormSubmissions.appId, appId),
      ];
      if (query.status) conditions.push(eq(publicFormSubmissions.status, query.status));
      if (query.after) {
        const [cursor] = await tx.select().from(publicFormSubmissions).where(and(
          eq(publicFormSubmissions.tenantId, context.tenantId),
          eq(publicFormSubmissions.appId, appId),
          eq(publicFormSubmissions.id, query.after)));
        if (!cursor) throw new NotFoundException('Submission not found.');
        conditions.push(sql`(${publicFormSubmissions.submittedAt}, ${publicFormSubmissions.id}) < (${cursor.submittedAt}, ${cursor.id})`);
      }
      const rows = await tx.select().from(publicFormSubmissions).where(and(...conditions))
        .orderBy(sql`${publicFormSubmissions.submittedAt} DESC`, sql`${publicFormSubmissions.id} DESC`)
        .limit(100);
      const formIds = [...new Set(rows.map((row) => row.formId))];
      const formRows = formIds.length
        ? await tx.select().from(publicForms).where(and(
          eq(publicForms.tenantId, context.tenantId), inArray(publicForms.id, formIds)))
        : [];
      const formsById = new Map(formRows.map((form) => [form.id, form]));
      return {
        submissions: rows.map((row) => this.submissionPreview(app, fields,
          formsById.get(row.formId) ?? ({ name: '', layout: [] } as unknown as PublicFormRow), row)),
        next: rows.length === 100 ? rows[rows.length - 1]!.id : null,
      };
    });
  }

  private async submissionDetail(tx: TenantTransaction, context: TenantContext,
    appId: string, submission: PublicSubmissionRow) {
    const [appRow] = await tx.select().from(apps).where(and(
      eq(apps.tenantId, context.tenantId), eq(apps.id, appId)));
    const fields = appRow
      ? await this.schemas.getFields(tx, context, appId, appRow.publishedSchemaVersion)
      : [];
    const fileIds = await this.submissionFileIds(tx, context.tenantId, submission.id);
    const fileRows = fileIds.length
      ? await tx.select({
        id: files.id, name: files.name, contentType: files.contentType,
        bytes: files.bytes, state: files.state,
      }).from(files).where(and(eq(files.tenantId, context.tenantId), inArray(files.id, fileIds)))
      : [];
    const fieldByFileId = new Map<string, string>();
    const collect = (data: Record<string, string>, definitions: { fieldId: string; type: string }[]) => {
      for (const definition of definitions) {
        if (definition.type !== 'attachment' || !data[definition.fieldId]) continue;
        try {
          const parsed: unknown = JSON.parse(data[definition.fieldId]);
          if (Array.isArray(parsed)) {
            for (const id of parsed) if (typeof id === 'string') fieldByFileId.set(id, definition.fieldId);
          }
        } catch { /* display labelling only */ }
      }
    };
    collect(submission.data, fields);
    for (const field of fields) {
      if (field.type !== 'table' || !field.table || !submission.data[field.fieldId]) continue;
      try {
        const rows: unknown = JSON.parse(submission.data[field.fieldId]);
        if (Array.isArray(rows)) {
          for (const row of rows) {
            if (row && typeof row === 'object' && 'data' in row) {
              collect((row as { data: Record<string, string> }).data, field.table.fields);
            }
          }
        }
      } catch { /* display labelling only */ }
    }
    return {
      id: submission.id, formId: submission.formId, appId: submission.appId,
      status: submission.status, data: submission.data,
      submitterIp: submission.submitterIp, submitterUserAgent: submission.submitterUserAgent,
      submittedAt: submission.submittedAt, reviewedBy: submission.reviewedBy,
      reviewedAt: submission.reviewedAt, discardReason: submission.discardReason,
      importedRecordId: submission.importedRecordId,
      attachments: fileRows.map((file) => ({
        fieldId: fieldByFileId.get(file.id) ?? null, fileId: file.id, name: file.name,
        contentType: file.contentType, bytes: file.bytes, state: file.state,
      })),
    };
  }

  async getSubmission(context: TenantContext, appId: string, submissionId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGateUsable(tx, context);
      await this.requireCreateGrant(tx, context, appId);
      const submission = await this.loadSubmission(tx, context, appId, submissionId);
      return this.submissionDetail(tx, context, appId, submission);
    });
  }

  async downloadSubmissionFile(context: TenantContext, appId: string,
    submissionId: string, fileId: string) {
    const staged = await withTenantTransaction(context, async (tx) => {
      await this.requireGateUsable(tx, context);
      await this.requireCreateGrant(tx, context, appId);
      const submission = await this.loadSubmission(tx, context, appId, submissionId);
      const stagedIds = await this.submissionFileIds(tx, context.tenantId, submission.id);
      if (!stagedIds.includes(fileId)) throw new NotFoundException('File not found');
      const [file] = await tx.select().from(files).where(and(
        eq(files.tenantId, context.tenantId), eq(files.appId, appId), eq(files.id, fileId),
      ));
      if (!file || (file.state !== 'READY' && file.state !== 'ATTACHED') || !file.sha256) {
        throw new NotFoundException('File not found');
      }
      return file;
    });
    const data = await this.storage.read(
      attachmentKey(staged.tenantId, staged.appId, staged.id), staged.sha256!);
    return new StreamableFile(data, {
      type: staged.contentType, length: staged.bytes,
      disposition: `attachment; filename*=UTF-8''${encodeURIComponent(staged.name)}`,
    });
  }

  async approveSubmission(context: TenantContext, appId: string, submissionId: string) {
    try {
      return await withTenantTransaction(context, async (tx) => {
        await this.requireGateUsable(tx, context);
        const grant = await this.requireCreateGrant(tx, context, appId);
        const submission = await this.loadSubmission(tx, context, appId, submissionId);
        if (submission.status !== 'pending') {
          throw new ForbiddenException('Submission has already been reviewed');
        }
        const fileIds = await this.submissionFileIds(tx, context.tenantId, submission.id);
        const record = await this.records.persistCreate(tx, context, appId,
          { ...submission.data }, grant, 'import', undefined, undefined, undefined,
          new Set(fileIds));
        await tx.update(publicFormSubmissions).set({
          status: 'imported', reviewedBy: context.userId, reviewedAt: sql`now()`,
          importedRecordId: record.id, updatedAt: sql`now()`,
        }).where(and(eq(publicFormSubmissions.tenantId, context.tenantId),
          eq(publicFormSubmissions.id, submission.id)));
        await tx.delete(publicFormFileBindings).where(and(
          eq(publicFormFileBindings.tenantId, context.tenantId),
          eq(publicFormFileBindings.submissionId, submission.id)));
        await writeTenantAudit(tx, context, 'public_form.submission.imported',
          'public_form_submission', submission.id, {
            appId, formId: submission.formId, recordId: record.id,
          });
        return { id: submission.id, status: 'imported', recordId: record.id };
      });
    } catch (error) {
      // Import-time validation failures (schema drift after submission:
      // field deleted / type changed / newly required) surface as 422
      // and the submission stays pending for a later retry or discard.
      if (error instanceof BadRequestException) {
        throw new HttpException({
          code: 'import_validation_failed',
          message: 'The submission no longer matches the application schema',
          details: error.getResponse(),
        }, 422);
      }
      if (error instanceof ForbiddenException && error.message === 'Submission has already been reviewed') {
        throw new HttpException({ code: 'already_reviewed', message: error.message }, 409);
      }
      throw error;
    }
  }

  async discardSubmission(context: TenantContext, appId: string, submissionId: string,
    input: z.infer<typeof discardInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGateUsable(tx, context);
      await this.requireCreateGrant(tx, context, appId);
      const submission = await this.loadSubmission(tx, context, appId, submissionId);
      if (submission.status !== 'pending') {
        throw new HttpException({ code: 'already_reviewed', message: 'Submission has already been reviewed' }, 409);
      }
      const fieldCount = Object.keys(submission.data).length;
      await this.purgeSubmissionFiles(tx, context.tenantId, submission.id);
      await tx.update(publicFormSubmissions).set({
        status: 'discarded', data: {}, reviewedBy: context.userId, reviewedAt: sql`now()`,
        discardReason: input.reason ?? null, updatedAt: sql`now()`,
      }).where(and(eq(publicFormSubmissions.tenantId, context.tenantId),
        eq(publicFormSubmissions.id, submission.id)));
      await writeTenantAudit(tx, context, 'public_form.submission.discarded',
        'public_form_submission', submission.id, {
          appId, formId: submission.formId,
          reasonProvided: Boolean(input.reason), fieldCount,
        });
      return { id: submission.id, status: 'discarded' };
    });
  }

  /** Delete the staged attachment bytes + rows of one submission and
   * drop its bindings (the payload purge shared by discard, expiry
   * and retention). */
  private async purgeSubmissionFiles(tx: TenantTransaction, tenantId: string, submissionId: string) {
    const fileIds = await this.submissionFileIds(tx, tenantId, submissionId);
    for (const fileId of fileIds) {
      const [file] = await tx.select().from(files).where(and(
        eq(files.tenantId, tenantId), eq(files.id, fileId),
      )).for('update');
      if (file && file.state !== 'DELETED') {
        await this.storage.removeIncomplete(attachmentKey(tenantId, file.appId, file.id));
        await tx.update(files).set({
          state: 'DELETED', purgedAt: sql`clock_timestamp()`,
          deletedAt: file.deletedAt ?? sql`clock_timestamp()`,
        }).where(and(eq(files.tenantId, tenantId), eq(files.id, file.id)));
      }
    }
    if (fileIds.length) {
      await tx.delete(publicFormFileBindings).where(and(
        eq(publicFormFileBindings.tenantId, tenantId),
        inArray(publicFormFileBindings.fileId, fileIds)));
    }
  }
}

/** Retention for the quarantine (U-J2-05): pending submissions expire
 * after 180 days (payload purged exactly like a discard, audited as
 * the system principal); discarded/expired metadata rows are deleted
 * after 90 days; staged files whose binding expired unconsumed are
 * purged with their binding. Runs from the maintenance worker. */
export async function processPublicFormRetention(tenantId: string) {
  const context = systemContext(tenantId);
  const storage = localAttachmentStorage();
  return withTenantTransaction(context, async (tx) => {
    let expired = 0;
    let deletedRows = 0;
    let purgedFiles = 0;
    const purgeFile = async (fileId: string) => {
      const [file] = await tx.select().from(files).where(and(
        eq(files.tenantId, tenantId), eq(files.id, fileId),
      )).for('update');
      if (file && file.state !== 'DELETED' && !file.purgedAt) {
        await storage.removeIncomplete(attachmentKey(tenantId, file.appId, file.id));
        await tx.update(files).set({
          state: 'DELETED', purgedAt: sql`clock_timestamp()`,
          deletedAt: file.deletedAt ?? sql`clock_timestamp()`,
        }).where(and(eq(files.tenantId, tenantId), eq(files.id, file.id)));
        purgedFiles++;
      }
    };
    const stalePending = await tx.select().from(publicFormSubmissions).where(and(
      eq(publicFormSubmissions.tenantId, tenantId),
      eq(publicFormSubmissions.status, 'pending'),
      sql`${publicFormSubmissions.submittedAt} <= now() - make_interval(days => 180)`,
    )).orderBy(publicFormSubmissions.submittedAt, publicFormSubmissions.id)
      .limit(100).for('update', { skipLocked: true });
    for (const submission of stalePending) {
      const bindings = await tx.select({ fileId: publicFormFileBindings.fileId })
        .from(publicFormFileBindings).where(and(
          eq(publicFormFileBindings.tenantId, tenantId),
          eq(publicFormFileBindings.submissionId, submission.id)));
      for (const binding of bindings) await purgeFile(binding.fileId);
      if (bindings.length) {
        await tx.delete(publicFormFileBindings).where(and(
          eq(publicFormFileBindings.tenantId, tenantId),
          eq(publicFormFileBindings.submissionId, submission.id)));
      }
      await tx.update(publicFormSubmissions).set({
        status: 'expired', data: {}, reviewedAt: sql`now()`, updatedAt: sql`now()`,
      }).where(and(eq(publicFormSubmissions.tenantId, tenantId),
        eq(publicFormSubmissions.id, submission.id)));
      await writeTenantAudit(tx, context, 'public_form.submission.expired',
        'public_form_submission', submission.id, {
          appId: submission.appId, formId: submission.formId,
          fieldCount: Object.keys(submission.data).length,
        });
      expired++;
    }
    const staleBindings = await tx.select().from(publicFormFileBindings).where(and(
      eq(publicFormFileBindings.tenantId, tenantId),
      isNull(publicFormFileBindings.submissionId),
      sql`${publicFormFileBindings.expiresAt} <= now()`,
    )).limit(200);
    for (const binding of staleBindings) {
      await purgeFile(binding.fileId);
      await tx.delete(publicFormFileBindings).where(and(
        eq(publicFormFileBindings.tenantId, tenantId),
        eq(publicFormFileBindings.fileId, binding.fileId)));
    }
    const removed = await tx.delete(publicFormSubmissions).where(and(
      eq(publicFormSubmissions.tenantId, tenantId),
      inArray(publicFormSubmissions.status, ['discarded', 'expired']),
      sql`${publicFormSubmissions.reviewedAt} <= now() - make_interval(days => 90)`,
    )).returning({ id: publicFormSubmissions.id });
    deletedRows = removed.length;
    return { expired, deletedRows, purgedFiles };
  });
}

@ApiTags('public forms')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant/public-forms')
export class PublicFormSettingsController {
  constructor(private readonly forms: PublicFormsService) {}

  @Get('settings')
  settings(@AuthenticatedTenant() context: TenantContext) {
    return this.forms.getSettings(context);
  }

  @Put('settings')
  updateSettings(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.forms.updateSettings(context, parseInput(settingsInput, body));
  }
}

@ApiTags('public forms')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('apps/:appId/public-forms')
export class PublicFormsAdminController {
  constructor(private readonly forms: PublicFormsService) {}

  @Get()
  list(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.forms.listForms(context, parseInput(identifier, appId));
  }

  @Post()
  create(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Body() body: unknown) {
    return this.forms.createForm(context, parseInput(identifier, appId), parseInput(formInput, body));
  }

  @Get(':id')
  get(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('id') id: string) {
    return this.forms.getForm(context, parseInput(identifier, appId), parseInput(identifier, id));
  }

  @Put(':id')
  update(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('id') id: string, @Body() body: unknown) {
    return this.forms.updateForm(context, parseInput(identifier, appId),
      parseInput(identifier, id), parseInput(formInput, body));
  }

  @Delete(':id')
  remove(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('id') id: string) {
    return this.forms.deleteForm(context, parseInput(identifier, appId), parseInput(identifier, id));
  }

  @Post(':id/regenerate-token')
  regenerate(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('id') id: string) {
    return this.forms.regenerateToken(context, parseInput(identifier, appId), parseInput(identifier, id));
  }
}

@ApiTags('public forms')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('apps/:appId/public-form-submissions')
export class PublicFormSubmissionsController {
  constructor(private readonly forms: PublicFormsService) {}

  @Get()
  list(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Query() query: unknown) {
    return this.forms.listSubmissions(context, parseInput(identifier, appId),
      parseInput(submissionListQuery, query ?? {}));
  }

  @Get(':id')
  get(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('id') id: string) {
    return this.forms.getSubmission(context, parseInput(identifier, appId), parseInput(identifier, id));
  }

  @Get(':id/files/:fileId')
  @Header('Cache-Control', 'private, no-store')
  download(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('id') id: string, @Param('fileId') fileId: string) {
    return this.forms.downloadSubmissionFile(context, parseInput(identifier, appId),
      parseInput(identifier, id), parseInput(identifier, fileId));
  }

  @Post(':id/approve')
  approve(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('id') id: string) {
    return this.forms.approveSubmission(context, parseInput(identifier, appId), parseInput(identifier, id));
  }

  @Post(':id/discard')
  discard(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('id') id: string, @Body() body: unknown) {
    return this.forms.discardSubmission(context, parseInput(identifier, appId),
      parseInput(identifier, id), parseInput(discardInput, body ?? {}));
  }
}

@ApiTags('public forms')
@Controller('public/forms')
export class PublicFormsPublicController {
  constructor(private readonly forms: PublicFormsService) {}

  @Get(':token')
  @Header('Cache-Control', 'no-store')
  definition(@Param('token') token: string,
    @Req() request: { headers: Record<string, string | string[] | undefined>; ip?: string }) {
    return this.forms.getDefinition(token, clientIp(request));
  }

  @Post(':token/files')
  @ApiConsumes('application/octet-stream')
  @Header('Cache-Control', 'no-store')
  upload(@Param('token') token: string, @Query() query: unknown, @Body() body: Buffer,
    @Req() request: { headers: Record<string, string | string[] | undefined>; ip?: string }) {
    const turnstile = request.headers['x-turnstile-token'];
    return this.forms.uploadPublicFile(token, parseInput(uploadQuery, query), body,
      typeof turnstile === 'string' ? turnstile : undefined, clientIp(request));
  }

  @Post(':token/submissions')
  @Header('Cache-Control', 'no-store')
  submit(@Param('token') token: string, @Body() body: unknown,
    @Req() request: { headers: Record<string, string | string[] | undefined>; ip?: string }) {
    const turnstile = request.headers['x-turnstile-token'];
    const userAgent = request.headers['user-agent'];
    return this.forms.submitPublic(token, parseInput(submissionBody, body),
      typeof turnstile === 'string' ? turnstile : undefined, clientIp(request),
      typeof userAgent === 'string' ? userAgent : undefined);
  }
}
