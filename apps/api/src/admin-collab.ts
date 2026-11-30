import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Injectable, NotFoundException,
  Param, Patch, Post, Put, Query, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, appGroups, apps, appWebhookConfigs, bulkDeleteTasks, eq, inArray, isNull, records, sql,
  tenantMembers, withTenantTransaction, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppSchemaService } from './app-schema';
import { AuthorizationService } from './authorization';
import { AutomationService } from './automation';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { RecordService } from './records';
import { writeTenantAudit } from './tenant-audit';
import { identifier, parseInput } from './validation';
import { currentWorkflow, readWorkflowGraph } from './workflow-graph';

// ---------------------------------------------------------------------------
// M6: app groups. Tenant-level organization ONLY: a group never feeds any
// authorization decision (frozen M6 rule, covered by a negative test).
// ---------------------------------------------------------------------------
const groupInput = z.strictObject({ name: z.string().trim().min(1).max(120) });
const assignInput = z.strictObject({ groupId: identifier.nullable() });

@Injectable()
export class AppGroupService {
  private async adminTx<T>(context: TenantContext, operation: (tx: TenantTransaction) => Promise<T>) {
    return withTenantTransaction(context, async (tx) => {
      const [member] = await tx.select().from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
      ));
      if (!member?.isAdmin || member.disabledAt) throw new ForbiddenException('无权限');
      return operation(tx);
    });
  }

  list(context: TenantContext) {
    return this.adminTx(context, async (tx) => {
      const groups = await tx.select().from(appGroups).where(eq(appGroups.tenantId, context.tenantId))
        .orderBy(appGroups.name);
      const grouped = await tx.select({ id: apps.id, name: apps.name, groupId: apps.groupId }).from(apps)
        .where(and(eq(apps.tenantId, context.tenantId), isNull(apps.deletedAt))).orderBy(apps.name);
      return { groups, apps: grouped };
    });
  }

  create(context: TenantContext, name: string) {
    return this.adminTx(context, async (tx) => {
      const [group] = await tx.insert(appGroups).values({ tenantId: context.tenantId, name, createdBy: context.userId }).returning();
      await writeTenantAudit(tx, context, 'app_group.create', 'app_group', group!.id, { name });
      return group;
    });
  }

  rename(context: TenantContext, id: string, name: string) {
    return this.adminTx(context, async (tx) => {
      const [group] = await tx.update(appGroups).set({ name }).where(and(
        eq(appGroups.tenantId, context.tenantId), eq(appGroups.id, id))).returning();
      if (!group) throw new NotFoundException('App group not found');
      await writeTenantAudit(tx, context, 'app_group.rename', 'app_group', id, { name });
      return group;
    });
  }

  remove(context: TenantContext, id: string) {
    return this.adminTx(context, async (tx) => {
      const [group] = await tx.select().from(appGroups).where(and(
        eq(appGroups.tenantId, context.tenantId), eq(appGroups.id, id))).for('update');
      if (!group) throw new NotFoundException('App group not found');
      // Deleting a group un-groups its apps; it never deletes apps.
      await tx.update(apps).set({ groupId: null }).where(and(
        eq(apps.tenantId, context.tenantId), eq(apps.groupId, id)));
      await tx.delete(appGroups).where(and(eq(appGroups.tenantId, context.tenantId), eq(appGroups.id, id)));
      await writeTenantAudit(tx, context, 'app_group.delete', 'app_group', id, {});
      return { deleted: true };
    });
  }

  assign(context: TenantContext, appId: string, groupId: string | null) {
    return this.adminTx(context, async (tx) => {
      if (groupId) {
        const [group] = await tx.select({ id: appGroups.id }).from(appGroups).where(and(
          eq(appGroups.tenantId, context.tenantId), eq(appGroups.id, groupId)));
        if (!group) throw new BadRequestException('Unknown app group');
      }
      const [app] = await tx.update(apps).set({ groupId }).where(and(
        eq(apps.tenantId, context.tenantId), eq(apps.id, appId), isNull(apps.deletedAt))).returning();
      if (!app) throw new NotFoundException('无权限');
      await writeTenantAudit(tx, context, 'app_group.assign', 'app', appId, { groupId });
      return { appId, groupId };
    });
  }
}

@ApiTags('app groups')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant/app-groups')
export class AppGroupController {
  constructor(private readonly groups: AppGroupService) {}

  @Get()
  list(@AuthenticatedTenant() context: TenantContext) {
    return this.groups.list(context);
  }

  @Post()
  create(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.groups.create(context, parseInput(groupInput, body).name);
  }

  @Patch(':id')
  rename(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.groups.rename(context, parseInput(identifier, id), parseInput(groupInput, body).name);
  }

  @Delete(':id')
  remove(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.groups.remove(context, parseInput(identifier, id));
  }

  @Put('apps/:appId')
  assign(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.groups.assign(context, parseInput(identifier, appId), parseInput(assignInput, body).groupId);
  }
}

// ---------------------------------------------------------------------------
// F4: bulk delete behind a per-app opt-in switch. The record set is frozen
// at task creation; execution re-checks every record through the ordinary
// soft-delete path and reports per-record outcomes honestly.
// ---------------------------------------------------------------------------
const bulkCreateInput = z.strictObject({
  recordIds: z.array(identifier).min(1).max(5000).refine((ids) => new Set(ids).size === ids.length, 'Duplicate record ids'),
  conditionSummary: z.string().trim().min(1).max(500),
});
const bulkSettingsInput = z.strictObject({ enabled: z.boolean() });
export const bulkDeleteHttp = { bulkCreateInput, bulkSettingsInput };

@Injectable()
export class BulkDeleteService {
  constructor(private readonly schema: AppSchemaService, private readonly recordsService: RecordService) {}

  private async managed(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.schema.managedApp(tx, context, appId);
      if (!app.bulkDeleteEnabled) throw new NotFoundException('无权限');
      return app;
    });
  }

  settings(context: TenantContext, appId: string, enabled: boolean) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      await tx.update(apps).set({ bulkDeleteEnabled: enabled }).where(and(
        eq(apps.tenantId, context.tenantId), eq(apps.id, appId)));
      await writeTenantAudit(tx, context, enabled ? 'app.bulk_delete.enable' : 'app.bulk_delete.disable', 'app', appId, {});
      return { appId, bulkDeleteEnabled: enabled };
    });
  }

  async create(context: TenantContext, appId: string, input: z.infer<typeof bulkCreateInput>) {
    await this.managed(context, appId);
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const [task] = await tx.insert(bulkDeleteTasks).values({
        tenantId: context.tenantId, appId, recordIds: input.recordIds, total: input.recordIds.length,
        conditionSummary: input.conditionSummary, createdBy: context.userId,
      }).returning();
      await writeTenantAudit(tx, context, 'app.bulk_delete.create', 'app', appId,
        { taskId: task!.id, total: input.recordIds.length });
      return task;
    });
  }

  list(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      return tx.select().from(bulkDeleteTasks).where(and(
        eq(bulkDeleteTasks.tenantId, context.tenantId), eq(bulkDeleteTasks.appId, appId),
      )).orderBy(sql`${bulkDeleteTasks.createdAt} DESC`).limit(50);
    });
  }

  // Execution is synchronous and chunked (100 per slice). Each record goes
  // through RecordService.changeLifecycle so permissions, side effects,
  // record events and search-index updates are exactly the single-delete
  // semantics. Re-executing a finished task is a no-op (idempotent).
  //
  // P1-01/P1-02 rework: execution is owned through a database lease. One
  // atomic UPDATE claims the task (pending/partial/failed -> running, or an
  // expired running lease is taken over); every progress/final write is
  // fenced by the lease token, so a second request can never interleave or
  // overwrite receipts. Progress is ground truth: done = frozen records
  // currently soft-deleted (recomputed, never double counted, never lost).
  // Retry targets the recorded failure set only; an empty failure set is a
  // no-op, never a full-list rerun. Allowed transitions:
  // pending -> running -> completed | partial | failed;
  // partial | failed -> running (resume or retry); completed is terminal.
  async execute(context: TenantContext, appId: string, taskId: string, retryFailedOnly = false) {
    await this.managed(context, appId);
    const leaseToken = randomUUID();
    const claimed = await withTenantTransaction(context, async (tx) => {
      const [current] = await tx.select().from(bulkDeleteTasks).where(and(
        eq(bulkDeleteTasks.tenantId, context.tenantId), eq(bulkDeleteTasks.appId, appId), eq(bulkDeleteTasks.id, taskId),
      ));
      if (!current) throw new NotFoundException('Bulk delete task not found');
      if (current.status === 'completed') return { kind: 'done' as const, task: current };
      if (retryFailedOnly && current.failed.length === 0) return { kind: 'done' as const, task: current };
      const [row] = await tx.update(bulkDeleteTasks).set({
        status: 'running', leaseToken, leaseExpiresAt: sql`clock_timestamp() + interval '10 minutes'`,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(bulkDeleteTasks.tenantId, context.tenantId), eq(bulkDeleteTasks.appId, appId), eq(bulkDeleteTasks.id, taskId),
        sql`(${bulkDeleteTasks.status} IN ('pending', 'partial', 'failed') OR (${bulkDeleteTasks.status} = 'running' AND ${bulkDeleteTasks.leaseExpiresAt} < clock_timestamp()))`,
      )).returning();
      if (!row) return { kind: 'busy' as const, task: current };
      return { kind: 'claimed' as const, task: row };
    });
    if (claimed.kind === 'done') return claimed.task;
    if (claimed.kind === 'busy') {
      throw new ConflictException('Bulk delete task is already running');
    }
    const task = claimed.task;
    const targets = retryFailedOnly ? task.failed.map(({ recordId }) => recordId) : task.recordIds;
    const failedById = new Map(task.failed.map((entry) => [entry.recordId, entry]));
    const failed: { recordId: string; error: string }[] = [];
    // P1-01-R1/R2: the lease fences side effects, not just receipts. Every
    // fenced write must prove it still owns the task (affected-row count
    // checked; zero rows aborts the run at once). Ownership is enforced
    // inside the delete transaction itself: leaseGuard runs as the first
    // statement of RecordService.changeLifecycle's transaction and takes
    // a write lock on the task row that is held until the delete commits,
    // so a takeover claim either precedes the guard (which then sees the
    // new token and aborts before any mutation) or waits for the delete
    // to commit. No check-then-delete gap remains.
    const leaseLost = () => new ConflictException('Bulk delete lease was lost during execution');
    const fenced = async (values: Record<string, unknown>) => {
      const rows = await withTenantTransaction(context, async (tx) => tx.update(bulkDeleteTasks).set(values).where(and(
        eq(bulkDeleteTasks.tenantId, context.tenantId), eq(bulkDeleteTasks.appId, appId),
        eq(bulkDeleteTasks.id, taskId), eq(bulkDeleteTasks.leaseToken, leaseToken))).returning({ id: bulkDeleteTasks.id }));
      if (!rows.length) throw leaseLost();
    };
    const leaseGuard = async (tx: TenantTransaction) => {
      const rows = await tx.update(bulkDeleteTasks).set({
        leaseExpiresAt: sql`clock_timestamp() + interval '10 minutes'`,
      }).where(and(
        eq(bulkDeleteTasks.tenantId, context.tenantId), eq(bulkDeleteTasks.appId, appId),
        eq(bulkDeleteTasks.id, taskId), eq(bulkDeleteTasks.leaseToken, leaseToken),
        eq(bulkDeleteTasks.status, 'running'),
      )).returning({ id: bulkDeleteTasks.id });
      if (!rows.length) throw leaseLost();
    };
    const groundTruthDone = async () => withTenantTransaction(context, async (tx) => {
      const rows = await tx.select({ id: records.id }).from(records).where(and(
        eq(records.tenantId, context.tenantId), eq(records.appId, appId),
        inArray(records.id, task.recordIds), sql`${records.deletedAt} IS NOT NULL`));
      return rows.length;
    });
    for (let offset = 0; offset < targets.length; offset += 100) {
      const slice = targets.slice(offset, offset + 100);
      const revisions = await withTenantTransaction(context, async (tx) => tx.select({
        id: records.id, revision: records.revision, deletedAt: records.deletedAt,
      }).from(records).where(and(eq(records.tenantId, context.tenantId), eq(records.appId, appId), inArray(records.id, slice))));
      const byId = new Map(revisions.map((row) => [row.id, row]));
      for (const recordId of slice) {
        const row = byId.get(recordId);
        if (!row) {
          if (!retryFailedOnly || failedById.has(recordId)) failed.push({ recordId, error: 'Record not found' });
          continue;
        }
        if (row.deletedAt) continue;
        try {
          await this.recordsService.changeLifecycle(context, appId, recordId, row.revision, false, leaseGuard);
        } catch (error) {
          // Lease loss is a run-level abort, never a per-item failure.
          if (error instanceof ConflictException
            && error.message === 'Bulk delete lease was lost during execution') throw error;
          failed.push({ recordId, error: error instanceof Error ? error.message : 'Delete failed' });
        }
      }
      // Merge this run's failures into the recorded set: retried items that
      // now succeed drop out; untouched failures from earlier runs stay.
      const merged = new Map(failedById);
      for (const entry of failed) merged.set(entry.recordId, entry);
      // Any target processed in this run that did not fail has succeeded
      // (or was already deleted): it leaves the recorded failure set.
      for (const recordId of slice) {
        if (!failed.some((entry) => entry.recordId === recordId)) merged.delete(recordId);
      }
      failedById.clear();
      for (const [key, value] of merged) failedById.set(key, value);
      await fenced({ done: await groundTruthDone(), failed: [...failedById.values()], updatedAt: sql`clock_timestamp()` });
    }
    const done = await groundTruthDone();
    const finalFailed = [...failedById.values()];
    const status = finalFailed.length === 0 ? 'completed' : done > 0 ? 'partial' : 'failed';
    const [finished] = await withTenantTransaction(context, async (tx) => {
      const [row] = await tx.update(bulkDeleteTasks).set({
        status, done, failed: finalFailed, leaseToken: null, leaseExpiresAt: null,
        completedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(bulkDeleteTasks.tenantId, context.tenantId), eq(bulkDeleteTasks.appId, appId),
        eq(bulkDeleteTasks.id, taskId), eq(bulkDeleteTasks.leaseToken, leaseToken))).returning();
      if (row) {
        await writeTenantAudit(tx, context, 'app.bulk_delete.execute', 'app', appId,
          { taskId, status, done, failed: finalFailed.length });
      }
      return [row];
    });
    if (!finished) throw new ConflictException('Bulk delete lease was lost during execution');
    return finished;
  }
}

@ApiTags('bulk delete')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('apps/:appId/bulk-delete')
export class BulkDeleteController {
  constructor(private readonly bulk: BulkDeleteService) {}

  @Put('settings')
  settings(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.bulk.settings(context, parseInput(identifier, appId), parseInput(bulkSettingsInput, body).enabled);
  }

  @Post('tasks')
  create(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.bulk.create(context, parseInput(identifier, appId), parseInput(bulkCreateInput, body));
  }

  @Get('tasks')
  list(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.bulk.list(context, parseInput(identifier, appId));
  }

  @Post('tasks/:taskId/execute')
  execute(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('taskId') taskId: string) {
    return this.bulk.execute(context, parseInput(identifier, appId), parseInput(identifier, taskId));
  }

  @Post('tasks/:taskId/retry')
  retry(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('taskId') taskId: string) {
    return this.bulk.execute(context, parseInput(identifier, appId), parseInput(identifier, taskId), true);
  }
}

// ---------------------------------------------------------------------------
// T8: app-level webhook surface over the automation engine. Saving the
// config materializes one managed automation rule per event (workflow
// events fan out per target state, which the engine's trigger model
// requires) and archives rules that are no longer part of the config.
// The endpoint secret stays in the automation endpoint itself; unlike
// kintone (which has no webhook secret), deliveries are HMAC-signed.
// ---------------------------------------------------------------------------
export const appWebhookEvents = [
  'record.created', 'record.updated', 'record.deleted', 'workflow.transitioned', 'workflow.rejected',
] as const;
const webhookConfigInput = z.strictObject({
  endpointId: identifier,
  events: z.array(z.enum(appWebhookEvents)).min(1).max(5).refine((events) => new Set(events).size === events.length),
  enabled: z.boolean(),
});
export const appWebhookHttp = { webhookConfigInput };

@Injectable()
export class AppWebhookService {
  constructor(private readonly schema: AppSchemaService, private readonly authorization: AuthorizationService,
    private readonly automation: AutomationService) {}

  get(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const [config] = await tx.select().from(appWebhookConfigs).where(and(
        eq(appWebhookConfigs.tenantId, context.tenantId), eq(appWebhookConfigs.appId, appId)));
      return config ?? { tenantId: context.tenantId, appId, endpointId: null, events: [], enabled: false, ruleIds: {} };
    });
  }

  // P1-03 rework + P1-03-R1: the whole switch is serialized per app by a
  // database switch lease on the config row (switchToken/switchExpiresAt,
  // migration 0067). The lease is claimed atomically before any rule is
  // touched and released in a finally block; a concurrent save is refused
  // with 409 instead of interleaving, and a crashed save leaves the lease
  // to expire (2 minutes). Under the lease the previous state is re-read,
  // so rollback only ever restores state this save itself displaced.
  // Inside the lease, materialization stays two-phase: Phase A creates the
  // new rules DISABLED (create -> grant -> publish); a rule that is not
  // enabled can never fire, so a failure here leaves the old active set
  // untouched and the partially created rules are archived as cleanup.
  // Phase B switches: disable the old set (reversible), enable the new
  // set, then persist the config row under a generation CAS; a CAS miss
  // and a thrown persistence error enter the same rollback path (live set
  // restored, new rules archived). Old rules are archived last; an archive
  // failure is never swallowed -- the ids are stored on the config row
  // (retiredRuleIds), audited, returned to the caller, and retried at the
  // start of the next save.
  async save(context: TenantContext, appId: string, input: z.infer<typeof webhookConfigInput>) {
    const endpoints = await this.automation.listWebhookEndpoints(context, appId);
    if (!endpoints.some((endpoint) => endpoint.id === input.endpointId)) {
      throw new BadRequestException('Choose a webhook endpoint of this application');
    }
    const switchToken = randomUUID();
    await withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      // The lease lives on the config row; make sure the row exists.
      await tx.insert(appWebhookConfigs).values({
        tenantId: context.tenantId, appId, endpointId: input.endpointId, events: [],
        enabled: false, ruleIds: {}, generation: 0, retiredRuleIds: [], updatedBy: context.userId,
      }).onConflictDoNothing();
      const [claimed] = await tx.update(appWebhookConfigs).set({
        switchToken, switchExpiresAt: sql`clock_timestamp() + interval '2 minutes'`,
      }).where(and(
        eq(appWebhookConfigs.tenantId, context.tenantId), eq(appWebhookConfigs.appId, appId),
        sql`(${appWebhookConfigs.switchToken} IS NULL OR ${appWebhookConfigs.switchExpiresAt} < clock_timestamp())`,
      )).returning({ appId: appWebhookConfigs.appId });
      if (!claimed) throw new ConflictException('Webhook configuration save already in progress');
    });
    try {
      return await this.saveUnderSwitch(context, appId, input, switchToken);
    } finally {
      await withTenantTransaction(context, async (tx) => {
        await tx.update(appWebhookConfigs).set({ switchToken: null, switchExpiresAt: null }).where(and(
          eq(appWebhookConfigs.tenantId, context.tenantId), eq(appWebhookConfigs.appId, appId),
          eq(appWebhookConfigs.switchToken, switchToken)));
      }).catch(() => undefined);
    }
  }

  private async saveUnderSwitch(context: TenantContext, appId: string, input: z.infer<typeof webhookConfigInput>, switchToken: string) {
    const previous = await this.get(context, appId) as {
      ruleIds?: Record<string, string>; generation?: number; retiredRuleIds?: string[];
    };
    const previousRules = new Set(Object.values(previous.ruleIds ?? {}));
    const retiredPending = new Set(previous.retiredRuleIds ?? []);

    // P1-03-R2: the switch lease is renewed and re-verified at every
    // mutation step (materialize, enable/disable, retire, rollback).
    // Losing it (expiry + takeover) aborts the save before any further
    // rule state changes, and a rollback after a loss never touches the
    // live set the new owner installed.
    const assertSwitch = async () => {
      const rows = await withTenantTransaction(context, async (tx) => tx.update(appWebhookConfigs).set({
        switchExpiresAt: sql`clock_timestamp() + interval '2 minutes'`,
      }).where(and(
        eq(appWebhookConfigs.tenantId, context.tenantId), eq(appWebhookConfigs.appId, appId),
        eq(appWebhookConfigs.switchToken, switchToken),
      )).returning({ appId: appWebhookConfigs.appId }));
      if (!rows.length) throw new ConflictException('Webhook configuration switch lease was lost');
    };
    // P1-03-R3: the same ownership check as a guard INSIDE the rule state
    // change's own transaction (AutomationService.enable). The guard's
    // config-row write lock is held until the enable/disable commits, so
    // ownership cannot change hands between check and mutation.
    const switchGuard = async (tx: TenantTransaction) => {
      const rows = await tx.update(appWebhookConfigs).set({
        switchExpiresAt: sql`clock_timestamp() + interval '2 minutes'`,
      }).where(and(
        eq(appWebhookConfigs.tenantId, context.tenantId), eq(appWebhookConfigs.appId, appId),
        eq(appWebhookConfigs.switchToken, switchToken),
      )).returning({ appId: appWebhookConfigs.appId });
      if (!rows.length) throw new ConflictException('Webhook configuration switch lease was lost');
    };
    await assertSwitch();

    // Retry retiring rules from earlier partial saves; they are disabled
    // already, so a failure here only keeps them on the pending list.
    for (const ruleId of [...retiredPending]) {
      try {
        await this.automation.archive(context, appId, ruleId);
        retiredPending.delete(ruleId);
      } catch { /* stays pending; surfaced again below */ }
    }

    const readableFieldIds = await withTenantTransaction(context, async (tx) => {
      const { fields, access } = await this.schema.access(tx, context, appId, 'view');
      return fields.filter((field) => this.authorization.fieldDecision(access, field.fieldId, 'view').allowed)
        .map((field) => field.fieldId);
    });

    // ---- Phase A: materialize the new set, disabled.
    const ruleIds: Record<string, string> = {};
    const created: string[] = [];
    const materialize = async (key: string, eventType: string, toStateId?: string) => {
      await assertSwitch();
      const result = await this.automation.create(context, appId, {
        name: `App Webhook: ${key}`,
        config: {
          schemaVersion: 1,
          trigger: { eventType: eventType as never, ...(toStateId ? { toStateId } : {}) },
          conditions: {
            eventSnapshot: { operator: 'and', groups: [] },
            currentState: { operator: 'and', groups: [] },
          },
          actions: [{ actionId: randomUUID(), type: 'WEBHOOK', webhook: { endpointId: input.endpointId } }],
        },
      });
      const ruleId = (result.rule as { id: string }).id;
      created.push(ruleId);
      await this.automation.grant(context, appId, ruleId, {
        version: 1, sourceAppId: appId, readableFieldIds, targetAppIds: [], writableFieldIds: [],
        allowedOperations: ['WEBHOOK'],
      });
      await this.automation.publish(context, appId, ruleId, { version: 1 });
      ruleIds[key] = ruleId;
    };
    const cleanupCreated = async () => {
      for (const ruleId of created) {
        await this.automation.archive(context, appId, ruleId).catch(() => undefined);
      }
    };
    try {
      if (input.enabled) {
        for (const event of input.events) {
          if (event === 'workflow.transitioned' || event === 'workflow.rejected') {
            const states = await withTenantTransaction(context, async (tx) => {
              const workflow = await currentWorkflow(tx, { tenantId: context.tenantId, appId });
              if (!workflow) return [];
              const graph = await readWorkflowGraph(tx, workflow);
              return graph.states;
            });
            for (const state of states) await materialize(`${event}:${state.id}`, event, state.id);
          } else {
            await materialize(event, event);
          }
        }
      }
    } catch (error) {
      await cleanupCreated();
      throw error;
    }

    // ---- Phase B: switch the live set, then persist under CAS. Every
    // failure after the switch starts -- enable errors, a CAS miss, or a
    // thrown persistence error -- enters the same rollback: restore the
    // live set this save displaced and archive the new rules.
    const oldIds = [...previousRules];
    const newIds = Object.values(ruleIds);
    const rollbackSwitch = async () => {
      // Every restore mutation runs under the in-transaction switch
      // guard: once ownership is lost, the first guarded call aborts and
      // no further restore is attempted -- the live set belongs to the
      // new owner. This save's own created rules are always safe to
      // archive: no other save can reference them.
      let lost = false;
      const restore = async (ruleId: string, enabled: boolean) => {
        if (lost) return;
        try {
          await this.automation.enable(context, appId, ruleId, { enabled }, switchGuard);
        } catch (error) {
          if (error instanceof ConflictException
            && error.message === 'Webhook configuration switch lease was lost') lost = true;
        }
      };
      for (const ruleId of newIds) await restore(ruleId, false);
      for (const ruleId of oldIds) await restore(ruleId, true);
      await cleanupCreated();
    };
    try {
      for (const ruleId of oldIds) {
        await this.automation.enable(context, appId, ruleId, { enabled: false }, switchGuard);
      }
      for (const ruleId of newIds) {
        await this.automation.enable(context, appId, ruleId, { enabled: true }, switchGuard);
      }
    } catch (error) {
      await rollbackSwitch();
      throw error;
    }
    let saved: Awaited<ReturnType<AppWebhookService['get']>> | undefined;
    try {
      saved = await withTenantTransaction(context, async (tx) => {
        await this.schema.managedApp(tx, context, appId);
        const [row] = await tx.insert(appWebhookConfigs).values({
          tenantId: context.tenantId, appId, endpointId: input.endpointId, events: input.events,
          enabled: input.enabled, ruleIds, generation: 1, retiredRuleIds: [...retiredPending], updatedBy: context.userId,
        }).onConflictDoUpdate({
          target: [appWebhookConfigs.tenantId, appWebhookConfigs.appId],
          set: {
            endpointId: input.endpointId, events: input.events, enabled: input.enabled, ruleIds,
            generation: sql`${appWebhookConfigs.generation} + 1`, retiredRuleIds: [...retiredPending],
            updatedBy: context.userId, updatedAt: sql`clock_timestamp()`,
          },
          setWhere: and(
            eq(appWebhookConfigs.generation, previous.generation ?? 0),
            eq(appWebhookConfigs.switchToken, switchToken)),
        }).returning();
        if (!row) return undefined;
        await writeTenantAudit(tx, context, 'app.webhook_config.save', 'app', appId,
          { enabled: input.enabled, events: input.events, generation: row.generation });
        return row;
      });
    } catch (error) {
      await rollbackSwitch();
      throw error;
    }
    if (!saved) {
      await rollbackSwitch();
      throw new ConflictException('Webhook configuration changed concurrently; reload and save again');
    }
    // ---- Retire the old set. Failures stay visible, never silent.
    for (const ruleId of oldIds) {
      await assertSwitch();
      try {
        await this.automation.archive(context, appId, ruleId);
      } catch {
        retiredPending.add(ruleId);
      }
    }
    if (retiredPending.size) {
      await withTenantTransaction(context, async (tx) => {
        await tx.update(appWebhookConfigs).set({ retiredRuleIds: [...retiredPending] }).where(and(
          eq(appWebhookConfigs.tenantId, context.tenantId), eq(appWebhookConfigs.appId, appId),
          eq(appWebhookConfigs.switchToken, switchToken)));
        await writeTenantAudit(tx, context, 'app.webhook_config.retire_pending', 'app', appId,
          { ruleIds: [...retiredPending] });
      });
    }
    return { ...saved, retiredPending: [...retiredPending] };
  }

  // Workflow republication changes the state set that workflow-event rules
  // fan out over. After a successful publish, an enabled config containing
  // workflow events is re-saved with its stored intent so the materialized
  // rules track the current graph. Failures are audited, never hidden.
  async rematerializeForWorkflow(context: TenantContext, appId: string) {
    const config = await this.get(context, appId) as {
      endpointId?: string | null; events?: string[]; enabled?: boolean;
    };
    if (!config.enabled || !config.endpointId) return;
    if (!config.events?.some((event) => event.startsWith('workflow.'))) return;
    try {
      await this.save(context, appId, {
        endpointId: config.endpointId,
        events: config.events as z.infer<typeof webhookConfigInput>['events'],
        enabled: true,
      });
    } catch (error) {
      await withTenantTransaction(context, async (tx) => {
        await writeTenantAudit(tx, context, 'app.webhook_config.rematerialize_failed', 'app', appId,
          { error: error instanceof Error ? error.message : 'unknown' });
      }).catch(() => undefined);
      console.error('App webhook rematerialization failed', { appId, error });
    }
  }
}

@ApiTags('app webhooks')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('apps/:appId/webhook-config')
export class AppWebhookController {
  constructor(private readonly webhooks: AppWebhookService) {}

  @Get()
  get(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.webhooks.get(context, parseInput(identifier, appId));
  }

  @Put()
  save(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.webhooks.save(context, parseInput(identifier, appId), parseInput(webhookConfigInput, body));
  }
}
