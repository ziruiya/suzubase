import { randomUUID } from 'node:crypto';
import {
  and, eq, isNull, notifications, tenantMembers, tenantSamlConfigs, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { cidrContains, parseIpLiteral } from './ip-policy';
import { writeTenantAudit } from './tenant-audit';

// Batch2-A W3: password-login policy under SAML (enforce_saml_only) and
// the break-glass emergency administrator. Kept apart from saml.ts so the
// password login (identity.ts) can use it without an import cycle.

export type SamlConfigRow = typeof tenantSamlConfigs.$inferSelect;
type MemberRow = typeof tenantMembers.$inferSelect;

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
/** Absolute https URL (plain http only for loopback development hosts). */
export function acceptableUrl(raw: string): URL | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.username || url.password) return null;
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && loopbackHosts.has(url.hostname)) return url;
  return null;
}

/** Public origin the service lives at (tenant setting, else platform
 * setting). Never the request Host. (Moved here from saml.ts in CORE-B8
 * so the password-reset mail in identity.ts can resolve the same base
 * without an import cycle; saml.ts re-exports it.) */
export function publicBase(config: Pick<SamlConfigRow, 'publicBaseUrl'> | undefined): string | undefined {
  const raw = config?.publicBaseUrl ?? process.env.SUZUBASE_PUBLIC_BASE_URL;
  if (!raw) return undefined;
  const url = acceptableUrl(raw);
  if (!url || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) return undefined;
  return url.origin;
}

export async function samlConfigFor(tx: TenantTransaction, tenantId: string): Promise<SamlConfigRow | undefined> {
  const [config] = await tx.select().from(tenantSamlConfigs).where(eq(tenantSamlConfigs.tenantId, tenantId));
  return config;
}

/**
 * What a correct password may do for this member.
 * - break_glass: the member is the dedicated local emergency administrator.
 *   Its rules (local TOTP mandatory, source network allow-list, high-priority
 *   audit + security-contact notification) apply whether or not SAML is
 *   enforced: they belong to the account, not to the enforcement switch.
 * - saml_enforced: enforce_saml_only is on and the member is an ordinary
 *   user or ordinary administrator. Password login is refused. There is no
 *   automatic fallback when the IdP is unavailable.
 * - allow: everything else (SAML not enforced; guests, who are not
 *   ordinary users/administrators of the tenant directory and are never
 *   mapped from the IdP).
 */
export function passwordGate(config: SamlConfigRow | undefined, member: MemberRow):
  'allow' | 'saml_enforced' | 'break_glass' {
  if (member.breakGlass) return 'break_glass';
  if (config?.enabled && config.enforceSamlOnly && member.memberKind === 'member') return 'saml_enforced';
  return 'allow';
}

/** Strict source-network check: an empty or missing allow-list admits nobody. */
export function breakGlassSourceAllowed(config: SamlConfigRow | undefined, ip: string): boolean {
  const parsed = parseIpLiteral(ip);
  if (!parsed || !config) return false;
  return config.breakGlassAllowedCidrs.some((cidr) => cidrContains(cidr, parsed));
}

/**
 * Every use of a break-glass account (success or failure) writes a
 * high-priority tenant audit row and notifies the tenant security contact
 * (tenant_saml_configs.security_contact_user_id; when unset, every enabled
 * tenant administrator) through the existing in-app notification facility.
 * Runs in the caller's transaction.
 */
export async function recordBreakGlassUse(tx: TenantTransaction, identity: TenantContext,
  outcome: 'succeeded' | 'failed', detail: { ip: string; reason?: string }) {
  await writeTenantAudit(tx, identity, `auth.break_glass.login_${outcome}`, 'user', identity.userId,
    { priority: 'high', ip: detail.ip, ...(detail.reason && { reason: detail.reason }) });
  const config = await samlConfigFor(tx, identity.tenantId);
  const recipients = config?.securityContactUserId
    ? [{ userId: config.securityContactUserId }]
    : await tx.select({ userId: tenantMembers.userId }).from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, identity.tenantId), eq(tenantMembers.isAdmin, true), isNull(tenantMembers.disabledAt),
    ));
  const eventId = randomUUID();
  const eventType = outcome === 'succeeded' ? 'BREAK_GLASS_LOGIN_SUCCEEDED' : 'BREAK_GLASS_LOGIN_FAILED';
  for (const { userId } of recipients) {
    await tx.insert(notifications).values({
      tenantId: identity.tenantId, userId, sourceType: 'SYSTEM', ruleKey: 'system:' + eventType,
      title: outcome === 'succeeded' ? 'Break-glass administrator signed in' : 'Break-glass administrator sign-in failed',
      body: `The emergency administrator account was used (${outcome}) from ${detail.ip}. Review the tenant audit trail.`,
      sourceEventId: eventId, dedupKey: `break-glass:${eventId}`, eventType, targetRole: 'TENANT_SECURITY',
      payload: { userId: identity.userId, ip: detail.ip, outcome, ...(detail.reason && { reason: detail.reason }) },
      priority: 3, emailState: 'skipped',
    }).onConflictDoNothing();
  }
}
