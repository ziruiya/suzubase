import nodemailer from 'nodemailer';
import { eq, tenantMailConfigs, withTenantTransaction, type TenantContext } from '@suzubase/db';
import { decryptWebhookSecret } from './automation-webhook';

// Mail sender factories and per-tenant sender resolution. Moved out of
// notification-worker.ts in CORE-B8: the worker module also wires the
// schema/authorization services, so importing it from identity.ts (for
// the password-reset mail) closed a module cycle
// (identity -> notification-worker -> app-schema -> feature-gates ->
// identity) that left AuthenticatedTenant undefined at load time. This
// module is a leaf (db + nodemailer + the webhook-secret codec only);
// notification-worker.ts re-exports everything below so existing
// importers keep their surface.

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
