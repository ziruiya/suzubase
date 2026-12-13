import { Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, isNull, outbox, records, workflowAssignments, type TenantContext, type TenantTransaction } from '@suzubase/db';
import { notificationPlaceholders, type AssigneeSource, type NotificationDelivery, type NotificationRule,
  type NotificationTrigger, type RecordResponse } from '@suzubase/shared-types';
import { AppSchemaService } from './app-schema';
import { AuthorizationService } from './authorization';
import { assignmentScope, resolveAssignees } from './workflow-data';

function templateFieldIds(text: string | undefined) {
  // GPT R6 6A P0-01-R1: field ids are canonical lowercase UUIDs, and the
  // render path lowercases placeholder ids before lookup. Extraction
  // must normalize identically, or an uppercase placeholder would render
  // a value yet escape the evidence set (and later revocation checks).
  return [...(text?.matchAll(/\{\{([A-Za-z0-9_-]+)\}\}/g) ?? [])].map((match) => match[1].toLowerCase());
}

type Event = {
  source: 'api' | 'import' | 'mail';
  trigger: 'created' | 'updated' | 'workflow-action' | 'comment-created';
  schemaVersion: number;
  workflowActionId?: string;
  stateCode?: string;
  commentAuthor?: string;
  mentions?: string[];
};

@Injectable()
export class NotificationPlanner {
  constructor(private readonly schema: AppSchemaService, private readonly auth: AuthorizationService) {}

  async recordEvent(tx: TenantTransaction, context: TenantContext, record: RecordResponse, eventId: string, event: Event) {
    if (event.source === 'import') return;
    const { appId } = record;
    const scope = { tenantId: context.tenantId, appId, recordId: record.id };
    const { notificationRules } = await this.schema.getVersion(tx, context, appId, event.schemaVersion);
    const matches = (rule: NotificationRule) => {
      const trigger: NotificationTrigger = rule.trigger;
      if (trigger === 'mention') return Boolean(event.mentions?.length);
      if (trigger === 'workflow-state') return Boolean(event.stateCode) && rule.stateCode === event.stateCode;
      if (trigger !== event.trigger) return false;
      return trigger !== 'workflow-action' || !rule.actionId || rule.actionId === event.workflowActionId;
    };
    const rules = notificationRules.filter((rule) => rule.enabled && matches(rule));
    if (!rules.length && !event.mentions?.length) return;
    const where = and(eq(records.tenantId, scope.tenantId), eq(records.appId, appId), eq(records.id, scope.recordId), isNull(records.deletedAt));
    const definitions = await this.schema.getFields(tx, context, appId, event.schemaVersion);
    const types = new Map(definitions.map((field) => [field.fieldId, field.type]));
    const currentAssignees = rules.some((rule) => rule.recipients.some(({ kind }) => kind === 'assignees'))
      ? (await tx.select({ id: workflowAssignments.userId }).from(workflowAssignments)
        .where(and(assignmentScope(scope), eq(workflowAssignments.active, true)))).map(({ id }) => id)
      : [];
    const enriched = new Map<string, NotificationDelivery[]>();
    function add(userId: string, ruleKey: string, title: string, body: string,
      meta?: Pick<NotificationDelivery, 'purpose' | 'priority' | 'sourceKind'>,
      payload?: Record<string, unknown>) {
      const entries = enriched.get(userId) ?? [];
      entries.push({ userId, ruleKey, title, body, ...meta, payload });
      enriched.set(userId, entries);
    }
    for (const id of event.mentions ?? []) add(id, 'mention', 'You were mentioned', 'Open the record to view the comment.',
      { purpose: 'mention', priority: 2, sourceKind: 'mention' }, { templateFieldIds: [] });
    for (const rule of rules) {
      if (rule.conditions.some(({ fieldId }) => !types.has(fieldId))) continue;
      if (rule.conditions.length) {
        const [matched] = await tx.select({ id: records.id }).from(records).where(and(where,
          ...rule.conditions.map((condition) => this.auth.condition(context, condition, types.get(condition.fieldId)))));
        if (!matched) continue;
      }
      const recipients = rule.recipients.flatMap((recipient): AssigneeSource[] => {
        if (recipient.kind === 'comment-author') return event.commentAuthor ? [{ kind: 'user', id: event.commentAuthor }] : [];
        if (recipient.kind === 'assignees') return [{ kind: 'previous' }];
        return ['id' in recipient ? recipient : { kind: 'creator' }];
      });
      const ids = await resolveAssignees(tx, scope.tenantId, record, recipients, currentAssignees);
      // R6 L8 merge classes: workflow rules outrank condition rules on the
      // same logical event; the purpose is the event kind so a workflow
      // notice and a state notice for one action merge into one row.
      const meta = rule.trigger === 'workflow-action' || rule.trigger === 'workflow-state'
        ? { purpose: 'workflow-action', priority: 3, sourceKind: 'workflow' as const }
        : { purpose: rule.trigger, priority: 2, sourceKind: 'condition' as const };
      // GPT R6 6A P0-01: persist the exact template field dependencies of
      // the rendered content, so read-time and send-time checks can mask
      // or skip the notice if any of those fields is later revoked.
      const templateFields = [...new Set([
        ...templateFieldIds(rule.title), ...templateFieldIds(rule.body)])];
      for (const id of ids) {
        if (rule.trigger === 'mention' && !event.mentions?.includes(id)) continue;
        add(id, rule.id, rule.title, rule.body, meta, { templateFieldIds: templateFields });
      }
    }

    // R6-6C + GPT R6C P1-02: one event delivers to at most 5000 distinct
    // AUTHORIZED recipients. The cap counts only recipients who pass the
    // access and record-scope re-checks below; unauthorized candidates
    // never consume delivery budget. Authorized recipients beyond the cap
    // are dropped -- there is no continuation mechanism -- and the drop is
    // logged with the full expansion size so the loss is observable,
    // never silent and never described as batched delivery.
    const FAN_OUT_CAP = 5000;
    const deliveries: NotificationDelivery[] = [];
    let authorizedSeen = 0;
    let truncated = false;
    for (const [userId, content] of enriched) {
      const recipient = { tenantId: scope.tenantId, userId };
      const permitted = await this.schema.access(tx, recipient, appId, 'view').catch((error: unknown) => {
        if (error instanceof NotFoundException) return undefined;
        throw error;
      });
      if (!permitted) continue;
      const [visible] = await tx.select({ data: this.auth.projection(permitted.access) }).from(records)
        .where(and(where, this.auth.recordScope(permitted.access, 'view')));
      if (!visible) continue;
      // This candidate is authorized and the record is visible to them:
      // only now do they consume fan-out budget.
      authorizedSeen++;
      if (authorizedSeen > FAN_OUT_CAP) { truncated = true; break; }
      const render = (template: string, max: number) => {
        const characters = Array.from(template.replace(notificationPlaceholders, (_, fieldId: string) => visible.data[fieldId.toLowerCase()] ?? ''));
        return characters.slice(0, max).join('');
      };
      for (const notice of content) {
        // P0-01 precision: the evidence set is exactly the template
        // fields whose values were rendered for THIS recipient. A field
        // the recipient cannot view renders as empty text and
        // contributes nothing to the stored content, so it must not
        // later mask the whole notice (G2-09 semantics); a field that
        // WAS rendered stays in the set, so revoking it afterwards
        // masks the notice (R6A-5 semantics).
        const renderedFields = ((notice.payload?.templateFieldIds ?? []) as string[])
          .filter((fieldId) => permitted.access.types.has(fieldId)
            && this.auth.fieldDecision(permitted.access, fieldId, 'view').allowed);
        deliveries.push({
          ...notice, payload: { ...notice.payload, templateFieldIds: renderedFields },
          title: render(notice.title, 200).trim() || 'Record notification', body: render(notice.body, 4000),
        });
      }
    }
    if (truncated) {
      console.warn('notification fan-out truncated', {
        tenantId: scope.tenantId, appId, expanded: enriched.size, cap: FAN_OUT_CAP,
      });
    }
    if (deliveries.length) await tx.update(outbox).set({ notifications: deliveries })
      .where(and(eq(outbox.tenantId, scope.tenantId), eq(outbox.appId, appId), eq(outbox.eventId, eventId)));
  }
}
