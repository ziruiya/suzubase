import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Injectable, NotFoundException, Param, Post, Query, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, apps, eq, gt, inArray, indexNumericPattern, isNull, records, recordEvents, recordWorkflowState, sql, tenantMembers, users, workflowActions, workflowAssignments,
  workflowComments, workflowCountersignDecisions, workflowCountersignInstances, workflowDefinitions, workflowEvents, workflowStates, withTenantTransaction, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import type { AssigneeSource, ViewCondition, WorkflowCommentMode, WorkflowCondition } from '@suzubase/shared-types';
import { z } from 'zod';
import { AppSchemaService } from './app-schema';
import { AuthorizationService, type RecordAccess } from './authorization';
import { AllowApiToken, AllowOAuth, AuthenticatedTenant, SessionGuard } from './identity';
import { NotificationPlanner } from './notification-planner';
import { serializeRecord, writeRecordEvent, type EventCausation } from './record-events';
import { assignmentScope, resolveAssignees, setAssignees, workStateScope } from './workflow-data';
import { readWorkflowGraph } from './workflow-graph';
import { identifier, parseInput } from './validation';
import { settleAssignmentChange } from './member-deactivation';

const revision = z.int().min(1).max(2147483647);
// B2-F X-W9: an approval comment is plain text of at most 2,000 characters,
// stored verbatim and escaped at display time (frozen Q3 contract).
const approvalComment = z.string().trim().min(1).max(2000)
  .refine((value) => !/[\x00\p{Surrogate}]/u.test(value));
const executeInput = z.strictObject({ action_id: identifier, revision, comment: approvalComment.optional() });
const assigneeIds = z.array(identifier).min(1).max(100).refine((ids) => new Set(ids).size === ids.length);
const reassignInput = z.strictObject({ userIds: assigneeIds, revision });
const repairInput = z.strictObject({
  stateId: identifier, revision,
  reason: z.string().trim().min(1).max(2000).refine((value) => !/[\x00\p{Surrogate}]/u.test(value)),
  userIds: assigneeIds.optional(),
});
const handoffInput = z.strictObject({ fromUserId: identifier, toUserId: identifier, revision });
const taskQuery = z.strictObject({
  appId: identifier.optional(), state: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).optional(),
  after: z.string().regex(/^[0-9a-f-]{36}:[0-9]{1,19}$/i).optional(),
});
const stateSummary = z.object({ id: identifier, code: z.string(), name: z.string(), terminal: z.boolean() });
const memberSummary = z.object({ id: identifier, name: z.string(), disabled: z.boolean() });
const countersignProgress = z.object({
  instanceId: identifier, actionId: identifier, actionName: z.string(),
  agreed: z.array(memberSummary), pending: z.array(memberSummary),
});
const countersignOutcome = z.object({
  instanceId: identifier, status: z.enum(['open', 'completed', 'rejected']),
  agreed: z.array(identifier), pending: z.array(identifier),
});
const batchInput = z.strictObject({
  actionId: identifier,
  items: z.array(z.strictObject({ recordId: identifier, revision, comment: approvalComment.optional() })).min(1).max(100),
});
const batchResult = z.object({
  results: z.array(z.object({
    recordId: identifier, status: z.enum(['done', 'already_done', 'countersign_pending', 'failed']),
    revision: revision.optional(), error: z.string().optional(), countersign: countersignOutcome.optional(),
  })),
  summary: z.object({ done: z.int(), alreadyDone: z.int(), countersignPending: z.int(), failed: z.int() }),
});
const countersignReassignInput = z.strictObject({
  userIds: assigneeIds, reason: z.string().trim().max(2000).optional(),
});
const countersignOnBehalfInput = z.strictObject({
  userId: identifier, reason: z.string().trim().min(1).max(2000),
});
const runtimeSummary = z.object({
  version: z.int(), state: stateSummary.extend({ instructions: z.string().optional() }), assignees: z.array(memberSummary), canReassign: z.boolean(), canManage: z.boolean(), attentionReason: z.string().nullable(), repairStates: z.array(stateSummary),
  actions: z.array(z.object({
    id: identifier, name: z.string(), instructions: z.string().optional(), target: stateSummary, reason: z.string().nullable(),
    commentMode: z.enum(['optional', 'required', 'disabled']), buttonHidden: z.boolean(),
  })),
  countersign: z.array(countersignProgress),
  // B2-F X-W9 segment 2: the graph of the workflow version this record is
  // bound to (never the latest version), for the runtime flow diagram.
  graph: z.object({
    version: z.int(),
    states: z.array(stateSummary.extend({ initial: z.boolean() })),
    actions: z.array(z.object({
      id: identifier, name: z.string(), fromStateId: identifier, toStateId: identifier,
      eventType: z.enum(['transitioned', 'rejected']),
    })),
  }),
});
const taskPage = z.object({
  items: z.array(z.object({
    appId: identifier, appName: z.string(), recordId: identifier, recordNo: z.string(), state: z.string(), stateName: z.string(),
  })), next: z.string().nullable(),
});
const history = z.array(z.object({
  eventId: identifier, recordRevision: revision, kind: z.string(), occurredAt: z.string(), actor: z.string(),
  action: z.string().nullable(), from: z.string().nullable(), to: z.string(), reason: z.string().nullable(),
  assigneeIds: z.array(identifier),
  comment: z.object({ id: identifier, body: z.string().nullable(), redacted: z.boolean() }).nullable(),
}));
const commentItem = z.object({
  id: identifier, authorId: identifier, author: z.string(), body: z.string().nullable(), redacted: z.boolean(),
  createdAt: z.string(), actionName: z.string().nullable(), eventId: identifier.nullable(),
  correctionOf: identifier.nullable(), correctionReason: z.string().nullable(),
});
const commentList = z.array(commentItem);
const correctionInput = z.strictObject({ body: approvalComment, reason: approvalComment });
const redactInput = z.strictObject({ reason: approvalComment });
const mutation = z.object({ eventId: identifier.optional(), revision, version: z.int(), state: stateSummary, assigneeIds: z.array(identifier), countersign: countersignOutcome.optional() });
export const workflowRuntimeHttp = { executeInput, reassignInput, handoffInput, repairInput, taskQuery, runtimeSummary, taskPage, mutation, history, batchInput, batchResult, countersignReassignInput, countersignOnBehalfInput, commentItem, commentList, correctionInput, redactInput };
type Task = z.infer<typeof taskPage>['items'][number];

const stateColumns = {
  id: workflowStates.id, code: workflowStates.code, name: workflowStates.name, terminal: workflowStates.terminal,
};

// B11: a transition target carries its own assignee rules alongside the
// state summary. The rules never leave the server (the runtime summary
// schema stays stateSummary); they only steer assignee resolution.
type WorkflowTargetState = z.infer<typeof stateSummary> & { assignees: AssigneeSource[] };

// B11: on every transition path the target state's own assignee rules win
// when configured; the action's rules are the fallback for states that
// carry none. Before this fix the transition paths read only
// action.assignees, so a state configured kintone-style (assignees on the
// state) silently became 担当者：なし on arrival.
async function resolveTransitionAssignees(tx: TenantTransaction, tenantId: string,
  record: Parameters<typeof resolveAssignees>[2],
  target: WorkflowTargetState, action: { assignees: AssigneeSource[] }, previous: string[]) {
  const rules = target.assignees.length ? target.assignees : action.assignees;
  return resolveAssignees(tx, tenantId, record, rules, previous);
}

function isOrdinaryCondition(condition: WorkflowCondition): condition is ViewCondition {
  return !['lt', 'lte', 'gt', 'gte'].includes(condition.operator);
}

function workCondition(authorization: AuthorizationService, access: RecordAccess, condition: WorkflowCondition) {
  if (!isOrdinaryCondition(condition)) {
    const operator = { lt: sql`<`, lte: sql`<=`, gt: sql`>`, gte: sql`>=` }[condition.operator];
    const value = sql`(${records.data}->>${condition.fieldId}::text)`;
    return sql`(CASE WHEN ${value} ~ ${indexNumericPattern} THEN ${value}::numeric END) ${operator} ${condition.value}::numeric`;
  }
  return authorization.condition(access.principal, condition, access.types.get(condition.fieldId));
}

@Injectable()
export class WorkflowRuntimeService {
  constructor(private readonly schema: AppSchemaService, private readonly authorization: AuthorizationService,
    private readonly notifications: NotificationPlanner) {}

  private async load(tx: TenantTransaction, context: TenantContext, appId: string, recordId: string, lock = false) {
    const { app, access } = await this.schema.access(tx, context, appId, 'view', lock);
    const scope = { tenantId: context.tenantId, appId, recordId };
    const [result] = await tx.select({
      record: records, workflow: recordWorkflowState,
      allowed: sql<boolean>`COALESCE(${this.authorization.recordScope(access, 'edit') ?? sql`true`}, false)`,
    }).from(records).leftJoin(recordWorkflowState, and(
      eq(recordWorkflowState.tenantId, records.tenantId), eq(recordWorkflowState.appId, records.appId), eq(recordWorkflowState.recordId, records.id),
    )).where(and(eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, recordId),
      isNull(records.deletedAt), this.authorization.recordScope(access, 'view')));
    if (!result) throw new NotFoundException('无权限');
    const [flags] = await tx.select({
      manage: sql<boolean>`COALESCE(${this.authorization.appManagementScope(context)}, false)`,
      repair: sql<boolean>`COALESCE(${this.authorization.appScope(context, appId, 'workflow-repair')}, false)`,
      edit: sql<boolean>`COALESCE(${this.authorization.appScope(context, appId, 'edit')}, false)`,
    }).from(apps).where(eq(apps.id, appId));
    return { ...result, app, access, scope, canEdit: !app.archivedAt && result.allowed && flags.edit, canManage: flags.manage, canRepair: flags.manage && flags.repair };
  }

  private async available(tx: TenantTransaction, context: TenantContext, appId: string, recordId: string, lock = false) {
    const loaded = await this.load(tx, context, appId, recordId, lock);
    if (!loaded.workflow) return { loaded, runtime: null, graph: new Map() };
    const { workflowId, workflowVersion, stateId } = loaded.workflow;
    const { record, access, scope, canEdit, canManage } = loaded;
    const stateScope = and(eq(workflowStates.tenantId, context.tenantId), eq(workflowStates.appId, appId), eq(workflowStates.workflowId, workflowId));
    const [{ instructions, ...state }] = await tx.select({ ...stateColumns, instructions: workflowStates.instructions }).from(workflowStates).where(and(stateScope, eq(workflowStates.id, stateId)));
    const assignees = await tx.select({
      id: users.id, name: sql<string>`COALESCE(${users.displayName}, ${users.loginName}, ${users.email})`,
      disabled: sql<boolean>`${tenantMembers.disabledAt} IS NOT NULL`,
    }).from(workflowAssignments).innerJoin(tenantMembers, and(eq(tenantMembers.tenantId, workflowAssignments.tenantId),
      eq(tenantMembers.userId, workflowAssignments.userId))).innerJoin(users, and(eq(users.tenantId, tenantMembers.tenantId),
      eq(users.id, tenantMembers.userId))).where(and(assignmentScope(scope), eq(workflowAssignments.active, true)))
      .orderBy(sql`2`, users.id);
    const graphRows = state.terminal ? [] : await tx.select({ action: workflowActions, target: { ...stateColumns, assignees: workflowStates.assignees } }).from(workflowActions)
      .innerJoin(workflowStates, and(stateScope, eq(workflowStates.id, workflowActions.toStateId)))
      .where(and(eq(workflowActions.tenantId, context.tenantId), eq(workflowActions.appId, appId),
        eq(workflowActions.workflowId, workflowId), eq(workflowActions.fromStateId, stateId)))
      .orderBy(workflowActions.name, workflowActions.id);
    const qualified = canManage || assignees.some(({ id, disabled }) => id === context.userId && !disabled);
    const actions = [];
    for (const { action, target } of graphRows) {
      let reason: string | null = null;
      if (!canEdit) reason = loaded.app.archivedAt ? 'このアプリはアーカイブされています' : 'レコードの編集権限が必要です';
      else if (!qualified) reason = '現在の担当者、またはアプリ管理者のみが操作できます';
      else if (action.conditions.some(({ fieldId }) => !access.types.has(fieldId) ||
        !this.authorization.fieldDecision(access, fieldId, 'view').allowed)) reason = '条件フィールドへのアクセス権が必要です';
      else if (action.conditions.length) {
        const [result] = await tx.select({
          met: sql<boolean>`COALESCE(${and(...action.conditions.map((condition) => workCondition(this.authorization, access, condition)))}, false)`,
        }).from(records).where(and(eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, recordId),
          eq(records.revision, record.revision)));
        if (!result?.met) reason = 'アクションの実行条件を満たしていません';
      }
      const { assignees: _targetAssignees, ...targetSummary } = target;
      actions.push({
        id: action.id, name: action.name, ...(action.instructions ? { instructions: action.instructions } : {}), target: targetSummary, reason,
        commentMode: action.commentMode, buttonHidden: action.buttonHidden,
      });
    }
    const repairStates = loaded.canRepair && canEdit ? await tx.select(stateColumns).from(workflowStates).where(stateScope)
      .orderBy(workflowStates.name, workflowStates.id) : [];
    const countersign = await this.countersignProgress(tx, context, appId, recordId);
    // B2-F X-W9: the diagram renders the graph of the version this record
    // is bound to (loaded.workflow), never the latest published version.
    const [definition] = await tx.select().from(workflowDefinitions).where(and(
      eq(workflowDefinitions.tenantId, context.tenantId), eq(workflowDefinitions.appId, appId),
      eq(workflowDefinitions.id, workflowId)));
    const bound = definition ? await readWorkflowGraph(tx, definition) : { states: [], actions: [] };
    const diagram = {
      version: workflowVersion,
      states: bound.states.map(({ id, code, name, terminal, initial }) => ({ id, code, name, terminal, initial })),
      actions: bound.actions.map(({ id, name, fromStateId, toStateId, eventType }) =>
        ({ id, name, fromStateId, toStateId, eventType: eventType ?? 'transitioned' as const })),
    };
    return {
      loaded, graph: new Map(graphRows.map((row) => [row.action.id, row])),
      runtime: {
        version: workflowVersion, state: instructions ? { ...state, instructions } : state,
        assignees, actions, repairStates, attentionReason: loaded.workflow.attentionReason,
        canReassign: canEdit && canManage && !state.terminal, canManage, countersign, graph: diagram,
      },
    };
  }

  // K6: open countersign instances for this record with per-executor vote state.
  private async countersignProgress(tx: TenantTransaction, context: TenantContext, appId: string, recordId: string) {
    const instances = await tx.select().from(workflowCountersignInstances).where(and(
      eq(workflowCountersignInstances.tenantId, context.tenantId), eq(workflowCountersignInstances.appId, appId),
      eq(workflowCountersignInstances.recordId, recordId), eq(workflowCountersignInstances.status, 'open'),
    )).orderBy(workflowCountersignInstances.createdAt);
    const progress = [];
    for (const instance of instances) {
      const [action] = await tx.select({ name: workflowActions.name }).from(workflowActions).where(and(
        eq(workflowActions.tenantId, context.tenantId), eq(workflowActions.appId, appId),
        eq(workflowActions.workflowId, instance.workflowId), eq(workflowActions.id, instance.actionId)));
      const decisions = await tx.select({ userId: workflowCountersignDecisions.userId }).from(workflowCountersignDecisions)
        .where(and(eq(workflowCountersignDecisions.tenantId, context.tenantId), eq(workflowCountersignDecisions.appId, appId),
          eq(workflowCountersignDecisions.instanceId, instance.id)));
      const voted = new Set(decisions.map(({ userId }) => userId));
      const members = instance.executorIds.length ? await tx.select({
        id: users.id, name: sql<string>`COALESCE(${users.displayName}, ${users.loginName}, ${users.email})`,
        disabled: sql<boolean>`${tenantMembers.disabledAt} IS NOT NULL`,
      }).from(tenantMembers).innerJoin(users, and(eq(users.tenantId, tenantMembers.tenantId), eq(users.id, tenantMembers.userId)))
        .where(and(eq(tenantMembers.tenantId, context.tenantId), inArray(tenantMembers.userId, instance.executorIds))) : [];
      const byId = new Map(members.map((member) => [member.id, member]));
      const summarize = (id: string) => byId.get(id) ?? { id, name: id, disabled: true };
      progress.push({
        instanceId: instance.id, actionId: instance.actionId, actionName: action?.name ?? instance.actionId,
        agreed: instance.executorIds.filter((id) => voted.has(id)).map(summarize),
        pending: instance.executorIds.filter((id) => !voted.has(id)).map(summarize),
      });
    }
    return progress;
  }

  // K6: the frozen executor set = current non-disabled assignees plus every
  // member holding application management scope for this app.
  private async eligibleExecutors(tx: TenantTransaction, context: TenantContext, appId: string,
    runtime: { assignees: { id: string; disabled: boolean }[] }) {
    const ids = new Set(runtime.assignees.filter(({ disabled }) => !disabled).map(({ id }) => id));
    const members = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, context.tenantId), isNull(tenantMembers.disabledAt)));
    for (const { userId } of members) {
      if (ids.has(userId)) continue;
      const [row] = await tx.select({
        manage: sql<boolean>`COALESCE(${this.authorization.appManagementScope({ tenantId: context.tenantId, userId })}, false)`,
      }).from(apps).where(eq(apps.id, appId));
      if (row?.manage) ids.add(userId);
    }
    return [...ids];
  }

  detail(context: TenantContext, appId: string, recordId: string) {
    return withTenantTransaction(context, async (tx) => ({ workflow: (await this.available(tx, context, appId, recordId)).runtime }));
  }

  execute(context: TenantContext, appId: string, recordId: string, input: z.infer<typeof executeInput>) {
    return withTenantTransaction(context, async (tx) => this.executeInTx(tx, context, appId, recordId, input));
  }

  // B2-F X-W9: the approval-comment contract is enforced on the server for
  // every human execution path (single execute, countersign votes and,
  // through executeInTx, batch items). The mode comes from the action row
  // of the record's bound workflow version -- the (action name x
  // pre-execution state) unit frozen by U-13.
  private assertApprovalComment(mode: WorkflowCommentMode, comment: string | undefined) {
    if (mode === 'disabled' && comment !== undefined) {
      throw new BadRequestException('WORKFLOW_COMMENT_DISABLED: this action does not accept a comment');
    }
    if (mode === 'required' && comment === undefined) {
      throw new BadRequestException('WORKFLOW_COMMENT_REQUIRED: a comment is required for this action');
    }
  }

  private async writeApprovalComment(tx: TenantTransaction, context: TenantContext,
    scope: { tenantId: string; appId: string; recordId: string },
    link: {
      workflowId: string; actionId?: string; eventId?: string; countersignInstanceId?: string;
      correctionOf?: string; correctionReason?: string;
    }, body: string) {
    const [row] = await tx.insert(workflowComments).values({
      tenantId: scope.tenantId, appId: scope.appId, recordId: scope.recordId,
      workflowId: link.workflowId, actionId: link.actionId,
      eventId: link.eventId, countersignInstanceId: link.countersignInstanceId,
      correctionOf: link.correctionOf, correctionReason: link.correctionReason,
      authorId: context.userId, body,
    }).returning();
    return row!;
  }

  // Single-record execution shared by the interactive endpoint and K10
  // batch execution. Countersign ('all') actions never transition on a
  // partial vote: they return the vote outcome instead of a mutation.
  async executeInTx(tx: TenantTransaction, context: TenantContext, appId: string, recordId: string,
    input: z.infer<typeof executeInput>) {
    const { loaded, runtime, graph } = await this.available(tx, context, appId, recordId, true);
    if (loaded.record.revision !== input.revision) throw new ConflictException('Workflow state or record version changed. Refresh the record.');
    const choice = runtime?.actions.find(({ id }) => id === input.action_id);
    const transition = graph.get(input.action_id);
    if (!choice || !transition || !loaded.workflow) throw new BadRequestException('Action is unavailable in the current state');
    if (choice.reason) throw new ForbiddenException(choice.reason);
    const { action, target } = transition;
    // B2-F X-W9: comment contract check runs before any state change, so a
    // rejected execution writes neither the transition nor the comment.
    this.assertApprovalComment(action.commentMode, input.comment);
    const tokenId = (context as TenantContext & { tokenId?: string }).tokenId;
    if (action.executorMode === 'all') {
      // K6/T6: countersign actions are human multi-approval; API tokens are
      // forbidden even with workflow:execute (frozen T6 rule).
      if (tokenId) throw new ForbiddenException('WORKFLOW_COUNTERSIGN_TOKEN_FORBIDDEN: API tokens cannot execute countersign actions');
      return this.countersignVote(tx, context, loaded, runtime!, action, target, input.revision, input.comment);
    }
    const record = serializeRecord(loaded.record);
    const assignees = await resolveTransitionAssignees(tx, context.tenantId, record, target, action,
      runtime!.assignees.filter(({ disabled }) => !disabled).map(({ id }) => id));
    const result = await this.persist(tx, context, loaded, input.revision, target, target.terminal ? [] : assignees,
      'workflow-action', action.id, undefined, action.eventType, undefined,
      tokenId ? { actorType: 'API_TOKEN', tokenId } : undefined, input.comment);
    await this.cancelOpenCountersigns(tx, context, appId, recordId);
    return result;
  }

  private async cancelOpenCountersigns(tx: TenantTransaction, context: TenantContext, appId: string, recordId: string,
    exceptInstanceId?: string) {
    await tx.update(workflowCountersignInstances).set({ status: 'cancelled', updatedAt: sql`clock_timestamp()` }).where(and(
      eq(workflowCountersignInstances.tenantId, context.tenantId), eq(workflowCountersignInstances.appId, appId),
      eq(workflowCountersignInstances.recordId, recordId), eq(workflowCountersignInstances.status, 'open'),
      exceptInstanceId ? sql`${workflowCountersignInstances.id} <> ${exceptInstanceId}::uuid` : undefined,
    ));
  }

  // K6 vote path. The first voter freezes the eligible executor set; the
  // transition persists exactly once when the frozen set has fully agreed.
  // A rejected 'all' action closes its instance on the first frozen-set
  // member's execution and follows the ordinary rejection path at once.
  private async countersignVote(tx: TenantTransaction, context: TenantContext,
    loaded: Awaited<ReturnType<WorkflowRuntimeService['load']>>,
    runtime: NonNullable<Awaited<ReturnType<WorkflowRuntimeService['available']>>['runtime']>,
    action: typeof workflowActions.$inferSelect, target: WorkflowTargetState, revision: number,
    comment?: string) {
    const { scope } = loaded;
    const [existing] = await tx.select().from(workflowCountersignInstances).where(and(
      eq(workflowCountersignInstances.tenantId, scope.tenantId), eq(workflowCountersignInstances.appId, scope.appId),
      eq(workflowCountersignInstances.recordId, scope.recordId), eq(workflowCountersignInstances.actionId, action.id),
      eq(workflowCountersignInstances.status, 'open'),
    )).for('update');
    let instance = existing;
    if (!instance) {
      const executorIds = await this.eligibleExecutors(tx, context, scope.appId, runtime);
      if (!executorIds.includes(context.userId)) throw new ForbiddenException('現在の担当者、またはアプリ管理者のみが操作できます');
      const [created] = await tx.insert(workflowCountersignInstances).values({
        tenantId: scope.tenantId, appId: scope.appId, recordId: scope.recordId,
        workflowId: loaded.workflow!.workflowId, actionId: action.id, fromStateId: loaded.workflow!.stateId,
        executorIds, createdBy: context.userId,
      }).returning();
      instance = created!;
    }
    if (!instance.executorIds.includes(context.userId)) {
      throw new ForbiddenException('Not a countersign executor for this action');
    }
    if (action.eventType === 'rejected') {
      await tx.update(workflowCountersignInstances).set({
        status: 'rejected', completedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
        version: sql`${workflowCountersignInstances.version} + 1`,
      }).where(and(eq(workflowCountersignInstances.tenantId, scope.tenantId), eq(workflowCountersignInstances.appId, scope.appId),
        eq(workflowCountersignInstances.id, instance.id)));
      const record = serializeRecord(loaded.record);
      const assignees = await resolveTransitionAssignees(tx, context.tenantId, record, target, action,
        runtime.assignees.filter(({ disabled }) => !disabled).map(({ id }) => id));
      const result = await this.persist(tx, context, loaded, revision, target, target.terminal ? [] : assignees,
        'workflow-action', action.id, undefined, 'rejected', undefined, undefined, comment);
      await this.cancelOpenCountersigns(tx, context, scope.appId, scope.recordId, instance.id);
      return { ...result, countersign: { instanceId: instance.id, status: 'rejected' as const, agreed: [], pending: [] } };
    }
    await tx.insert(workflowCountersignDecisions).values({
      tenantId: scope.tenantId, appId: scope.appId, instanceId: instance.id,
      userId: context.userId, actorId: context.userId,
    }).onConflictDoNothing();
    const decisions = await tx.select({ userId: workflowCountersignDecisions.userId }).from(workflowCountersignDecisions)
      .where(and(eq(workflowCountersignDecisions.tenantId, scope.tenantId), eq(workflowCountersignDecisions.appId, scope.appId),
        eq(workflowCountersignDecisions.instanceId, instance.id)));
    const agreed = instance.executorIds.filter((id) => decisions.some(({ userId }) => userId === id));
    const pending = instance.executorIds.filter((id) => !agreed.includes(id));
    if (pending.length) {
      // B2-F X-W9: a vote that does not complete the transition has no
      // workflow event yet; its comment is stored against the countersign
      // instance in the same transaction as the vote itself.
      if (comment !== undefined) {
        await this.writeApprovalComment(tx, context, scope,
          { workflowId: loaded.workflow!.workflowId, actionId: action.id, countersignInstanceId: instance.id }, comment);
      }
      return {
        revision: loaded.record.revision, version: loaded.workflow!.workflowVersion,
        state: runtime.state, assigneeIds: runtime.assignees.map(({ id }) => id),
        countersign: { instanceId: instance.id, status: 'open' as const, agreed, pending },
      };
    }
    await tx.update(workflowCountersignInstances).set({
      status: 'completed', completedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
      version: sql`${workflowCountersignInstances.version} + 1`,
    }).where(and(eq(workflowCountersignInstances.tenantId, scope.tenantId), eq(workflowCountersignInstances.appId, scope.appId),
      eq(workflowCountersignInstances.id, instance.id)));
    const record = serializeRecord(loaded.record);
    const assignees = await resolveTransitionAssignees(tx, context.tenantId, record, target, action,
      runtime.assignees.filter(({ disabled }) => !disabled).map(({ id }) => id));
    const result = await this.persist(tx, context, loaded, revision, target, target.terminal ? [] : assignees,
      'workflow-action', action.id, undefined, 'transitioned', undefined, undefined, comment);
    await this.cancelOpenCountersigns(tx, context, scope.appId, scope.recordId, instance.id);
    return { ...result, countersign: { instanceId: instance.id, status: 'completed' as const, agreed, pending } };
  }

  // K10: batch execution. The submitted list is frozen; every item runs in
  // its own transaction through the exact single-record path (K6 included),
  // so one bad item never blocks or double-applies the others.
  async batch(context: TenantContext, appId: string, input: z.infer<typeof batchInput>) {
    const results: z.infer<typeof batchResult>['results'] = [];
    for (const item of input.items) {
      try {
        const outcome = await withTenantTransaction(context, async (tx) =>
          this.executeInTx(tx, context, appId, item.recordId, { action_id: input.actionId, revision: item.revision, comment: item.comment })) as {
            revision: number; countersign?: { instanceId: string; status: 'open' | 'completed' | 'rejected'; agreed: string[]; pending: string[] };
          };
        if (outcome.countersign && outcome.countersign.status === 'open') {
          results.push({ recordId: item.recordId, status: 'countersign_pending', countersign: outcome.countersign });
        } else {
          results.push({ recordId: item.recordId, status: 'done', revision: outcome.revision, countersign: outcome.countersign });
        }
      } catch (error) {
        const already = await this.batchAlreadyDone(context, appId, item.recordId, input.actionId);
        if (already) results.push({ recordId: item.recordId, status: 'already_done' });
        else results.push({ recordId: item.recordId, status: 'failed', error: error instanceof Error ? error.message : 'Execution failed' });
      }
    }
    return {
      results,
      summary: {
        done: results.filter(({ status }) => status === 'done').length,
        alreadyDone: results.filter(({ status }) => status === 'already_done').length,
        countersignPending: results.filter(({ status }) => status === 'countersign_pending').length,
        failed: results.filter(({ status }) => status === 'failed').length,
      },
    };
  }

  // A batch item counts as already done only when the record verifiably sits
  // in the action's target state (single-record truth, K10 frozen rule).
  private async batchAlreadyDone(context: TenantContext, appId: string, recordId: string, actionId: string) {
    try {
      return await withTenantTransaction(context, async (tx) => {
        const { loaded, graph } = await this.available(tx, context, appId, recordId);
        if (!loaded.workflow) return false;
        const [action] = await tx.select({ toStateId: workflowActions.toStateId }).from(workflowActions).where(and(
          eq(workflowActions.tenantId, context.tenantId), eq(workflowActions.appId, appId),
          eq(workflowActions.workflowId, loaded.workflow.workflowId), eq(workflowActions.id, actionId)));
        void graph;
        return Boolean(action && loaded.workflow.stateId === action.toStateId);
      });
    } catch {
      return false;
    }
  }

  // K6 administration: an application manager may replace the still-pending
  // executors of an open instance, or record a vote on behalf of a pending
  // executor (original actor, delegate and reason are all persisted).
  private async countersignInstance(tx: TenantTransaction, context: TenantContext, appId: string, recordId: string, instanceId: string) {
    const loaded = await this.load(tx, context, appId, recordId, true);
    if (!loaded.canManage) throw new ForbiddenException('无权限');
    const [instance] = await tx.select().from(workflowCountersignInstances).where(and(
      eq(workflowCountersignInstances.tenantId, context.tenantId), eq(workflowCountersignInstances.appId, appId),
      eq(workflowCountersignInstances.recordId, recordId), eq(workflowCountersignInstances.id, instanceId),
    )).for('update');
    if (!instance) throw new NotFoundException('Countersign instance not found');
    if (instance.status !== 'open') throw new ConflictException('Countersign instance is already closed');
    if (!loaded.workflow || loaded.workflow.stateId !== instance.fromStateId) {
      throw new ConflictException('The record has left the countersign state');
    }
    return { loaded, instance };
  }

  async countersignReassign(context: TenantContext, appId: string, recordId: string, instanceId: string,
    input: z.infer<typeof countersignReassignInput>) {
    return withTenantTransaction(context, async (tx) => {
      const { instance } = await this.countersignInstance(tx, context, appId, recordId, instanceId);
      const resolved = await resolveAssignees(tx, context.tenantId,
        serializeRecord((await this.load(tx, context, appId, recordId)).record),
        input.userIds.map((id) => ({ kind: 'user' as const, id })));
      if (resolved.length !== input.userIds.length) throw new BadRequestException('Choose active users in this tenant');
      const decisions = await tx.select({ userId: workflowCountersignDecisions.userId }).from(workflowCountersignDecisions)
        .where(and(eq(workflowCountersignDecisions.tenantId, context.tenantId), eq(workflowCountersignDecisions.appId, appId),
          eq(workflowCountersignDecisions.instanceId, instance.id)));
      const decided = decisions.map(({ userId }) => userId);
      const executorIds = [...new Set([...decided, ...resolved])];
      await tx.update(workflowCountersignInstances).set({
        executorIds, updatedAt: sql`clock_timestamp()`, version: sql`${workflowCountersignInstances.version} + 1`,
      }).where(and(eq(workflowCountersignInstances.tenantId, context.tenantId), eq(workflowCountersignInstances.appId, appId),
        eq(workflowCountersignInstances.id, instance.id)));
      return { instanceId: instance.id, executorIds, decided };
    });
  }

  async countersignOnBehalf(context: TenantContext, appId: string, recordId: string, instanceId: string,
    input: z.infer<typeof countersignOnBehalfInput>) {
    return withTenantTransaction(context, async (tx) => {
      const { loaded, instance } = await this.countersignInstance(tx, context, appId, recordId, instanceId);
      if (!instance.executorIds.includes(input.userId)) throw new BadRequestException('User is not a pending executor of this instance');
      const [action] = await tx.select().from(workflowActions).where(and(
        eq(workflowActions.tenantId, context.tenantId), eq(workflowActions.appId, appId),
        eq(workflowActions.workflowId, instance.workflowId), eq(workflowActions.id, instance.actionId)));
      if (!action) throw new BadRequestException('Countersign action is unavailable');
      if (action.eventType !== 'transitioned') throw new BadRequestException('On-behalf voting applies to approval actions only');
      await tx.insert(workflowCountersignDecisions).values({
        tenantId: context.tenantId, appId, instanceId: instance.id,
        userId: input.userId, actorId: context.userId, onBehalfOf: input.userId, reason: input.reason,
      }).onConflictDoNothing();
      const decisions = await tx.select({ userId: workflowCountersignDecisions.userId }).from(workflowCountersignDecisions)
        .where(and(eq(workflowCountersignDecisions.tenantId, context.tenantId), eq(workflowCountersignDecisions.appId, appId),
          eq(workflowCountersignDecisions.instanceId, instance.id)));
      const agreed = instance.executorIds.filter((id) => decisions.some(({ userId }) => userId === id));
      const pending = instance.executorIds.filter((id) => !agreed.includes(id));
      if (pending.length) return { instanceId: instance.id, status: 'open' as const, agreed, pending };
      const [target] = await tx.select({ ...stateColumns, assignees: workflowStates.assignees }).from(workflowStates).where(and(
        eq(workflowStates.tenantId, context.tenantId), eq(workflowStates.appId, appId),
        eq(workflowStates.workflowId, instance.workflowId), eq(workflowStates.id, action.toStateId)));
      if (!target) throw new BadRequestException('Countersign target state is unavailable');
      await tx.update(workflowCountersignInstances).set({
        status: 'completed', completedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
        version: sql`${workflowCountersignInstances.version} + 1`,
      }).where(and(eq(workflowCountersignInstances.tenantId, context.tenantId), eq(workflowCountersignInstances.appId, appId),
        eq(workflowCountersignInstances.id, instance.id)));
      const record = serializeRecord(loaded.record);
      const currentAssignees = await tx.select({ userId: workflowAssignments.userId }).from(workflowAssignments)
        .where(and(assignmentScope(loaded.scope), eq(workflowAssignments.active, true)));
      const assignees = await resolveTransitionAssignees(tx, context.tenantId, record, target, action,
        currentAssignees.map(({ userId }) => userId));
      const result = await this.persist(tx, context, loaded, loaded.record.revision, target,
        target.terminal ? [] : assignees, 'workflow-action', action.id, input.reason, action.eventType);
      await this.cancelOpenCountersigns(tx, context, appId, recordId, instance.id);
      return { ...result, countersign: { instanceId: instance.id, status: 'completed' as const, agreed, pending } };
    });
  }

  // P3-B A-4: automation may execute only actions whose definition opted in
  // (automation_allowed). The delegated context is the grant approver; the
  // transition is attributed actor_type=AUTOMATION with rule/run ids and is
  // never a human approval. Business-rule failures throw coded errors.
  async executeAutomation(tx: TenantTransaction, context: TenantContext, appId: string, recordId: string,
    actionId: string, causation: EventCausation, attribution: { ruleId: string; runId: string }) {
    const fail = (code: string, message: string): never => {
      const error = new Error(message) as Error & { code?: string };
      error.code = code;
      throw error;
    };
    const loaded = await this.load(tx, context, appId, recordId, true);
    if (!loaded.workflow) fail('WORKFLOW_NOT_PRESENT', 'Record has no workflow state');
    if (!loaded.canEdit) fail('WORKFLOW_EDIT_FORBIDDEN', 'Automation actor cannot edit this record');
    const { workflowId, stateId } = loaded.workflow!;
    const stateScope = and(eq(workflowStates.tenantId, context.tenantId), eq(workflowStates.appId, appId),
      eq(workflowStates.workflowId, workflowId));
    const [transition] = await tx.select({ action: workflowActions, target: { ...stateColumns, assignees: workflowStates.assignees } }).from(workflowActions)
      .innerJoin(workflowStates, and(stateScope, eq(workflowStates.id, workflowActions.toStateId)))
      .where(and(eq(workflowActions.tenantId, context.tenantId), eq(workflowActions.appId, appId),
        eq(workflowActions.workflowId, workflowId), eq(workflowActions.id, actionId)));
    if (!transition) fail('WORKFLOW_ACTION_NOT_FOUND', 'Workflow action is not part of the record workflow');
    const { action, target } = transition!;
    if (!action.automationAllowed) fail('WORKFLOW_ACTION_NOT_AUTOMATION_ALLOWED', 'Workflow action is not enabled for automation');
    if (action.executorMode === 'all') fail('WORKFLOW_COUNTERSIGN_AUTOMATION_FORBIDDEN', 'Countersign actions require human votes and cannot run from automation');
    if (action.fromStateId !== stateId) fail('WORKFLOW_STATE_MISMATCH', 'Record is not in the action source state');
    const { access } = loaded;
    if (action.conditions.some(({ fieldId }) => !access.types.has(fieldId) ||
      !this.authorization.fieldDecision(access, fieldId, 'view').allowed)) {
      fail('WORKFLOW_CONDITION_FIELD_UNREADABLE', 'Automation actor cannot read a condition field');
    }
    const record = serializeRecord(loaded.record);
    if (action.conditions.length) {
      const [result] = await tx.select({
        met: sql<boolean>`COALESCE(${and(...action.conditions.map((condition) => workCondition(this.authorization, access, condition)))}, false)`,
      }).from(records).where(and(eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, recordId),
        eq(records.revision, record.revision)));
      if (!result?.met) fail('WORKFLOW_CONDITIONS_UNMET', 'Workflow action conditions are not met');
    }
    const currentAssignees = await tx.select({ userId: workflowAssignments.userId }).from(workflowAssignments)
      .where(and(assignmentScope(loaded.scope), eq(workflowAssignments.active, true)));
    const assignees = await resolveTransitionAssignees(tx, context.tenantId, record, target, action,
      currentAssignees.map(({ userId }) => userId));
    return this.persist(tx, context, loaded, record.revision, target, target.terminal ? [] : assignees,
      'workflow-action', action.id, undefined, action.eventType, causation,
      { actorType: 'AUTOMATION', ...attribution });
  }

  reassign(context: TenantContext, appId: string, recordId: string, input: z.infer<typeof reassignInput>) {
    return withTenantTransaction(context, async (tx) => {
      const { loaded, runtime } = await this.available(tx, context, appId, recordId, true);
      if (loaded.record.revision !== input.revision) throw new ConflictException('Workflow state or record version changed. Refresh the record.');
      if (!runtime?.canReassign) throw new ForbiddenException('无权限');
      const resolved = await resolveAssignees(tx, context.tenantId, serializeRecord(loaded.record),
        input.userIds.map((id) => ({ kind: 'user', id })));
      if (resolved.length !== input.userIds.length) throw new BadRequestException('Choose active users in this tenant');
      return this.persist(tx, context, loaded, input.revision, runtime.state, resolved, 'workflow-reassigned');
    });
  }

  handoff(context: TenantContext, appId: string, recordId: string, input: z.infer<typeof handoffInput>) {
    return withTenantTransaction(context, async (tx) => {
      const { loaded, runtime } = await this.available(tx, context, appId, recordId, true);
      if (loaded.record.revision !== input.revision) throw new ConflictException('Workflow state or record version changed. Refresh the record.');
      if (!runtime?.canReassign) throw new ForbiddenException('无权限');
      if (input.fromUserId === input.toUserId || !runtime.assignees.some(({ id }) => id === input.fromUserId)) {
        throw new BadRequestException('Choose a different user for an active assignment');
      }
      const record = serializeRecord(loaded.record);
      const resolved = await resolveAssignees(tx, context.tenantId, record, [{ kind: 'user', id: input.toUserId }]);
      if (!resolved.length) throw new BadRequestException('Choose an active user in this tenant');
      const ids = [...new Set([...runtime.assignees.filter(({ id }) => id !== input.fromUserId).map(({ id }) => id), ...resolved])];
      return this.persist(tx, context, loaded, input.revision, runtime.state, ids, 'workflow-reassigned');
    });
  }

  /**
   * B2-B seg1 (U-01): handover of one active assignment of a deactivated
   * member, run inside the tenant administrator's deactivation transaction.
   * This is an identity-governance action, not a record operation of the
   * administrator: it does not depend on the administrator's record ACL,
   * keeps every other assignee, and is recorded as a normal
   * 'workflow-reassigned' event (history preserved). Returns false when the
   * item cannot be handed over (caller queues it as an exception).
   */
  async transferForDeactivation(tx: TenantTransaction, context: TenantContext, appId: string, recordId: string,
    fromUserId: string, toUserId: string) {
    if (fromUserId === toUserId) return false;
    const scope = { tenantId: context.tenantId, appId, recordId };
    const [row] = await tx.select({ record: records, workflow: recordWorkflowState }).from(records)
      .innerJoin(recordWorkflowState, and(eq(recordWorkflowState.tenantId, records.tenantId),
        eq(recordWorkflowState.appId, records.appId), eq(recordWorkflowState.recordId, records.id)))
      .where(and(eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, recordId), isNull(records.deletedAt)))
      .for('update', { of: records });
    if (!row) return false;
    const [app] = await tx.select().from(apps).where(and(eq(apps.tenantId, context.tenantId), eq(apps.id, appId)));
    if (!app) return false;
    const [state] = await tx.select(stateColumns).from(workflowStates).where(and(eq(workflowStates.tenantId, context.tenantId),
      eq(workflowStates.appId, appId), eq(workflowStates.workflowId, row.workflow.workflowId), eq(workflowStates.id, row.workflow.stateId)));
    if (!state || state.terminal) return false;
    const current = await tx.select({ userId: workflowAssignments.userId }).from(workflowAssignments)
      .where(and(assignmentScope(scope), eq(workflowAssignments.active, true)));
    if (!current.some(({ userId }) => userId === fromUserId)) return false;
    const resolved = await resolveAssignees(tx, context.tenantId, serializeRecord(row.record), [{ kind: 'user', id: toUserId }]);
    if (resolved.length !== 1) return false;
    const ids = [...new Set([...current.map(({ userId }) => userId).filter((id) => id !== fromUserId), ...resolved])];
    const loaded = { scope, workflow: row.workflow, app } as unknown as Awaited<ReturnType<WorkflowRuntimeService['load']>>;
    await this.persist(tx, context, loaded, row.record.revision, state, ids, 'workflow-reassigned', undefined,
      'member-deactivation-transfer');
    return true;
  }

  repair(context: TenantContext, appId: string, recordId: string, input: z.infer<typeof repairInput>) {
    return withTenantTransaction(context, async (tx) => {
      const { loaded, runtime } = await this.available(tx, context, appId, recordId, true);
      if (!loaded.canRepair || !loaded.canEdit) throw new ForbiddenException('无权限');
      if (loaded.record.revision !== input.revision) throw new ConflictException('Workflow state or record version changed. Refresh the record.');
      if (!loaded.workflow || !runtime) throw new BadRequestException('Record has no workflow');
      const [target] = await tx.select({
        ...stateColumns, assignees: workflowStates.assignees,
      }).from(workflowStates).where(and(eq(workflowStates.tenantId, context.tenantId), eq(workflowStates.appId, appId),
        eq(workflowStates.workflowId, loaded.workflow.workflowId), eq(workflowStates.id, input.stateId)));
      if (!target) throw new BadRequestException('Choose a state in the record’s workflow version');
      if (target.terminal && input.userIds) throw new BadRequestException('A terminal state cannot have active assignees');
      const rules = input.userIds?.map((id) => ({ kind: 'user' as const, id })) ?? target.assignees;
      const ids = target.terminal ? [] : await resolveAssignees(tx, context.tenantId, serializeRecord(loaded.record), rules,
        runtime.assignees.filter(({ disabled }) => !disabled).map(({ id }) => id));
      if (!target.terminal && (!ids.length || input.userIds && ids.length !== input.userIds.length)) {
        throw new BadRequestException('Repair requires valid active assignees');
      }
      const { assignees: _, ...status } = target;
      return this.persist(tx, context, loaded, input.revision, status, ids, 'WORKFLOW_REPAIR', undefined, input.reason);
    });
  }

  history(context: TenantContext, appId: string, recordId: string) {
    return withTenantTransaction(context, async (tx) => {
      const { scope } = await this.load(tx, context, appId, recordId);
      return readWorkflowHistory(tx, scope);
    });
  }

  // B2-F X-W9: approval comments of one record, oldest first. A redacted
  // comment keeps its row, author and timestamp; only the body is gone.
  comments(context: TenantContext, appId: string, recordId: string) {
    return withTenantTransaction(context, async (tx) => {
      const { scope } = await this.load(tx, context, appId, recordId);
      const rows = await tx.select({
        id: workflowComments.id, authorId: workflowComments.authorId,
        author: sql<string>`COALESCE(${users.displayName}, ${users.loginName}, ${users.email})`,
        body: workflowComments.body, redacted: sql<boolean>`${workflowComments.redactedAt} IS NOT NULL`,
        createdAt: workflowComments.createdAt, actionName: workflowActions.name,
        eventId: workflowComments.eventId, correctionOf: workflowComments.correctionOf,
        correctionReason: workflowComments.correctionReason,
      }).from(workflowComments)
        .innerJoin(users, and(eq(users.tenantId, workflowComments.tenantId), eq(users.id, workflowComments.authorId)))
        .leftJoin(workflowActions, and(eq(workflowActions.tenantId, workflowComments.tenantId),
          eq(workflowActions.appId, workflowComments.appId), eq(workflowActions.workflowId, workflowComments.workflowId),
          eq(workflowActions.id, workflowComments.actionId)))
        .where(and(eq(workflowComments.tenantId, scope.tenantId), eq(workflowComments.appId, scope.appId),
          eq(workflowComments.recordId, scope.recordId)))
        .orderBy(workflowComments.createdAt, workflowComments.id);
      return rows.map(({ body, redacted, ...row }) => ({ ...row, body: redacted ? null : body, redacted }));
    });
  }

  // B2-F X-W9: a mistaken approval comment is never edited in place. The
  // author (or an application manager) appends a correction row that keeps
  // the original comment, its author, its time and the correction reason.
  correctComment(context: TenantContext, appId: string, recordId: string, commentId: string,
    input: z.infer<typeof correctionInput>) {
    return withTenantTransaction(context, async (tx) => {
      const loaded = await this.load(tx, context, appId, recordId);
      const { scope } = loaded;
      const [original] = await tx.select().from(workflowComments).where(and(
        eq(workflowComments.tenantId, scope.tenantId), eq(workflowComments.appId, scope.appId),
        eq(workflowComments.recordId, scope.recordId), eq(workflowComments.id, commentId)));
      if (!original) throw new NotFoundException('Comment not found');
      if (original.redactedAt) throw new BadRequestException('A redacted comment cannot be corrected');
      if (original.authorId !== context.userId && !loaded.canManage) {
        throw new ForbiddenException('Only the comment author or an application manager can append a correction');
      }
      const created = await this.writeApprovalComment(tx, context, scope, {
        workflowId: original.workflowId, actionId: original.actionId ?? undefined,
        correctionOf: original.id, correctionReason: input.reason,
      }, input.body);
      const [row] = await tx.select({
        id: workflowComments.id, authorId: workflowComments.authorId,
        author: sql<string>`COALESCE(${users.displayName}, ${users.loginName}, ${users.email})`,
        body: workflowComments.body, redacted: sql<boolean>`${workflowComments.redactedAt} IS NOT NULL`,
        createdAt: workflowComments.createdAt, actionName: workflowActions.name,
        eventId: workflowComments.eventId, correctionOf: workflowComments.correctionOf,
        correctionReason: workflowComments.correctionReason,
      }).from(workflowComments)
        .innerJoin(users, and(eq(users.tenantId, workflowComments.tenantId), eq(users.id, workflowComments.authorId)))
        .leftJoin(workflowActions, and(eq(workflowActions.tenantId, workflowComments.tenantId),
          eq(workflowActions.appId, workflowComments.appId), eq(workflowActions.workflowId, workflowComments.workflowId),
          eq(workflowActions.id, workflowComments.actionId)))
        .where(and(eq(workflowComments.tenantId, scope.tenantId), eq(workflowComments.appId, scope.appId),
          eq(workflowComments.recordId, scope.recordId), eq(workflowComments.id, created.id)));
      return row!;
    });
  }

  // B2-F X-W9: privacy redaction is a separate compliance path, not an
  // edit. Only an application manager may run it; the body is wiped while
  // the row, its author and its timestamp are preserved as evidence.
  redactComment(context: TenantContext, appId: string, recordId: string, commentId: string,
    input: z.infer<typeof redactInput>) {
    return withTenantTransaction(context, async (tx) => {
      const loaded = await this.load(tx, context, appId, recordId);
      if (!loaded.canManage) throw new ForbiddenException('无权限');
      const { scope } = loaded;
      const [updated] = await tx.update(workflowComments).set({
        body: '', redactedAt: sql`clock_timestamp()`, redactedBy: context.userId, redactionReason: input.reason,
      }).where(and(eq(workflowComments.tenantId, scope.tenantId), eq(workflowComments.appId, scope.appId),
        eq(workflowComments.recordId, scope.recordId), eq(workflowComments.id, commentId),
        isNull(workflowComments.redactedAt))).returning({ id: workflowComments.id });
      if (!updated) {
        const [existing] = await tx.select({ id: workflowComments.id }).from(workflowComments).where(and(
          eq(workflowComments.tenantId, scope.tenantId), eq(workflowComments.appId, scope.appId),
          eq(workflowComments.recordId, scope.recordId), eq(workflowComments.id, commentId)));
        if (!existing) throw new NotFoundException('Comment not found');
        throw new ConflictException('Comment is already redacted');
      }
      return { redacted: true as const };
    });
  }

  private async persist(tx: TenantTransaction, context: TenantContext, loaded: Awaited<ReturnType<WorkflowRuntimeService['load']>>,
    revision: number, target: z.infer<typeof stateSummary>, ids: string[], kind: 'workflow-action' | 'workflow-reassigned' | 'WORKFLOW_REPAIR', actionId?: string, reason?: string,
    eventType: 'transitioned' | 'rejected' = 'transitioned', causation?: EventCausation,
    attribution?: { actorType: 'AUTOMATION' | 'API_TOKEN'; ruleId?: string; runId?: string; tokenId?: string },
    approvalComment?: string,
  ) {
    const { scope, workflow } = loaded;
    const [updated] = await tx.update(records).set({
      status: target.code, revision: sql`${records.revision} + 1`, updatedBy: context.userId, updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(records.tenantId, scope.tenantId), eq(records.appId, scope.appId), eq(records.id, scope.recordId),
      eq(records.revision, revision), isNull(records.deletedAt))).returning();
    if (!updated) throw new ConflictException('Workflow state changed. Refresh the record.');
    await tx.update(recordWorkflowState).set({ stateId: target.id, revision: updated.revision, attentionReason: null }).where(workStateScope(scope));
    const previous = await tx.select({ userId: workflowAssignments.userId }).from(workflowAssignments)
      .where(and(assignmentScope(scope), eq(workflowAssignments.active, true)));
    await setAssignees(tx, scope, ids, kind);
    // B2-B seg1 (U-01): an item leaving a member who waits for handover
    // settles that member's deactivation the same way on every path.
    await settleAssignmentChange(tx, context, scope, previous.map(({ userId }) => userId), ids, kind);
    const record = serializeRecord(updated);
    const eventId = await writeRecordEvent(tx, context, record, kind, [], 'api', undefined, causation);
    await tx.insert(workflowEvents).values({
      tenantId: scope.tenantId, appId: scope.appId, eventId, workflowId: workflow!.workflowId,
      actionId, reason, eventType, fromStateId: workflow!.stateId, toStateId: target.id, assigneeIds: ids,
      actorType: attribution?.actorType ?? 'USER', ruleId: attribution?.ruleId, runId: attribution?.runId,
      tokenId: attribution?.tokenId,
    });
    // B2-F X-W9: the approval comment is written here, inside the same
    // transaction as the record update, the state change and the workflow
    // event above -- the three can never diverge.
    if (approvalComment !== undefined && kind === 'workflow-action' && actionId) {
      await this.writeApprovalComment(tx, context, scope,
        { workflowId: workflow!.workflowId, actionId, eventId }, approvalComment);
    }
    if (kind === 'workflow-action') await this.notifications.recordEvent(tx, context, record, eventId, {
      source: 'api', trigger: 'workflow-action', schemaVersion: loaded.app.publishedSchemaVersion,
      workflowActionId: actionId, stateCode: target.code,
    });
    // B11 F1 (CORE-B11-REVIEW-VERDICT-20261228): transition callers pass a
    // target that also carries the state assignees column (needed by
    // resolveTransitionAssignees); the mutation reply contract is the
    // four-field stateSummary, so compose the returned state field-by-field
    // instead of passing the target object through.
    return { eventId, revision: updated.revision, version: workflow!.workflowVersion,
      state: { id: target.id, code: target.code, name: target.name, terminal: target.terminal }, assigneeIds: ids };
  }

  tasks(context: TenantContext, input: z.infer<typeof taskQuery>, unassigned = false) {
    return withTenantTransaction(context, async (tx) => {
      const [afterApp, afterNumber] = input.after?.split(':') ?? [];
      if (afterApp) parseInput(identifier, afterApp);
      if (afterNumber && BigInt(afterNumber) > 9223372036854775807n) throw new BadRequestException('Invalid cursor');
      if (unassigned && !input.appId) throw new BadRequestException('Choose an application');
      const list = await tx.select({ id: apps.id, name: apps.name }).from(apps).where(and(
        this.authorization.appScope(context, input.appId),
        unassigned ? this.authorization.appManagementScope(context) : undefined,
        isNull(apps.archivedAt), afterApp ? sql`${apps.id} >= ${afterApp}::uuid` : undefined,
      )).orderBy(apps.id);
      const limit = 50;
      const items: Task[] = [];
      for (const app of list) {
        const { access } = await this.schema.access(tx, context, app.id, 'view');
        const hasAssignee = sql`EXISTS (SELECT 1 FROM ${workflowAssignments}
          JOIN ${tenantMembers} ON ${tenantMembers.tenantId} = ${workflowAssignments.tenantId}
            AND ${tenantMembers.userId} = ${workflowAssignments.userId} AND ${tenantMembers.disabledAt} IS NULL
          WHERE ${workflowAssignments.tenantId} = ${records.tenantId} AND ${workflowAssignments.appId} = ${records.appId}
            AND ${workflowAssignments.recordId} = ${records.id} AND ${workflowAssignments.active}
            ${unassigned ? sql`` : sql`AND ${workflowAssignments.userId} = ${context.userId}`})`;
        const recordsForApp = await tx.select({
          recordId: records.id, recordNo: sql<string>`${records.recordNo}::text`, state: workflowStates.code, stateName: workflowStates.name,
        }).from(records).innerJoin(recordWorkflowState, and(eq(recordWorkflowState.tenantId, records.tenantId),
          eq(recordWorkflowState.appId, records.appId), eq(recordWorkflowState.recordId, records.id)))
          .innerJoin(workflowStates, and(eq(workflowStates.tenantId, recordWorkflowState.tenantId),
            eq(workflowStates.appId, recordWorkflowState.appId), eq(workflowStates.workflowId, recordWorkflowState.workflowId),
            eq(workflowStates.id, recordWorkflowState.stateId)))
          .where(and(eq(records.tenantId, context.tenantId), eq(records.appId, app.id), isNull(records.deletedAt),
            eq(workflowStates.terminal, false), input.state ? eq(workflowStates.code, input.state) : undefined,
            app.id === afterApp && afterNumber ? gt(records.recordNo, BigInt(afterNumber)) : undefined,
            this.authorization.recordScope(access, 'view'), unassigned ? sql`NOT (${hasAssignee})` : hasAssignee))
          .orderBy(records.recordNo).limit(limit + 1 - items.length);
        items.push(...recordsForApp.map((entry) => ({ appId: app.id, appName: app.name, ...entry })));
        if (items.length > limit) break;
      }
      const anchor = items[limit - 1];
      return { items: items.slice(0, limit), next: items.length > limit ? anchor.appId + ':' + anchor.recordNo : null };
    });
  }
}

export async function readWorkflowHistory(tx: TenantTransaction, scope: { tenantId: string; appId: string; recordId: string }) {
  const stateLabel = (id: typeof workflowEvents.fromStateId | typeof workflowEvents.toStateId) => sql<string>`(
    SELECT ${workflowStates.name} FROM ${workflowStates} WHERE ${workflowStates.tenantId} = ${workflowEvents.tenantId}
      AND ${workflowStates.appId} = ${workflowEvents.appId} AND ${workflowStates.workflowId} = ${workflowEvents.workflowId}
      AND ${workflowStates.id} = ${id}
  )`;
  const rows = await tx.select({
    eventId: recordEvents.eventId, recordRevision: recordEvents.recordRevision, kind: recordEvents.kind,
    occurredAt: recordEvents.occurredAt,
    actor: sql<string>`COALESCE(${users.displayName}, ${users.loginName}, ${users.email}) ||
      CASE WHEN ${tenantMembers.disabledAt} IS NULL THEN '' ELSE '（已停用）' END`,
    action: workflowActions.name, from: sql<string | null>`${stateLabel(workflowEvents.fromStateId)}`,
    to: stateLabel(workflowEvents.toStateId), reason: workflowEvents.reason, assigneeIds: workflowEvents.assigneeIds,
    commentId: workflowComments.id, commentBody: workflowComments.body,
    commentRedacted: sql<boolean>`${workflowComments.redactedAt} IS NOT NULL`,
  }).from(recordEvents).innerJoin(workflowEvents, and(eq(workflowEvents.tenantId, recordEvents.tenantId),
    eq(workflowEvents.appId, recordEvents.appId), eq(workflowEvents.eventId, recordEvents.eventId)))
    .leftJoin(workflowActions, and(eq(workflowActions.tenantId, workflowEvents.tenantId), eq(workflowActions.appId, workflowEvents.appId),
      eq(workflowActions.workflowId, workflowEvents.workflowId), eq(workflowActions.id, workflowEvents.actionId)))
    // B2-F X-W9: the approval comment written with this event, if any.
    // Correction rows hang off their original and never join an event.
    .leftJoin(workflowComments, and(eq(workflowComments.tenantId, recordEvents.tenantId),
      eq(workflowComments.appId, recordEvents.appId), eq(workflowComments.eventId, recordEvents.eventId),
      isNull(workflowComments.correctionOf)))
    .innerJoin(users, and(eq(users.tenantId, recordEvents.tenantId), eq(users.id, recordEvents.actorId)))
    .innerJoin(tenantMembers, and(eq(tenantMembers.tenantId, users.tenantId), eq(tenantMembers.userId, users.id)))
    .where(and(eq(recordEvents.tenantId, scope.tenantId), eq(recordEvents.appId, scope.appId), eq(recordEvents.recordId, scope.recordId)))
    .orderBy(recordEvents.recordRevision);
  return rows.map(({ commentId, commentBody, commentRedacted, ...row }) => ({
    ...row,
    comment: commentId ? { id: commentId, body: commentRedacted ? null : commentBody, redacted: commentRedacted } : null,
  }));
}

@ApiTags('workflows')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller()
export class WorkflowRuntimeController {
  constructor(private readonly workflows: WorkflowRuntimeService) {}

  @Get('apps/:appId/records/:recordId/workflow')
  @AllowOAuth('workflow:execute')
  detail(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('recordId') recordId: string) {
    return this.workflows.detail(context, parseInput(identifier, appId), parseInput(identifier, recordId));
  }

  @Post('apps/:appId/records/:recordId/workflow/actions')
  @AllowApiToken('workflow:execute')
  @AllowOAuth('workflow:execute')
  execute(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') recordId: string, @Body() body: unknown,
  ) {
    return this.workflows.execute(context, parseInput(identifier, appId), parseInput(identifier, recordId), parseInput(executeInput, body));
  }

  @Post('apps/:appId/workflow/batch-actions')
  batch(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.workflows.batch(context, parseInput(identifier, appId), parseInput(batchInput, body));
  }

  @Post('apps/:appId/records/:recordId/workflow/countersign/:instanceId/reassign')
  countersignReassign(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') recordId: string, @Param('instanceId') instanceId: string, @Body() body: unknown,
  ) {
    return this.workflows.countersignReassign(context, parseInput(identifier, appId), parseInput(identifier, recordId),
      parseInput(identifier, instanceId), parseInput(countersignReassignInput, body));
  }

  @Post('apps/:appId/records/:recordId/workflow/countersign/:instanceId/on-behalf')
  countersignOnBehalf(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') recordId: string, @Param('instanceId') instanceId: string, @Body() body: unknown,
  ) {
    return this.workflows.countersignOnBehalf(context, parseInput(identifier, appId), parseInput(identifier, recordId),
      parseInput(identifier, instanceId), parseInput(countersignOnBehalfInput, body));
  }

  @Post('apps/:appId/records/:recordId/workflow/reassign')
  reassign(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') recordId: string, @Body() body: unknown,
  ) {
    return this.workflows.reassign(context, parseInput(identifier, appId), parseInput(identifier, recordId), parseInput(reassignInput, body));
  }

  @Post('apps/:appId/records/:recordId/workflow/handoff')
  handoff(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') recordId: string, @Body() body: unknown,
  ) {
    return this.workflows.handoff(context, parseInput(identifier, appId), parseInput(identifier, recordId), parseInput(handoffInput, body));
  }

  @Post('apps/:appId/records/:recordId/workflow/repair')
  repair(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') recordId: string, @Body() body: unknown,
  ) {
    return this.workflows.repair(context, parseInput(identifier, appId), parseInput(identifier, recordId), parseInput(repairInput, body));
  }

  @Get('apps/:appId/records/:recordId/workflow/history')
  history(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('recordId') recordId: string) {
    return this.workflows.history(context, parseInput(identifier, appId), parseInput(identifier, recordId));
  }

  @Get('apps/:appId/records/:recordId/workflow/comments')
  @AllowOAuth('comments:view')
  comments(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('recordId') recordId: string) {
    return this.workflows.comments(context, parseInput(identifier, appId), parseInput(identifier, recordId));
  }

  @Post('apps/:appId/records/:recordId/workflow/comments/:commentId/corrections')
  corrections(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') recordId: string, @Param('commentId') commentId: string, @Body() body: unknown,
  ) {
    return this.workflows.correctComment(context, parseInput(identifier, appId), parseInput(identifier, recordId),
      parseInput(identifier, commentId), parseInput(correctionInput, body));
  }

  @Post('apps/:appId/records/:recordId/workflow/comments/:commentId/redact')
  redact(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') recordId: string, @Param('commentId') commentId: string, @Body() body: unknown,
  ) {
    return this.workflows.redactComment(context, parseInput(identifier, appId), parseInput(identifier, recordId),
      parseInput(identifier, commentId), parseInput(redactInput, body));
  }

  @Get('workflow/tasks')
  tasks(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.workflows.tasks(context, parseInput(taskQuery, query));
  }

  @Get('workflow/unassigned')
  unassigned(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.workflows.tasks(context, parseInput(taskQuery, query), true);
  }
}
