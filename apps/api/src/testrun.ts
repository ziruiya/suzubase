import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Injectable, NotFoundException, Param, Post, Put, Query, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, automationRuleVersions, automationRules, automationWebhookEndpoints, eq, groupMembers, inArray, isNull,
  records, sql, tenantMembers, testrunActions, testrunRecords, testrunSessions, users,
  type TenantContext, type TenantTransaction,
  withTenantTransaction,
} from '@suzubase/db';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppSchemaService } from './app-schema';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { identifier, parseInput } from './validation';

// TRACK-T: preset-role test run (試してみる) for the designer.
//
// Isolation invariant: this module is the ONLY code path behind the
// /testrun routes and it writes exclusively to the testrun_* tables. It
// never inserts into records / notifications / outbox / automation runs /
// webhook deliveries, never enqueues a webhook and never mints a session
// for another identity: the "roles" here are simulated labels stored on
// the test-run session itself, always operated by the designer user who
// opened it. The single formal-data surface is lookup-refs, which returns
// only {id, label} of records belonging to an app that a draft lookup
// field explicitly references (read-only master-data reference).

const roleInput = z.strictObject({ role: z.enum(['submitter', 'approver']).optional() });
const roleRequiredInput = z.strictObject({ role: z.enum(['submitter', 'approver']) });
const recordInput = z.strictObject({ data: z.record(z.string(), z.unknown()) });
const transitionInput = z.strictObject({ to: z.enum(['submitted', 'approved', 'completed']) });

type TestrunRole = 'submitter' | 'approver';
type TestrunStatus = 'draft' | 'submitted' | 'approved' | 'completed';

const TRANSITIONS: Record<TestrunStatus, { to: TestrunStatus; role: TestrunRole } | undefined> = {
  draft: { to: 'submitted', role: 'submitter' },
  submitted: { to: 'approved', role: 'approver' },
  approved: { to: 'completed', role: 'approver' },
  completed: undefined,
};

function renderTemplate(template: string, data: Record<string, unknown>): string {
  return template.replace(/\{\{([^}]+)\}\}/g, (_match, fieldId: string) => {
    const value = data[fieldId.trim()];
    return value === undefined || value === null ? '' : String(value);
  });
}

@Injectable()
export class TestrunService {
  constructor(private readonly schema: AppSchemaService) {}

  private async activeSession(tx: TenantTransaction, context: TenantContext, appId: string) {
    const [session] = await tx.select().from(testrunSessions).where(and(
      eq(testrunSessions.tenantId, context.tenantId), eq(testrunSessions.appId, appId),
      eq(testrunSessions.createdBy, context.userId), eq(testrunSessions.status, 'active'),
    ));
    return session;
  }

  private async payload(tx: TenantTransaction, context: TenantContext, session: typeof testrunSessions.$inferSelect) {
    const sessionRecords = await tx.select().from(testrunRecords).where(and(
      eq(testrunRecords.tenantId, context.tenantId), eq(testrunRecords.sessionId, session.id),
    )).orderBy(testrunRecords.createdAt);
    const actions = await tx.select().from(testrunActions).where(and(
      eq(testrunActions.tenantId, context.tenantId), eq(testrunActions.sessionId, session.id),
    )).orderBy(testrunActions.createdAt);
    return {
      session: { id: session.id, appId: session.appId, role: session.role, status: session.status },
      // Every action entry is a shadow result: executed is always false and
      // the UI labels each one 実際には送っていません／書いていません.
      records: sessionRecords.map((row) => ({
        id: row.id, appId: row.appId, data: row.data, status: row.status, createdByRole: row.createdByRole,
      })),
      actions: actions.map((row) => ({
        id: row.id, recordId: row.recordId, kind: row.kind, summary: row.summary, executed: row.executed,
      })),
    };
  }

  openSession(context: TenantContext, appId: string, role: TestrunRole | undefined) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      let session = await this.activeSession(tx, context, appId);
      if (!session) {
        [session] = await tx.insert(testrunSessions).values({
          id: randomUUID(), tenantId: context.tenantId, appId, createdBy: context.userId,
          role: role ?? 'submitter', status: 'active',
        }).returning();
      } else if (role && session.role !== role) {
        [session] = await tx.update(testrunSessions).set({ role, updatedAt: sql`clock_timestamp()` }).where(and(
          eq(testrunSessions.tenantId, context.tenantId), eq(testrunSessions.id, session.id),
        )).returning();
      }
      return this.payload(tx, context, session);
    });
  }

  getSession(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const session = await this.activeSession(tx, context, appId);
      if (!session) throw new NotFoundException('No active test-run session');
      return this.payload(tx, context, session);
    });
  }

  setRole(context: TenantContext, appId: string, role: TestrunRole) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const session = await this.activeSession(tx, context, appId);
      if (!session) throw new NotFoundException('No active test-run session');
      const [updated] = await tx.update(testrunSessions).set({ role, updatedAt: sql`clock_timestamp()` }).where(and(
        eq(testrunSessions.tenantId, context.tenantId), eq(testrunSessions.id, session.id),
      )).returning();
      return this.payload(tx, context, updated);
    });
  }

  closeSession(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const session = await this.activeSession(tx, context, appId);
      if (!session) return { closed: false };
      // Deleting the session cascades to its shadow records and actions:
      // test-run data never survives publish/discard and never promotes.
      await tx.delete(testrunSessions).where(and(
        eq(testrunSessions.tenantId, context.tenantId), eq(testrunSessions.id, session.id),
      ));
      return { closed: true };
    });
  }

  private async shadowAutomationActions(tx: TenantTransaction, context: TenantContext, appId: string,
    sessionId: string, recordId: string, data: Record<string, unknown>) {
    const versions = await tx.select({
      ruleId: automationRuleVersions.ruleId, version: automationRuleVersions.version,
      status: automationRuleVersions.status, trigger: automationRuleVersions.trigger,
      actions: automationRuleVersions.actions,
    }).from(automationRuleVersions).innerJoin(automationRules, and(
      eq(automationRules.tenantId, automationRuleVersions.tenantId),
      eq(automationRules.appId, automationRuleVersions.appId),
      eq(automationRules.id, automationRuleVersions.ruleId),
    )).where(and(
      eq(automationRuleVersions.tenantId, context.tenantId), eq(automationRuleVersions.appId, appId),
      eq(automationRules.enabled, true), isNull(automationRules.archivedAt),
    )).orderBy(automationRuleVersions.version);
    // Latest version per rule wins; a draft version shadows the published
    // one so the designer tests what they are about to publish.
    const latest = new Map<string, typeof versions[number]>();
    for (const row of versions) latest.set(row.ruleId, row);
    const created: typeof testrunActions.$inferSelect[] = [];
    const push = async (kind: string, summary: Record<string, unknown>) => {
      const [row] = await tx.insert(testrunActions).values({
        id: randomUUID(), tenantId: context.tenantId, sessionId, recordId,
        kind: kind as typeof testrunActions.$inferSelect.kind, summary, executed: false,
      }).returning();
      created.push(row);
    };
    for (const rule of latest.values()) {
      if (rule.trigger.eventType !== 'record.created') continue;
      for (const action of rule.actions) {
        if (action.type === 'CREATE_RECORD' && action.targetAppId) {
          const mapped: Record<string, unknown> = {};
          for (const mapping of action.mappings ?? []) {
            mapped[mapping.targetFieldId] = mapping.mode === 'source' && mapping.sourceFieldId
              ? data[mapping.sourceFieldId] ?? null : mapping.value ?? null;
          }
          const [shadow] = await tx.insert(testrunRecords).values({
            id: randomUUID(), tenantId: context.tenantId, sessionId, appId: action.targetAppId,
            data: mapped, status: 'draft', createdByRole: 'automation',
          }).returning();
          await push('create_record', {
            targetAppId: action.targetAppId, data: mapped, shadowRecordId: shadow.id,
            note: '試し用スペースの中だけで作成しました。正式なアプリには書いていません。',
          });
        } else if (action.type === 'NOTIFY') {
          const notify = action.notify ?? {};
          const wanted = new Set<string>(notify.recipientUserIds ?? []);
          if (notify.recipientGroupIds?.length) {
            const members = await tx.select({ userId: groupMembers.userId }).from(groupMembers).where(and(
              eq(groupMembers.tenantId, context.tenantId), inArray(groupMembers.groupId, notify.recipientGroupIds)));
            for (const { userId } of members) wanted.add(userId);
          }
          if (notify.recipientFieldId) {
            const raw = data[notify.recipientFieldId];
            if (typeof raw === 'string' && raw) {
              try {
                const parsed: unknown = JSON.parse(raw);
                if (Array.isArray(parsed)) parsed.forEach((id) => wanted.add(String(id)));
                else wanted.add(raw);
              } catch { wanted.add(raw); }
            }
          }
          if (notify.recipientAssignee) {
            // Simulated assignee: in the test run the approver role is the
            // assignee; no real user is resolved or contacted.
            wanted.add('role:approver');
          }
          const named = wanted.size ? await tx.select({ id: users.id, displayName: users.displayName, email: users.email })
            .from(users).where(and(eq(users.tenantId, context.tenantId),
              inArray(users.id, [...wanted].filter((id) => !id.startsWith('role:'))))) : [];
          const byId = new Map(named.map((user) => [user.id, user.displayName || user.email]));
          await push('notify', {
            recipients: [...wanted].map((id) => ({ userId: id, name: byId.get(id) ?? (id === 'role:approver' ? 'テスト承認者（試し用）' : id) })),
            title: renderTemplate(notify.title ?? '', data),
            body: renderTemplate(notify.body ?? '', data),
            note: '通知は送っていません。宛先と内容のプレビューだけを表示しています。',
          });
        } else if (action.type === 'WEBHOOK') {
          const [endpoint] = action.webhook?.endpointId ? await tx.select().from(automationWebhookEndpoints)
            .where(and(eq(automationWebhookEndpoints.tenantId, context.tenantId),
              eq(automationWebhookEndpoints.id, action.webhook.endpointId))) : [];
          await push('webhook', {
            endpointId: action.webhook?.endpointId ?? null,
            endpointUrl: endpoint?.url ?? null,
            payloadSummary: { recordId, fields: Object.fromEntries(Object.entries(data).map(([key, value]) => [key, value])) },
            note: 'Webhookは呼んでいません。送信先とペイロードの要約だけを表示しています。',
          });
        } else if (action.type === 'UPDATE_FIELDS') {
          const updates = (action.updates ?? []).map((update) => ({
            fieldId: update.fieldId, mode: update.mode,
            value: update.mode === 'copy' && update.sourceFieldId ? data[update.sourceFieldId] ?? null : update.value ?? null,
          }));
          await push('update_fields', { updates, note: '試し用の記録の中だけで更新しました。' });
        } else if (action.type === 'ADVANCE_WORKFLOW') {
          await push('advance_workflow', {
            workflowActionId: action.workflowActionId ?? null,
            note: '試し用スペースの中だけで進めました。正式な記録の状態は変えていません。',
          });
        } else {
          await push('other', { actionType: action.type, note: '試し用では実行していません。' });
        }
      }
    }
    return created;
  }

  createRecord(context: TenantContext, appId: string, data: Record<string, unknown>) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.schema.managedApp(tx, context, appId);
      const session = await this.activeSession(tx, context, appId);
      if (!session) throw new NotFoundException('No active test-run session');
      const version = app.draftSchemaVersion ?? app.publishedSchemaVersion;
      const fields = await this.schema.getFields(tx, context, appId, version);
      const known = new Set(fields.map((field) => field.fieldId));
      for (const key of Object.keys(data)) {
        if (!known.has(key)) throw new BadRequestException(`Unknown field: ${key}`);
      }
      const [record] = await tx.insert(testrunRecords).values({
        id: randomUUID(), tenantId: context.tenantId, sessionId: session.id, appId,
        data, status: 'draft', createdByRole: session.role,
      }).returning();
      const applied: Record<string, unknown> = { ...data };
      const actions = await this.shadowAutomationActions(tx, context, appId, session.id, record.id, data);
      for (const entry of actions) {
        if (entry.kind !== 'update_fields') continue;
        const updates = (entry.summary as { updates?: { fieldId: string; value: unknown }[] }).updates ?? [];
        for (const update of updates) applied[update.fieldId] = update.value;
      }
      let current = record;
      if (Object.keys(applied).length !== Object.keys(data).length ||
        Object.entries(applied).some(([key, value]) => value !== data[key])) {
        [current] = await tx.update(testrunRecords).set({ data: applied, updatedAt: sql`clock_timestamp()` }).where(and(
          eq(testrunRecords.tenantId, context.tenantId), eq(testrunRecords.id, record.id),
        )).returning();
      }
      return {
        record: { id: current.id, appId: current.appId, data: current.data, status: current.status, createdByRole: current.createdByRole },
        actions: actions.map((row) => ({ id: row.id, recordId: row.recordId, kind: row.kind, summary: row.summary, executed: row.executed })),
      };
    });
  }

  transition(context: TenantContext, appId: string, recordId: string, to: TestrunStatus) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const session = await this.activeSession(tx, context, appId);
      if (!session) throw new NotFoundException('No active test-run session');
      const [record] = await tx.select().from(testrunRecords).where(and(
        eq(testrunRecords.tenantId, context.tenantId), eq(testrunRecords.sessionId, session.id),
        eq(testrunRecords.id, recordId),
      ));
      if (!record) throw new NotFoundException('Test-run record not found');
      const step = TRANSITIONS[record.status as TestrunStatus];
      if (!step || step.to !== to) {
        throw new BadRequestException(`Cannot move a ${record.status} test-run record to ${to}`);
      }
      if (session.role !== step.role) {
        throw new ForbiddenException(step.role === 'approver'
          ? 'この操作はテスト承認者として試しているときだけできます'
          : 'この操作は入力者の役割のときだけできます');
      }
      const [updated] = await tx.update(testrunRecords).set({ status: to, updatedAt: sql`clock_timestamp()` }).where(and(
        eq(testrunRecords.tenantId, context.tenantId), eq(testrunRecords.id, recordId),
      )).returning();
      await tx.insert(testrunActions).values({
        id: randomUUID(), tenantId: context.tenantId, sessionId: session.id, recordId,
        kind: 'workflow',
        summary: {
          from: record.status, to, actorRole: session.role,
          assignee: to === 'submitted' ? 'テスト承認者（試し用）' : session.role === 'approver' ? 'テスト承認者（試し用）' : '普通填报者（試し用）',
          note: '担当は試し用の模擬身份です。真人には通知を送っていません。',
        },
        executed: false,
      });
      return { record: { id: updated.id, appId: updated.appId, data: updated.data, status: updated.status, createdByRole: updated.createdByRole } };
    });
  }

  lookupRefs(context: TenantContext, appId: string, fieldId: string) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.schema.managedApp(tx, context, appId);
      const version = app.draftSchemaVersion ?? app.publishedSchemaVersion;
      const fields = await this.schema.getFields(tx, context, appId, version);
      const field = fields.find((entry) => entry.fieldId === fieldId);
      if (!field?.lookup) throw new BadRequestException('Field is not a lookup field');
      const targetAppId = field.lookup.appId;
      const targetApp = await this.schema.managedApp(tx, context, targetAppId);
      const targetFields = await this.schema.getFields(tx, context, targetAppId, targetApp.publishedSchemaVersion);
      const displayField = targetFields.find((entry) => entry.fieldId === field.lookup?.keyFieldId)
        ?? targetFields.find((entry) => entry.type !== 'layout' && entry.type !== 'lookup') ?? targetFields[0];
      // Read-only master-data reference: id + display label only. No other
      // formal field values leave through the test-run surface.
      const rows = await tx.select({ id: records.id, data: records.data }).from(records).where(and(
        eq(records.tenantId, context.tenantId), eq(records.appId, targetAppId), isNull(records.deletedAt),
      )).limit(100);
      return {
        fieldId, targetAppId, readOnly: true,
        items: rows.map((row) => ({
          id: row.id,
          label: displayField ? String((row.data as Record<string, unknown>)[displayField.fieldId] ?? row.id) : row.id,
        })),
      };
    });
  }
}

@ApiTags('testrun')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('apps/:appId/testrun')
export class TestrunController {
  constructor(private readonly testrun: TestrunService) {}

  @Post('session')
  open(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.testrun.openSession(context, parseInput(identifier, appId), parseInput(roleInput, body ?? {}).role);
  }

  @Get('session')
  get(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.testrun.getSession(context, parseInput(identifier, appId));
  }

  @Put('session/role')
  setRole(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.testrun.setRole(context, parseInput(identifier, appId), parseInput(roleRequiredInput, body).role);
  }

  @Delete('session')
  close(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.testrun.closeSession(context, parseInput(identifier, appId));
  }

  @Post('records')
  createRecord(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.testrun.createRecord(context, parseInput(identifier, appId), parseInput(recordInput, body).data);
  }

  @Post('records/:recordId/transition')
  transition(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') recordId: string, @Body() body: unknown) {
    return this.testrun.transition(context, parseInput(identifier, appId),
      parseInput(identifier, recordId), parseInput(transitionInput, body).to);
  }

  @Get('lookup-refs')
  lookupRefs(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Query('fieldId') fieldId: string) {
    return this.testrun.lookupRefs(context, parseInput(identifier, appId), parseInput(identifier, fieldId));
  }
}
