import {
  BadRequestException, Body, Controller, Get, Headers, Injectable, NotFoundException, Param, Post, Put, Query, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, apps, appVersions, eq, isNull, notifications, records, sql, tenantMembers, workflowActions, workflowDefinitions,
  withTenantTransaction, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { fieldContract, notificationPlaceholders, notificationTriggers, type NotificationRule } from '@suzubase/shared-types';
import { z } from 'zod';
import { AppSchemaService } from './app-schema';
import { AuthorizationService } from './authorization';
import { normalizeValue } from './field-values';
import { AuthenticatedTenant, GuestAccessible, SessionGuard } from './identity';
import { identifier, parseInput } from './validation';
import { conditions } from './view-input';
import { publishedWorkflowStates } from './workflow-graph';

const recipient = z.union([
  z.strictObject({ kind: z.enum(['user', 'organization', 'group', 'user-field']), id: identifier }),
  z.strictObject({ kind: z.enum(['creator', 'assignees', 'comment-author']) }),
]);
const template = (limit: number) => z.string().max(limit).refine((value) => !/[\x00\p{Surrogate}]/u.test(value));
const ruleInput = z.strictObject({
  id: identifier, enabled: z.boolean(), trigger: z.enum(notificationTriggers), actionId: identifier.optional(),
  stateCode: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).optional(),
  conditions, recipients: z.array(recipient).min(1).max(30), title: template(200).min(1), body: template(4000),
}).refine((rule) => (!rule.actionId || rule.trigger === 'workflow-action') &&
  (rule.trigger === 'workflow-state') === Boolean(rule.stateCode), { message: 'Select an action or state compatible with the trigger' })
  .refine((rule) => rule.trigger !== 'import' || rule.conditions.length === 0,
    { message: 'Import notifications do not take field conditions' });
const rulesInput = z.strictObject({ rules: z.array(ruleInput).max(50).refine((rules) => new Set(rules.map(({ id }) => id)).size === rules.length) });
const appFilter = z.strictObject({ appId: identifier.optional() });
const centerFilter = appFilter.extend({ after: identifier.optional(), read: z.enum(['read', 'unread', 'later']).optional() });
const laterInput = z.strictObject({ later: z.boolean() });
const noticeItem = z.object({
  id: identifier, appId: identifier.nullable(), createdAt: z.string(), readAt: z.string().nullable(),
  readLaterAt: z.string().nullable(),
  sourceType: z.enum(['RECORD', 'SYSTEM', 'SPACE', 'PEOPLE', 'MAIL']), ruleKey: z.string(),
  appName: z.string(), title: z.string(), body: z.string(),
  sources: z.array(z.object({ ruleKey: z.string(), kind: z.string() })),
});
const centerReply = z.object({ items: z.array(noticeItem), next: identifier.nullable() });
const preferencesInput = z.strictObject({
  emailEnabled: z.boolean(), emailScope: z.enum(['all', 'direct']), emailFormat: z.enum(['text', 'html']),
  // L7: optional on write for backward compatibility — clients that do
  // not know the field keep the stored value; reads always return it.
  desktopEnabled: z.boolean().optional(),
});
export const notificationHttp = { ruleInput, rulesInput, appFilter, centerFilter, centerReply, preferences: preferencesInput, laterInput };

function own(context: TenantContext) {
  return and(eq(notifications.tenantId, context.tenantId), eq(notifications.userId, context.userId));
}

async function actionOptions(tx: TenantTransaction, context: TenantContext, appId: string) {
  return tx.selectDistinctOn([workflowActions.id], { id: workflowActions.id, name: workflowActions.name }).from(workflowActions)
    .innerJoin(workflowDefinitions, and(eq(workflowDefinitions.tenantId, workflowActions.tenantId),
      eq(workflowDefinitions.appId, workflowActions.appId), eq(workflowDefinitions.id, workflowActions.workflowId)))
    .where(and(eq(workflowActions.tenantId, context.tenantId), eq(workflowActions.appId, appId), eq(workflowDefinitions.status, 'published')))
    .orderBy(workflowActions.id, sql`${workflowDefinitions.version} DESC`);
}

@Injectable()
export class NotificationService {
  constructor(private readonly schema: AppSchemaService, private readonly auth: AuthorizationService) {}

  settings(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.schema.managedApp(tx, context, appId);
      const published = await this.schema.getVersion(tx, context, appId, app.publishedSchemaVersion);
      const draft = app.draftSchemaVersion && await this.schema.getVersion(tx, context, appId, app.draftSchemaVersion);
      return {
        published: published.notificationRules, draft: draft ? draft.notificationRules : null,
        actions: await actionOptions(tx, context, appId),
        states: await publishedWorkflowStates(tx, { tenantId: context.tenantId, appId }),
        directory: await this.schema.directoryOptions(tx, context, new Set(['user', 'organization', 'group'])),
      };
    });
  }

  save(context: TenantContext, appId: string, rules: NotificationRule[]) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.schema.managedApp(tx, context, appId);
      const fields = await this.schema.getFields(tx, context, appId, app.draftSchemaVersion ?? app.publishedSchemaVersion);
      const byId = new Map(fields.map((field) => [field.fieldId, field]));
      const states = new Set((await publishedWorkflowStates(tx, { tenantId: context.tenantId, appId })).map(({ code }) => code));
      const actions = new Set((await actionOptions(tx, context, appId)).map(({ id }) => id));
      for (const rule of rules) {
        if (rule.stateCode && !states.has(rule.stateCode) || rule.actionId && !actions.has(rule.actionId)) {
          throw new BadRequestException('Choose a published workflow action or state');
        }
        for (const text of [rule.title, rule.body]) {
          if (text.replace(notificationPlaceholders, '').includes('{{')) throw new BadRequestException('Use {{field_id}} template placeholders');
          // Import events have no single record: their templates render
          // literally, so field placeholders are not validated for them.
          if (rule.trigger === 'import') continue;
          for (const [, fieldId] of text.matchAll(notificationPlaceholders)) {
            if (!byId.has(fieldId.toLowerCase())) throw new BadRequestException('Template references an unknown field');
          }
        }
        for (const condition of rule.conditions) {
          const field = byId.get(condition.fieldId);
          if (!field || !fieldContract[field.type].filter ||
            condition.operator === 'current-user' && field.type !== 'user' ||
            condition.operator === 'current-user-group' && field.type !== 'group') {
            throw new BadRequestException('Unsupported notification condition');
          }
          if ('value' in condition) {
            const normalized = normalizeValue(field.type, condition.value, field.options);
            if (normalized === undefined) throw new BadRequestException('Invalid condition value');
            condition.value = normalized;
          }
        }
        for (const recipient of rule.recipients) {
          if (rule.trigger === 'import' && (recipient.kind === 'user-field' || recipient.kind === 'assignees' ||
            recipient.kind === 'comment-author')) {
            throw new BadRequestException('Import notifications take user, organization, group or creator recipients');
          }
          if (recipient.kind === 'user-field' && byId.get(recipient.id)?.type !== 'user') throw new BadRequestException('Choose a user field');
          if (recipient.kind === 'user' || recipient.kind === 'organization' || recipient.kind === 'group') {
            await this.auth.validateDirectorySubject(tx, context, { kind: recipient.kind, id: recipient.id });
          }
        }
      }
      const version = await this.schema.beginDraft(tx, context, app);
      const draftRow = await this.schema.lockDraftRow(tx, context, appId, version);
      await tx.update(appVersions).set({ notificationRules: rules }).where(and(
        eq(appVersions.tenantId, context.tenantId), eq(appVersions.appId, appId), eq(appVersions.version, version),
      ));
      await this.schema.recordComponentEdit(tx, context, app, version, 'notificationRules',
        draftRow.notificationRules, rules);
      return { rules };
    });
  }

  unread(context: TenantContext, appId?: string) {
    return withTenantTransaction(context, async (tx) => {
      const [result] = await tx.select({ count: sql<string>`count(*)::text` }).from(notifications)
        .where(and(own(context), isNull(notifications.readAt), appId ? eq(notifications.appId, appId) : undefined));
      return result;
    });
  }

  list(context: TenantContext, filters: z.infer<typeof centerFilter>) {
    return withTenantTransaction(context, async (tx) => {
      const scope = and(own(context), filters.appId ? eq(notifications.appId, filters.appId) : undefined,
        filters.read === 'read' ? sql`${notifications.readAt} IS NOT NULL` : filters.read === 'unread' ? isNull(notifications.readAt)
          : filters.read === 'later' ? sql`${notifications.readLaterAt} IS NOT NULL` : undefined);
      const [anchor] = filters.after ? await tx.select({ id: notifications.id, createdAt: notifications.createdAt })
        .from(notifications).where(and(scope, eq(notifications.id, filters.after))) : [];
      if (filters.after && !anchor) throw new BadRequestException('Invalid notification cursor');
      const limit = 30;
      const rows = await tx.select({
        id: notifications.id, appId: notifications.appId, recordId: notifications.recordId, appName: apps.name,
        sourceType: notifications.sourceType, ruleKey: notifications.ruleKey, payload: notifications.payload, sources: notifications.sources,
        title: notifications.title, body: notifications.body, readAt: notifications.readAt, readLaterAt: notifications.readLaterAt, createdAt: notifications.createdAt,
      }).from(notifications).leftJoin(apps, and(eq(apps.tenantId, notifications.tenantId), eq(apps.id, notifications.appId)))
        .where(and(scope, anchor ? sql`(${notifications.createdAt}, ${notifications.id}) < (${anchor.createdAt}::timestamptz, ${anchor.id}::uuid)` : undefined))
        .orderBy(sql`${notifications.createdAt} DESC, ${notifications.id} DESC`).limit(limit + 1);
      const page = rows.slice(0, limit);
      const items = [];
      const cache = new Map<string, Awaited<ReturnType<NotificationService['recordAccess']>>>();
      const spaceCache = new Map<string, boolean>();
      const appCache = new Map<string, boolean>();
      for (const { recordId, payload, sources, ...rest } of page) {
        const item = { ...rest, sources: (sources ?? []).map(({ ruleKey, kind }) => ({ ruleKey, kind })) };
        if (item.sourceType === 'SYSTEM') {
          items.push({ ...item, appId: null, appName: 'System', recordId: null });
          continue;
        }
        if (item.sourceType === 'PEOPLE') {
          // Batch 4: people arrival has no app/record scope; the row is
          // the member's own notification, presented as-is.
          items.push({ ...item, appId: null, appName: 'People', recordId: null });
          continue;
        }
        if (item.sourceType === 'MAIL') {
          // J4: mail events carry no app/record scope; the payload names
          // the mail application and thread for the surface to open.
          items.push({ ...item, appId: null, appName: 'Mail', recordId: null });
          continue;
        }
        if (item.sourceType === 'SPACE') {
          const spaceId = (payload as { spaceId?: string } | null)?.spaceId;
          if (!spaceId) continue;
          if (!spaceCache.has(spaceId)) spaceCache.set(spaceId, await this.spaceEnterable(tx, context, spaceId));
          items.push(spaceCache.get(spaceId)
            ? { ...item, appId: null, appName: 'Space', recordId: null }
            : { ...item, appId: null, appName: '', title: 'Notification', body: '', recordId: null });
          continue;
        }
        if (!item.appId) continue;
        if (!recordId) {
          // App-level notification (R6 L1 import completion): visible
          // while the reader can still view the app; there is no record
          // to scope against (GPT R6 6A review P1-01).
          if (!appCache.has(item.appId)) appCache.set(item.appId, await this.appVisible(tx, context, item.appId));
          items.push(appCache.get(item.appId) ? item : { ...item, appName: '', title: 'Notification', body: '' });
          continue;
        }
        const templateFieldIds = (payload as { templateFieldIds?: string[] } | null)?.templateFieldIds;
        const key = item.appId + recordId + ':' + (templateFieldIds ?? []).join(',');
        if (!cache.has(key)) cache.set(key, await this.recordAccess(tx, context, item.appId, recordId, templateFieldIds));
        items.push(cache.get(key) ? item : { ...item, appName: '', title: 'Notification', body: '' });
      }
      return { items, next: rows.length > limit ? page[limit - 1].id : null };
    });
  }

  read(context: TenantContext, id?: string, appId?: string) {
    return withTenantTransaction(context, async (tx) => {
      await tx.update(notifications).set({ readAt: sql`COALESCE(${notifications.readAt}, clock_timestamp())` })
        .where(and(own(context), id ? eq(notifications.id, id) : undefined,
          appId ? eq(notifications.appId, appId) : undefined, isNull(notifications.readAt)));
      return { read: true as const };
    });
  }

  async readLater(context: TenantContext, id: string, later: boolean) {
    return withTenantTransaction(context, async (tx) => {
      const [row] = await tx.update(notifications)
        .set({ readLaterAt: later ? sql`clock_timestamp()` : null })
        .where(and(own(context), eq(notifications.id, id)))
        .returning({ readLaterAt: notifications.readLaterAt });
      if (!row) throw new NotFoundException('无权限');
      return { readLater: row.readLaterAt !== null };
    });
  }

  open(context: TenantContext, id: string) {
    return withTenantTransaction(context, async (tx) => {
      const [link] = await tx.select({
        appId: notifications.appId, recordId: notifications.recordId, sourceType: notifications.sourceType,
        payload: notifications.payload,
      }).from(notifications)
        .where(and(own(context), eq(notifications.id, id)));
      if (!link) throw new NotFoundException('无权限');
      if (link.sourceType === 'RECORD') {
        if (!link.appId) throw new NotFoundException('无权限');
        if (!link.recordId) {
          // App-level landing (import completion): the app itself is the
          // target; current app view permission is the gate (P1-01).
          if (!await this.appVisible(tx, context, link.appId)) throw new NotFoundException('无权限');
        } else {
          const templateFieldIds = (link.payload as { templateFieldIds?: string[] } | null)?.templateFieldIds;
          if (!await this.recordAccess(tx, context, link.appId, link.recordId, templateFieldIds)) throw new NotFoundException('无权限');
        }
      }
      if (link.sourceType === 'SPACE') {
        const spaceId = (link.payload as { spaceId?: string } | null)?.spaceId;
        if (!spaceId || !await this.spaceEnterable(tx, context, spaceId)) throw new NotFoundException('无权限');
      }
      await tx.update(notifications).set({ readAt: sql`COALESCE(${notifications.readAt}, clock_timestamp())` })
        .where(and(own(context), eq(notifications.id, id)));
      return link;
    });
  }

  /** App-level visibility for record-less notifications (import
   * completion): the reader must currently hold app view access. */
  private async appVisible(tx: TenantTransaction, context: TenantContext, appId: string) {
    const grant = await this.schema.access(tx, context, appId, 'view').catch((error: unknown) => {
      if (error instanceof NotFoundException) return undefined;
      throw error;
    });
    return Boolean(grant);
  }

  /** Current space-boundary check for SPACE notifications (GPT R3 P0-02:
   * read-time authorization follows membership as it stands NOW). */
  private async spaceEnterable(tx: TenantTransaction, context: TenantContext, spaceId: string) {
    const access = await this.auth.spaceAccess(tx, context, spaceId).catch((error: unknown) => {
      if (error instanceof NotFoundException) return undefined;
      throw error;
    });
    return Boolean(access?.canEnter);
  }

  private async recordAccess(tx: TenantTransaction, context: TenantContext, appId: string, recordId: string,
    templateFieldIds?: string[]) {
    const grant = await this.schema.access(tx, context, appId, 'view').catch((error: unknown) => {
      if (error instanceof NotFoundException) return undefined;
      throw error;
    });
    if (!grant) return false;
    const [target] = await tx.select({ id: records.id }).from(records).where(and(
      eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, recordId), isNull(records.deletedAt),
      this.auth.recordScope(grant.access, 'view')));
    if (!target) return false;
    // GPT R3 P0-02-R1: a stored notification body embeds the values of its
    // template fields as they were at send time. Unmasking requires those
    // exact fields to STILL be visible to the reader; a revoked or deleted
    // field fails closed.
    if (templateFieldIds?.length) {
      for (const fieldId of templateFieldIds) {
        if (!grant.access.types.has(fieldId) || !this.auth.fieldDecision(grant.access, fieldId, 'view').allowed) return false;
      }
    }
    return true;
  }
}

@ApiTags('notifications')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller()
export class NotificationController {
  constructor(private readonly notifications: NotificationService) {}

  @Get('apps/:appId/notification-rules')
  settings(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.notifications.settings(context, parseInput(identifier, appId));
  }
  @Put('apps/:appId/notification-rules')
  save(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.notifications.save(context, parseInput(identifier, appId), parseInput(rulesInput, body).rules);
  }
  @Get('notifications')
  @GuestAccessible()
  list(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.notifications.list(context, parseInput(centerFilter, query));
  }
  @Get('notifications/unread')
  @GuestAccessible()
  unread(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.notifications.unread(context, parseInput(appFilter, query).appId);
  }
  @Post('notifications/read-all')
  @GuestAccessible()
  readAll(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.notifications.read(context, undefined, parseInput(appFilter, query).appId);
  }
  @Post('notifications/:id/read')
  @GuestAccessible()
  read(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.notifications.read(context, parseInput(identifier, id));
  }
  @Post('notifications/:id/open')
  @GuestAccessible()
  open(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.notifications.open(context, parseInput(identifier, id));
  }

  @Post('notifications/:id/read-later')
  @GuestAccessible()
  readLater(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.notifications.readLater(context, parseInput(identifier, id), parseInput(laterInput, body).later);
  }
}

export const notificationPreferencesHttp = { preferencesInput };

@ApiTags('notifications')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller()
export class NotificationPreferencesController {
  @Get('notification-preferences')
  @GuestAccessible()
  preferences(@AuthenticatedTenant() context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      const [member] = await tx.select({
        emailEnabled: tenantMembers.notificationEmailEnabled, emailScope: tenantMembers.notificationEmailScope,
        emailFormat: tenantMembers.notificationEmailFormat, desktopEnabled: tenantMembers.notificationDesktopEnabled,
      }).from(tenantMembers).where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId)));
      if (!member) throw new NotFoundException('无权限');
      return member;
    });
  }

  @Put('notification-preferences')
  @GuestAccessible()
  savePreferences(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(preferencesInput, body);
    return withTenantTransaction(context, async (tx) => {
      const [current] = await tx.select({ desktopEnabled: tenantMembers.notificationDesktopEnabled })
        .from(tenantMembers).where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId)));
      if (!current) throw new NotFoundException('无权限');
      const [member] = await tx.update(tenantMembers).set({
        notificationEmailEnabled: input.emailEnabled, notificationEmailScope: input.emailScope,
        notificationEmailFormat: input.emailFormat,
        notificationDesktopEnabled: input.desktopEnabled ?? current.desktopEnabled,
      }).where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId)))
        .returning({
          emailEnabled: tenantMembers.notificationEmailEnabled, emailScope: tenantMembers.notificationEmailScope,
          emailFormat: tenantMembers.notificationEmailFormat, desktopEnabled: tenantMembers.notificationDesktopEnabled,
        });
      if (!member) throw new NotFoundException('无权限');
      return member;
    });
  }
}

const systemNotificationInput = z.strictObject({
  tenantId: identifier,
  sourceEventId: identifier,
  dedupKey: z.string().min(1).max(200),
  eventType: z.literal('BACKUP_FAILED'),
  occurredAt: z.string().datetime(),
  targetRole: z.literal('TENANT_ADMIN'),
  payload: z.strictObject({
    operation: z.enum(['create', 'verify', 'restore', 'list']),
    status: z.literal('failed'),
  }),
});

export const systemNotificationHttp = { systemNotificationInput };

@ApiTags('system notifications')
@Controller()
export class SystemNotificationController {
  @Post('notifications/system/deliver')
  async deliver(@Headers('x-suzubase-system-secret') secret: string | undefined, @Body() body: unknown) {
    const configured = process.env.SUZUBASE_SYSTEM_NOTIFICATION_SECRET;
    if (!configured || !secret || secret !== configured) throw new UnauthorizedException('Invalid system notification credential');
    const event = parseInput(systemNotificationInput, body);
    return withTenantTransaction({ tenantId: event.tenantId, userId: '00000000-0000-0000-0000-000000000000' }, async (tx) => {
      const admins = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers)
        .where(and(eq(tenantMembers.tenantId, event.tenantId), eq(tenantMembers.isAdmin, true)));
      let inserted = 0;
      for (const admin of admins) {
        const result = await tx.insert(notifications).values({
          tenantId: event.tenantId,
          sourceType: 'SYSTEM',
          appId: null,
          recordId: null,
          eventId: null,
          userId: admin.userId,
          ruleKey: 'system:' + event.eventType,
          title: 'Deployment backup failed',
          body: 'A backup operation failed. Check deployment logs and local alerts for diagnostics.',
          sourceEventId: event.sourceEventId,
          dedupKey: event.dedupKey,
          eventType: event.eventType,
          targetRole: event.targetRole,
          payload: event.payload,
          occurredAt: event.occurredAt,
          emailState: 'skipped',
        }).onConflictDoNothing();
        inserted += result.rowCount ?? 0;
      }
      return { delivered: admins.length, inserted };
    });
  }
}
