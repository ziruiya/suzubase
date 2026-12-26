import { NotFoundException } from '@nestjs/common';
import { and, eq, isNull, mailSendFailures, notifications, or, outbox, recordEvents, records, sql, tenantMembers, tenants, users,
  withTenantTransaction, type TenantContext } from '@suzubase/db';
import { smtpSender, type NotificationEmailContent } from './mail-sender';
import { AppSchemaService } from './app-schema';
import { FeatureGateService } from './feature-gates';
import { AuthorizationService } from './authorization';
import { mergeNotification } from './notification-merge';

// CORE-B8: the sender factories and resolution moved to the leaf
// module mail-sender.ts (import-cycle break); re-exported here so
// every existing importer (worker, tenant-admin, mail-sharing, tests)
// keeps its surface.
export {
  platformMailConfig, smtpSender, tenantSmtpTransport, tenantSmtpSender, resolveTenantSender,
  reservedFromDomains, isReservedFromDomain, SMTP_ENCRYPTION_PORTS,
  type NotificationEmailContent, type SmtpEncryption, type TenantSmtpSettings,
} from './mail-sender';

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

const auth = new AuthorizationService();
const schema = new AppSchemaService(auth, new FeatureGateService());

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
      ruleKey: notifications.ruleKey, eventType: notifications.eventType,
      payload: notifications.payload,
      emailEnabled: tenantMembers.notificationEmailEnabled, emailScope: tenantMembers.notificationEmailScope,
      emailFormat: tenantMembers.notificationEmailFormat, tenantEmailDisabled: tenants.notificationEmailDisabled,
    }).from(notifications).innerJoin(users, and(eq(users.tenantId, notifications.tenantId), eq(users.id, notifications.userId)))
      .innerJoin(tenantMembers, and(eq(tenantMembers.tenantId, notifications.tenantId),
        eq(tenantMembers.userId, notifications.userId)))
      .innerJoin(tenants, eq(tenants.id, notifications.tenantId))
      .where(and(eq(notifications.tenantId, context.tenantId),
        // RECORD mail, plus the single SYSTEM class that carries mail:
        // the J5-2 Q9 connector authorization-expiry notice. Every
        // other SYSTEM row stays center-only, as before.
        or(eq(notifications.sourceType, 'RECORD'),
          and(eq(notifications.sourceType, 'SYSTEM'),
            eq(notifications.ruleKey, 'CONNECTOR_AUTHORIZATION_EXPIRED'))),
        eq(notifications.emailState, 'pending'),
        sql`${notifications.emailNextAt} <= clock_timestamp()`))
      .orderBy(notifications.emailNextAt, notifications.id).limit(1).for('update', { of: notifications, skipLocked: true });
    if (!row) return false;
    const scope = and(eq(notifications.tenantId, context.tenantId), eq(notifications.id, row.id));
    const skip = () => tx.update(notifications).set({ emailState: 'skipped' }).where(scope);
    // J5-2 Q9: the connector authorization-expiry notice is the one
    // SYSTEM class that reaches this worker (see the selection above).
    // It carries no app or record content, so the send-time
    // authorization re-check below does not apply to it; its gates are
    // the tenant-wide kill switch and the member's own mail switch
    // (the direct-only scope preference governs record mail and does
    // not suppress administrator operational alerts).
    //
    // F-2 (J5-3, defense in depth from the J5-2 review): the SYSTEM
    // exemption is bound to the FULL identity of the genuine notice --
    // rule key AND event type AND a payload carrying the connection id
    // the notice is about. The selection above filters on ruleKey
    // alone, so a forged SYSTEM row that merely reuses the rule key
    // (wrong event type, or a payload without a connectionId) must not
    // inherit the exemption: it falls through to the ordinary path,
    // which skips it for lack of an app. Only rows the connector
    // module itself mints (notifyConnectionExpired) satisfy all three.
    const expiryPayload = row.payload as { connectionId?: unknown } | null;
    const isConnectorExpiry = row.sourceType === 'SYSTEM'
      && row.ruleKey === 'CONNECTOR_AUTHORIZATION_EXPIRED'
      && row.eventType === 'CONNECTOR_AUTHORIZATION_EXPIRED'
      && typeof expiryPayload?.connectionId === 'string'
      && expiryPayload.connectionId.length > 0;
    if (!isConnectorExpiry && !row.appId) {
      await skip();
      return true;
    }
    // R6 L4: tenant-wide kill switch and personal preferences gate the send.
    if (row.tenantEmailDisabled || !row.emailEnabled ||
      (!isConnectorExpiry && row.emailScope === 'direct' && !(row.purpose && DIRECT_PURPOSES.has(row.purpose)))) {
      await skip();
      return true;
    }
    let blocked = false;
    if (!isConnectorExpiry) {
      const recipient = { tenantId: context.tenantId, userId: row.userId };
      const grant = await schema.access(tx, recipient, row.appId as string, 'view').catch((error: unknown) => {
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
      if (row.recordId) {
        const [visible] = await tx.select({ id: records.id }).from(records).where(and(
          eq(records.tenantId, context.tenantId), eq(records.appId, row.appId as string), eq(records.id, row.recordId), isNull(records.deletedAt),
          auth.recordScope(grant.access, 'view')));
        const templateFieldIds = (row.payload as { templateFieldIds?: string[] } | null)?.templateFieldIds ?? [];
        blocked = !visible || templateFieldIds.some((fieldId) =>
          !grant.access.types.has(fieldId) || !auth.fieldDecision(grant.access, fieldId, 'view').allowed);
      }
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
      } catch (error) {
        // B2-C X-M1-P: every failed attempt lands in the tenant's send
        // failure history (recipient, time, server, error) in the same
        // transaction as the retry bookkeeping.
        await tx.insert(mailSendFailures).values({
          tenantId: context.tenantId, notificationId: row.id, recipient: row.email,
          server: (send as { server?: string }).server ?? 'unknown',
          error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
        });
        await tx.update(notifications).set({
          emailState: attempts >= 5 ? 'failed' : 'pending', emailAttempts: attempts,
          emailNextAt: sql`clock_timestamp() + (${2 ** attempts} * interval '1 minute')`,
        }).where(scope);
      }
    }
    return true;
  });
}
