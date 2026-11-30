import { notifications, sql, type TenantTransaction } from '@suzubase/db';
import type { NotificationSourceKind } from '@suzubase/shared-types';

export interface MergeNotificationInput {
  tenantId: string;
  userId: string;
  appId: string;
  recordId: string | null;
  eventId: string | null;
  ruleKey: string;
  title: string;
  body: string;
  payload?: Record<string, unknown> | null;
  /** Merge identity parts (GPT R6 pre-sign M-01): the logical event identity
   * binds the source business event (or a stable operation identity for
   * event-less manual operations -- never a bare NULL), and the purpose
   * keeps genuinely different business uses of one event unmerged. */
  logicalEvent: string;
  purpose: string;
  priority: number;
  sourceKind: NotificationSourceKind;
  emailState: 'pending' | 'skipped';
}

export function notificationMergeKey(input: Pick<MergeNotificationInput, 'userId' | 'logicalEvent' | 'purpose'>) {
  return `v1:${input.userId}:${input.logicalEvent}:${input.purpose}`;
}

/**
 * The single merge point for record notifications (R6 L8). Every delivery
 * path (planner worker, automation NOTIFY, import completion) lands here.
 *
 * Semantics frozen in the R6-1 construction brief:
 * - Identity = tenant + recipient + logicalEvent + purpose (merge_key),
 *   enforced by the partial unique index; the upsert is atomic, so
 *   concurrent deliveries can never produce two rows (no check-then-insert).
 * - The primary (displayed) content comes from the highest-priority source
 *   (workflow 3 > condition 2 > automation 1). A later higher-priority
 *   source replaces title/body/ruleKey/payload ONLY while the row is
 *   unread AND its email state is still 'pending' (GPT R6 6A P1-03-R1):
 *   once the email worker has made any disposition -- sent, skipped or
 *   failed -- the content is frozen and late sources are audit-only.
 *   Insert-time state is 'pending' from every source, so 'skipped' can
 *   only ever mean a send-time disposition, never a source artifact.
 * - All sources are preserved in `sources` (deduplicated by ruleKey).
 * - The payload follows the primary content: when a later source replaces
 *   title/body it also replaces the payload, so the stored template field
 *   dependencies always describe the content actually displayed (GPT R6
 *   6A review P0-01). A non-replacing source leaves the payload untouched.
 * - Email state is a property of the merged row decided by the FIRST
 *   source (GPT R6 6A review P1-03): 'sent', 'skipped' and 'failed' are
 *   terminal dispositions and a late source never reactivates the row
 *   into the send queue; it only appends to `sources`.
 */
export async function mergeNotification(tx: TenantTransaction, input: MergeNotificationInput) {
  const source = { ruleKey: input.ruleKey, kind: input.sourceKind, at: new Date().toISOString() };
  const payloadReplacement = input.payload == null ? sql`NULL` : sql`${JSON.stringify(input.payload)}::jsonb`;
  const rows = await tx.insert(notifications).values({
    tenantId: input.tenantId,
    sourceType: 'RECORD',
    appId: input.appId,
    recordId: input.recordId,
    eventId: input.eventId,
    userId: input.userId,
    ruleKey: input.ruleKey,
    title: input.title,
    body: input.body,
    payload: input.payload ?? null,
    mergeKey: notificationMergeKey(input),
    sources: [source],
    purpose: input.purpose,
    priority: input.priority,
    emailState: input.emailState,
  }).onConflictDoUpdate({
    target: [notifications.tenantId, notifications.mergeKey],
    targetWhere: sql`${notifications.mergeKey} IS NOT NULL`,
    set: {
      sources: sql`CASE WHEN EXISTS (
          SELECT 1 FROM jsonb_array_elements(${notifications.sources}) AS s
          WHERE s->>'ruleKey' = ${input.ruleKey})
        THEN ${notifications.sources}
        ELSE ${notifications.sources} || ${JSON.stringify([source])}::jsonb END`,
      title: sql`CASE WHEN ${input.priority} > ${notifications.priority}
          AND ${notifications.readAt} IS NULL AND ${notifications.emailState} = 'pending'
        THEN ${input.title} ELSE ${notifications.title} END`,
      body: sql`CASE WHEN ${input.priority} > ${notifications.priority}
          AND ${notifications.readAt} IS NULL AND ${notifications.emailState} = 'pending'
        THEN ${input.body} ELSE ${notifications.body} END`,
      ruleKey: sql`CASE WHEN ${input.priority} > ${notifications.priority}
          AND ${notifications.readAt} IS NULL AND ${notifications.emailState} = 'pending'
        THEN ${input.ruleKey} ELSE ${notifications.ruleKey} END`,
      priority: sql`CASE WHEN ${input.priority} > ${notifications.priority}
          AND ${notifications.readAt} IS NULL AND ${notifications.emailState} = 'pending'
        THEN ${input.priority} ELSE ${notifications.priority} END`,
      payload: sql`CASE WHEN ${input.priority} > ${notifications.priority}
          AND ${notifications.readAt} IS NULL AND ${notifications.emailState} = 'pending'
        THEN ${payloadReplacement} ELSE ${notifications.payload} END`,
    },
  }).returning({ id: notifications.id });
  return rows[0];
}
