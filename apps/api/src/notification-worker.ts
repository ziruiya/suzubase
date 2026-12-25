import nodemailer from 'nodemailer';
import { NotFoundException } from '@nestjs/common';
import { and, eq, isNull, mailSendFailures, notifications, or, outbox, recordEvents, records, sql, tenantMailConfigs, tenantMembers, tenants, users,
  withTenantTransaction, type TenantContext } from '@suzubase/db';
import { decryptWebhookSecret } from './automation-webhook';
import { AppSchemaService } from './app-schema';
import { FeatureGateService } from './feature-gates';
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

// B2-C X-M1-P: the platform sender runs in Relay mode only -- tenants
// never relay through their own servers on this path (a tenant's own
// SMTP is X-M1-S, a separate frozen item). The platform operator
// declares the From domains authorized for the relay in
// MAIL_AUTHORIZED_FROM_DOMAINS after confirming SPF / DKIM / DMARC
// alignment for them (docs/system-mail.md); when the allowlist is set
// and the configured From domain is not on it, no sender is built and
// the worker logs the misconfiguration instead of sending mail that
// would fail authentication downstream.
export function platformMailConfig() {
  const { SMTP_HOST, SMTP_FROM } = process.env;
  const port = Number(process.env.SMTP_PORT ?? '587');
  const authorizedDomains = (process.env.MAIL_AUTHORIZED_FROM_DOMAINS ?? '')
    .split(',').map((domain) => domain.trim().toLowerCase()).filter(Boolean);
  let fromDomain: string | undefined;
  if (SMTP_FROM) {
    const match = /@([^@>\s]+)>?$/.exec(SMTP_FROM.trim());
    fromDomain = match?.[1]?.toLowerCase();
  }
  const relayAuthorized = authorizedDomains.length === 0 ? null
    : Boolean(fromDomain && authorizedDomains.includes(fromDomain));
  return {
    mode: 'platform-relay' as const,
    host: SMTP_HOST ?? null,
    port: SMTP_HOST ? port : null,
    from: SMTP_FROM ?? null,
    fromDomain: fromDomain ?? null,
    relayAuthorized,
  };
}

export function smtpSender() {
  const { SMTP_HOST, SMTP_FROM, SMTP_USER, SMTP_PASSWORD } = process.env;
  if (!SMTP_HOST || !SMTP_FROM) return undefined;
  const config = platformMailConfig();
  if (config.relayAuthorized === false) {
    throw new Error(`Platform relay is not authorized for sender domain ${config.fromDomain ?? '(unknown)'}`);
  }
  const port = config.port!;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SMTP_PORT');
  const secure = port === 465;
  const transport = nodemailer.createTransport({
    host: SMTP_HOST, port, secure, requireTLS: !secure,
    ...(SMTP_USER && { auth: { user: SMTP_USER, pass: SMTP_PASSWORD ?? '' } }),
    connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000,
    disableFileAccess: true, disableUrlAccess: true,
  });
  const send = (email: string, deliveryId: string, content?: NotificationEmailContent) => transport.sendMail({
    from: SMTP_FROM, to: email,
    subject: content?.subject ?? 'SuzuBase notification',
    text: content?.text ?? 'Open SuzuBase to view your notification.',
    ...(content?.html ? { html: content.html } : {}),
    // R6 L4/L8: the message id is bound to the merged notification row, so
    // mail retries of one logical notification can never duplicate a send.
    messageId: '<' + deliveryId + '@suzubase.local>',
  });
  // B2-C X-M1-P: the send-failure history names the sending server; the
  // worker reads it off the sender instead of re-reading configuration.
  return Object.assign(send, { server: `${SMTP_HOST}:${port}`, from: SMTP_FROM });
}

// ---------------------------------------------------------------------------
// X-M1-S: tenant-custom SMTP. A tenant may replace the platform relay
// with its own SMTP server; the settings surface is aligned
// field-by-field with the official system-mail matrix (sender address,
// host, port + encryption, auth toggle, account name, password, test
// mail -- U09-SMTP-MATRIX-EVIDENCE-20261211). The password is stored
// only as ciphertext of the platform credential channel (the AES-256-GCM
// gcm1 format shared with webhook secrets) and never leaves the API.
// ---------------------------------------------------------------------------
export type SmtpEncryption = 'plain' | 'ssl' | 'starttls';

export interface TenantSmtpSettings {
  fromAddress: string;
  host: string;
  port: number;
  encryption: SmtpEncryption;
  authEnabled: boolean;
  authUser?: string;
  password?: string;
}

// SuzuBase extension: the official matrix auto-fills a customary port
// per encryption choice but does not print the numbers; these presets
// are applied when a tenant picks an encryption mode without naming a
// port (an explicit port always wins).
export const SMTP_ENCRYPTION_PORTS: Record<SmtpEncryption, number> = {
  plain: 25, ssl: 465, starttls: 587,
};

// Sender-domain guard, the SuzuBase counterpart of the official rule
// that the system mail address must not use a platform domain: a
// tenant's From domain must not be (or sit under) a platform-reserved
// domain -- the operator-listed MAIL_RESERVED_FROM_DOMAINS, the
// platform relay's own From domain, and the internal suzubase.local
// domain used for message ids.
export function reservedFromDomains(): string[] {
  const listed = (process.env.MAIL_RESERVED_FROM_DOMAINS ?? '')
    .split(',').map((domain) => domain.trim().toLowerCase()).filter(Boolean);
  const platform = platformMailConfig().fromDomain;
  return [...new Set([...listed, ...(platform ? [platform] : []), 'suzubase.local'])];
}

export function isReservedFromDomain(domain: string): boolean {
  const candidate = domain.trim().toLowerCase();
  return reservedFromDomains().some((reserved) => candidate === reserved || candidate.endsWith(`.${reserved}`));
}

export function tenantSmtpTransport(settings: TenantSmtpSettings, tls?: { rejectUnauthorized?: boolean }) {
  const secure = settings.encryption === 'ssl';
  return nodemailer.createTransport({
    host: settings.host, port: settings.port, secure,
    requireTLS: settings.encryption === 'starttls',
    ...(settings.authEnabled && settings.authUser
      ? { auth: { user: settings.authUser, pass: settings.password ?? '' } } : {}),
    connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000,
    disableFileAccess: true, disableUrlAccess: true,
    ...(tls ? { tls } : {}),
  });
}

export function tenantSmtpSender(settings: TenantSmtpSettings, tls?: { rejectUnauthorized?: boolean }) {
  const transport = tenantSmtpTransport(settings, tls);
  const send = (email: string, deliveryId: string, content?: NotificationEmailContent) => transport.sendMail({
    from: settings.fromAddress, to: email,
    subject: content?.subject ?? 'SuzuBase notification',
    text: content?.text ?? 'Open SuzuBase to view your notification.',
    ...(content?.html ? { html: content.html } : {}),
    messageId: '<' + deliveryId + '@suzubase.local>',
  });
  return Object.assign(send, { server: `${settings.host}:${settings.port}`, from: settings.fromAddress });
}

// Per-tenant sender resolution for the worker: tenants in tenant-smtp
// mode send through their own server; everyone else uses the platform
// fallback. A tenant that chose its own server but whose configuration
// is incomplete or undecryptable gets NO sender (its mail stays
// pending) -- silently falling back to the platform relay would send
// the tenant's mail from the wrong identity.
export async function resolveTenantSender(
  context: TenantContext,
  fallback: ReturnType<typeof smtpSender>,
): Promise<ReturnType<typeof smtpSender>> {
  const [row] = await withTenantTransaction(context, async (tx) => tx.select()
    .from(tenantMailConfigs).where(eq(tenantMailConfigs.tenantId, context.tenantId)));
  if (!row || row.mode !== 'tenant-smtp') return fallback;
  try {
    if (!row.fromAddress || !row.host || !row.port || !row.encryption) {
      throw new Error('tenant SMTP configuration is incomplete');
    }
    const password = row.authEnabled
      ? (row.passwordCiphertext ? decryptWebhookSecret(row.passwordCiphertext) : undefined)
      : undefined;
    if (row.authEnabled && !password) throw new Error('tenant SMTP password cannot be decrypted');
    return tenantSmtpSender({
      fromAddress: row.fromAddress, host: row.host, port: row.port,
      encryption: row.encryption as SmtpEncryption, authEnabled: row.authEnabled,
      authUser: row.authUser ?? undefined, password,
    });
  } catch (error) {
    console.error('Tenant SMTP sender unavailable; notification mail stays pending', {
      tenantId: context.tenantId, error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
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
    const isConnectorExpiry = row.sourceType === 'SYSTEM';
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
