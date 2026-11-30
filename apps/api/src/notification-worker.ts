import nodemailer from 'nodemailer';
import { NotFoundException } from '@nestjs/common';
import { and, eq, isNull, notifications, outbox, recordEvents, records, sql, tenantMembers, tenants, users,
  withTenantTransaction, type TenantContext } from '@suzubase/db';
import { AppSchemaService } from './app-schema';
import { AuthorizationService } from './authorization';
import { mergeNotification } from './notification-merge';

export async function deliverNotifications(context: TenantContext, emailEnabled: boolean) {
  // R6 6A P1-03-R1: rows are inserted 'pending' regardless of the
  // emailEnabled flag (kept for caller compatibility). Whether mail is
  // actually sent is decided exclusively by deliverNotificationEmail at
  // send time; when no sender is configured the rows simply stay
  // 'pending' and content remains replaceable by late higher-priority
  // sources, exactly as the merge contract requires.
  void emailEnabled;
  return withTenantTransaction(context, async (tx) => {
    const queue = await tx.select({
      appId: outbox.appId, eventId: outbox.eventId, deliveries: outbox.notifications, recordId: recordEvents.recordId,
    }).from(outbox).innerJoin(recordEvents, and(eq(recordEvents.tenantId, outbox.tenantId),
      eq(recordEvents.appId, outbox.appId), eq(recordEvents.eventId, outbox.eventId)))
      .where(and(eq(outbox.tenantId, context.tenantId), isNull(outbox.processedAt)))
      .orderBy(outbox.createdAt, outbox.eventId).limit(250).for('update', { of: outbox, skipLocked: true });
    let inserted = 0;
    for (const { appId, eventId, recordId, deliveries } of queue) {
      for (const delivery of deliveries) {
        // R6 L8: planner deliveries land through the single merge point.
        // Deliveries written before R6 (no purpose) fall back to their
        // ruleKey class so an in-flight outbox row still merges sanely.
        const purpose = delivery.purpose ?? (delivery.ruleKey === 'mention' ? 'mention' : 'record-event');
        const before = await tx.select({ id: notifications.id }).from(notifications)
          .where(and(eq(notifications.tenantId, context.tenantId),
            eq(notifications.mergeKey, `v1:${delivery.userId}:event:${eventId}:${purpose}`)));
        await mergeNotification(tx, {
          tenantId: context.tenantId, userId: delivery.userId, appId, recordId, eventId,
          ruleKey: delivery.ruleKey, title: delivery.title, body: delivery.body,
          payload: delivery.payload ?? null,
          logicalEvent: `event:${eventId}`, purpose,
          priority: delivery.priority ?? 2,
          sourceKind: delivery.sourceKind ?? 'condition',
          emailState: 'pending',
        });
        if (!before.length) inserted += 1;
      }
      await tx.update(outbox).set({ processedAt: sql`clock_timestamp()` }).where(and(
        eq(outbox.tenantId, context.tenantId), eq(outbox.appId, appId), eq(outbox.eventId, eventId),
      ));
    }
    return { processed: queue.length, inserted };
  });
}

export interface NotificationEmailContent {
  subject: string;
  text: string;
  html?: string;
}

export function smtpSender() {
  const { SMTP_HOST, SMTP_FROM, SMTP_USER, SMTP_PASSWORD } = process.env;
  if (!SMTP_HOST || !SMTP_FROM) return undefined;
  const port = Number(process.env.SMTP_PORT ?? '587');
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SMTP_PORT');
  const secure = port === 465;
  const transport = nodemailer.createTransport({
    host: SMTP_HOST, port, secure, requireTLS: !secure,
    ...(SMTP_USER && { auth: { user: SMTP_USER, pass: SMTP_PASSWORD ?? '' } }),
    connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000,
    disableFileAccess: true, disableUrlAccess: true,
  });
  return (email: string, deliveryId: string, content?: NotificationEmailContent) => transport.sendMail({
    from: SMTP_FROM, to: email,
    subject: content?.subject ?? 'SuzuBase notification',
    text: content?.text ?? 'Open SuzuBase to view your notification.',
    ...(content?.html ? { html: content.html } : {}),
    // R6 L4/L8: the message id is bound to the merged notification row, so
    // mail retries of one logical notification can never duplicate a send.
    messageId: '<' + deliveryId + '@suzubase.local>',
  });
}

const auth = new AuthorizationService();
const schema = new AppSchemaService(auth);

function escapeHtml(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Purposes that count as "direct" for the personal email scope (L4):
 * being mentioned, or a workflow step landing on the user. */
const DIRECT_PURPOSES = new Set(['mention', 'workflow-action']);

export async function deliverNotificationEmail(context: TenantContext, send: NonNullable<ReturnType<typeof smtpSender>>) {
  return withTenantTransaction(context, async (tx) => {
    const [row] = await tx.select({
      id: notifications.id, sourceType: notifications.sourceType, userId: notifications.userId, appId: notifications.appId,
      recordId: notifications.recordId, attempts: notifications.emailAttempts, email: users.email,
      title: notifications.title, body: notifications.body, purpose: notifications.purpose,
      payload: notifications.payload,
      emailEnabled: tenantMembers.notificationEmailEnabled, emailScope: tenantMembers.notificationEmailScope,
      emailFormat: tenantMembers.notificationEmailFormat, tenantEmailDisabled: tenants.notificationEmailDisabled,
    }).from(notifications).innerJoin(users, and(eq(users.tenantId, notifications.tenantId), eq(users.id, notifications.userId)))
      .innerJoin(tenantMembers, and(eq(tenantMembers.tenantId, notifications.tenantId),
        eq(tenantMembers.userId, notifications.userId)))
      .innerJoin(tenants, eq(tenants.id, notifications.tenantId))
      .where(and(eq(notifications.tenantId, context.tenantId), eq(notifications.sourceType, 'RECORD'), eq(notifications.emailState, 'pending'),
        sql`${notifications.emailNextAt} <= clock_timestamp()`))
      .orderBy(notifications.emailNextAt, notifications.id).limit(1).for('update', { of: notifications, skipLocked: true });
    if (!row) return false;
    const scope = and(eq(notifications.tenantId, context.tenantId), eq(notifications.id, row.id));
    const skip = () => tx.update(notifications).set({ emailState: 'skipped' }).where(scope);
    if (row.sourceType === 'SYSTEM' || !row.appId) {
      await skip();
      return true;
    }
    // R6 L4: tenant-wide kill switch and personal preferences gate the send.
    if (row.tenantEmailDisabled || !row.emailEnabled ||
      (row.emailScope === 'direct' && !(row.purpose && DIRECT_PURPOSES.has(row.purpose)))) {
      await skip();
      return true;
    }
    const recipient = { tenantId: context.tenantId, userId: row.userId };
    const grant = await schema.access(tx, recipient, row.appId, 'view').catch((error: unknown) => {
      if (error instanceof NotFoundException) return undefined;
      throw error;
    });
    if (!grant) {
      await skip();
      return true;
    }
    // Send-time authorization re-check (GPT R6 6A P0-01): the stored body
    // embeds the values of its template fields as rendered; if the record
    // is no longer visible to the recipient, or any template field has
    // been revoked since, the email must not carry the content out.
    // App-level rows (import completion) have no record or field content:
    // the app view grant above is their gate (GPT R6 6A import ruling).
    let blocked = false;
    if (row.recordId) {
      const [visible] = await tx.select({ id: records.id }).from(records).where(and(
        eq(records.tenantId, context.tenantId), eq(records.appId, row.appId), eq(records.id, row.recordId), isNull(records.deletedAt),
        auth.recordScope(grant.access, 'view')));
      const templateFieldIds = (row.payload as { templateFieldIds?: string[] } | null)?.templateFieldIds ?? [];
      blocked = !visible || templateFieldIds.some((fieldId) =>
        !grant.access.types.has(fieldId) || !auth.fieldDecision(grant.access, fieldId, 'view').allowed);
    }
    if (blocked) await skip();
    else {
      const attempts = row.attempts + 1;
      const content: NotificationEmailContent = row.emailFormat === 'html'
        ? {
            subject: row.title,
            text: `${row.title}\n\n${row.body}`,
            html: `<h1 style="font-size:16px">${escapeHtml(row.title)}</h1>` +
              row.body.split(/\n{2,}/).map((paragraph) =>
                `<p>${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`).join(''),
          }
        : { subject: row.title, text: `${row.title}\n\n${row.body}` };
      try {
        await send(row.email, row.id, content);
        await tx.update(notifications).set({ emailState: 'sent', emailAttempts: attempts }).where(scope);
      } catch {
        await tx.update(notifications).set({
          emailState: attempts >= 5 ? 'failed' : 'pending', emailAttempts: attempts,
          emailNextAt: sql`clock_timestamp() + (${2 ** attempts} * interval '1 minute')`,
        }).where(scope);
      }
    }
    return true;
  });
}
