import { ForbiddenException, Injectable } from '@nestjs/common';
import {
  and, eq, isNull, tenantClientCaAnchors, tenantMembers, tenantSecureAccessConfigs, userDeviceCertificates,
  withTenantTransaction, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { clientIp, isTrustedProxyPeer } from './client-ip';
import { cidrContains, parseIpLiteral, SYSTEM_PRINCIPAL_ID } from './ip-policy';

// Batch2-A seg3 X-S1: client certificates (Secure Access).
//
// Frozen architecture (XS1 network-boundary / CA section): separate human
// and machine ingress hostnames, admission on the human ingress by
// "trusted IP OR valid device certificate", principal classification, and
// NO all-path mTLS. TLS itself is terminated by the trusted reverse proxy
// (deploy/caddy/): it verifies a presented client certificate against the
// tenant's trust anchors during the handshake (client_auth
// verify_if_given) and injects the certificate's SHA-256 fingerprint in
// one header. This module is the application-layer dynamic check behind
// it -- see docs/secure-access.md for the Header contract and the
// path / authentication-type classification.
//
// The platform never holds a tenant CA private key: only the CA's public
// certificate (trust anchor) and each device certificate's public material.

/** Header injected by the trusted proxy (lower-case, as Node exposes it). */
export const CLIENT_CERT_FINGERPRINT_HEADER = 'x-suzubase-client-cert-fingerprint';
/**
 * What the proxy injects when NO client certificate was presented: Caddy's
 * {http.request.tls.client.fingerprint} placeholder then renders the
 * SHA-256 of empty input, not an empty string (driver M-2/M-3 prototype
 * measurement). Header contract: this value means "no certificate"; it is
 * never looked up.
 */
export const NO_CLIENT_CERT_FINGERPRINT = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
export const HARD_CERTIFICATE_LIMIT = 20;
export const DEFAULT_CERTIFICATE_LIMIT = 5;
export const DEFAULT_VALIDITY_DAYS = 365;
export const MAX_ACTIVE_ANCHORS = 2;
/** last_used_at is written at most once per this interval per certificate. */
export const LAST_USED_THROTTLE_MS = 5 * 60_000;

export const SECURE_ACCESS_DENIED = 'secure_access_denied';
export const CERTIFICATE_PRINCIPAL_MISMATCH = 'certificate_principal_mismatch';
export const SESSION_ON_MACHINE_HOST = 'session_not_allowed_on_machine_host';

export type RequestLike = { ip?: string; headers: Record<string, string | string[] | undefined> };
type Presented = { kind: 'none' } | { kind: 'invalid' } | { kind: 'fingerprint'; value: string };

/**
 * The client-certificate fingerprint as the trusted proxy injected it.
 * Only a direct peer inside TRUSTED_PROXY_IPS (client-ip.ts) is believed;
 * the same header arriving from any other peer is ignored entirely.
 */
export function presentedCertificate(request: RequestLike): Presented {
  if (!isTrustedProxyPeer(request)) return { kind: 'none' };
  const raw = request.headers[CLIENT_CERT_FINGERPRINT_HEADER];
  if (raw === undefined || raw === '') return { kind: 'none' };
  if (typeof raw !== 'string') return { kind: 'invalid' }; // repeated header: never guess
  const value = raw.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(value)) return { kind: 'invalid' };
  if (value === NO_CLIENT_CERT_FINGERPRINT) return { kind: 'none' };
  return { kind: 'fingerprint', value };
}

/** Machine-ingress hostnames (platform configuration SUZUBASE_MACHINE_HOSTS, comma-separated). */
export function machineHosts(): Set<string> {
  return new Set((process.env.SUZUBASE_MACHINE_HOSTS ?? '').split(',')
    .map((entry) => entry.trim().toLowerCase()).filter(Boolean));
}

export function requestHost(request: RequestLike): string | undefined {
  const raw = request.headers.host;
  if (typeof raw !== 'string' || !raw) return undefined;
  const host = raw.trim().toLowerCase();
  if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1) || undefined;
  return host.replace(/:\d+$/, '').replace(/\.$/, '');
}

/** Browser sessions are refused on the machine ingress (no hostname-swap bypass). */
export function isMachineHost(request: RequestLike): boolean {
  const host = requestHost(request);
  return host !== undefined && machineHosts().has(host);
}

export function refuseSessionOnMachineHost(request: RequestLike): void {
  if (isMachineHost(request)) {
    throw new ForbiddenException({ code: SESSION_ON_MACHINE_HOST, message: 'Browser sessions are not accepted on the machine endpoint' });
  }
}

export type Admission =
  | { allowed: true; via: 'off' | 'trusted_ip' | 'certificate'; certificateId?: string }
  | { allowed: false; code: typeof SECURE_ACCESS_DENIED | typeof CERTIFICATE_PRINCIPAL_MISMATCH; reason: string };

export type ConfigRow = typeof tenantSecureAccessConfigs.$inferSelect;
export type Policy = Pick<ConfigRow, 'mode' | 'trustedCidrs'>;

const systemContext = (tenantId: string): TenantContext => ({ tenantId, userId: SYSTEM_PRINCIPAL_ID });

export async function configFor(tx: TenantTransaction, tenantId: string): Promise<ConfigRow | undefined> {
  const [row] = await tx.select().from(tenantSecureAccessConfigs).where(eq(tenantSecureAccessConfigs.tenantId, tenantId));
  return row;
}

export function ipTrusted(cidrs: readonly string[], ip: string): boolean {
  const parsed = parseIpLiteral(ip);
  return parsed !== null && cidrs.some((cidr) => cidrContains(cidr, parsed));
}

/**
 * The certificate branch. A presented fingerprint passes only when it is a
 * registered, unrevoked, unexpired device certificate OF THIS TENANT, its
 * trust anchor is active and unexpired, its owner is an enabled member, and
 * -- once the principal is known -- the owner IS that principal.
 */
async function certificateBranch(
  tx: TenantTransaction, tenantId: string, request: RequestLike, principalUserId: string | null,
): Promise<Admission> {
  const presented = presentedCertificate(request);
  if (presented.kind === 'none') return { allowed: false, code: SECURE_ACCESS_DENIED, reason: 'no_certificate' };
  if (presented.kind === 'invalid') return { allowed: false, code: SECURE_ACCESS_DENIED, reason: 'malformed_certificate_header' };
  const [row] = await tx.select({
    id: userDeviceCertificates.id, userId: userDeviceCertificates.userId, revokedAt: userDeviceCertificates.revokedAt,
    expiresAt: userDeviceCertificates.expiresAt, notBefore: userDeviceCertificates.notBefore,
    lastUsedAt: userDeviceCertificates.lastUsedAt, anchorStatus: tenantClientCaAnchors.status,
    anchorNotAfter: tenantClientCaAnchors.notAfter, disabledAt: tenantMembers.disabledAt,
  }).from(userDeviceCertificates)
    .innerJoin(tenantClientCaAnchors, and(eq(tenantClientCaAnchors.tenantId, userDeviceCertificates.tenantId),
      eq(tenantClientCaAnchors.id, userDeviceCertificates.anchorId)))
    .innerJoin(tenantMembers, and(eq(tenantMembers.tenantId, userDeviceCertificates.tenantId),
      eq(tenantMembers.userId, userDeviceCertificates.userId)))
    .where(and(eq(userDeviceCertificates.tenantId, tenantId), eq(userDeviceCertificates.fingerprintSha256, presented.value)));
  const now = Date.now();
  if (!row) return { allowed: false, code: SECURE_ACCESS_DENIED, reason: 'unknown_certificate' };
  if (row.revokedAt) return { allowed: false, code: SECURE_ACCESS_DENIED, reason: 'certificate_revoked' };
  if (Date.parse(row.expiresAt) <= now || Date.parse(row.notBefore) > now) {
    return { allowed: false, code: SECURE_ACCESS_DENIED, reason: 'certificate_expired' };
  }
  if (row.anchorStatus !== 'active' || Date.parse(row.anchorNotAfter) <= now) {
    return { allowed: false, code: SECURE_ACCESS_DENIED, reason: 'anchor_inactive' };
  }
  if (row.disabledAt) return { allowed: false, code: SECURE_ACCESS_DENIED, reason: 'member_disabled' };
  if (principalUserId !== null && row.userId !== principalUserId) {
    return { allowed: false, code: CERTIFICATE_PRINCIPAL_MISMATCH, reason: 'principal_mismatch' };
  }
  // Throttled bookkeeping: at most one write per certificate per interval.
  if (!row.lastUsedAt || now - Date.parse(row.lastUsedAt) >= LAST_USED_THROTTLE_MS) {
    await tx.update(userDeviceCertificates).set({ lastUsedAt: new Date(now).toISOString() })
      .where(and(eq(userDeviceCertificates.tenantId, tenantId), eq(userDeviceCertificates.id, row.id)));
  }
  return { allowed: true, via: 'certificate', certificateId: row.id };
}

export async function evaluate(
  tx: TenantTransaction, tenantId: string, policy: Policy | undefined, request: RequestLike, principalUserId: string | null,
): Promise<Admission> {
  if (!policy || policy.mode === 'off') return { allowed: true, via: 'off' };
  if (ipTrusted(policy.trustedCidrs, clientIp(request))) return { allowed: true, via: 'trusted_ip' };
  return certificateBranch(tx, tenantId, request, principalUserId);
}

@Injectable()
export class SecureAccessService {
  /**
   * Human-path admission for a tenant. principalUserId is the signed-in
   * principal when known (session requests, SAML exchange, password login
   * after credentials) and null before identification (SAML login / ACS),
   * where any valid device certificate of the tenant is enough to proceed.
   * Strictly fail-closed: any error (database unavailable, query failure)
   * denies.
   */
  async admit(tenantId: string, request: RequestLike, principalUserId: string | null): Promise<Admission> {
    try {
      return await withTenantTransaction(systemContext(tenantId), async (tx) =>
        evaluate(tx, tenantId, await configFor(tx, tenantId), request, principalUserId));
    } catch {
      return { allowed: false, code: SECURE_ACCESS_DENIED, reason: 'validation_error' };
    }
  }

  /** admit(), throwing the human-path 403 on refusal. */
  async enforce(tenantId: string, request: RequestLike, principalUserId: string | null): Promise<void> {
    const admission = await this.admit(tenantId, request, principalUserId);
    if (!admission.allowed) throw secureAccessRefusal(admission);
  }
}

export function secureAccessRefusal(admission: Extract<Admission, { allowed: false }>) {
  return new ForbiddenException({
    code: admission.code,
    message: admission.code === CERTIFICATE_PRINCIPAL_MISMATCH
      ? 'The client certificate does not belong to the signed-in user' : 'Access denied',
  });
}

/**
 * U-15 linkage (seg1 disable): every still-valid certificate of a disabled
 * member is revoked in the disabling transaction. The dynamic check also
 * refuses certificates of disabled members, so this makes the state
 * explicit and permanent (re-enabling never revives a certificate).
 */
export async function revokeMemberCertificates(tx: TenantTransaction, context: TenantContext, userId: string): Promise<number> {
  const revoked = await tx.update(userDeviceCertificates)
    .set({ revokedAt: new Date().toISOString(), revokedBy: context.userId, revokeReason: 'member_disabled' })
    .where(and(eq(userDeviceCertificates.tenantId, context.tenantId), eq(userDeviceCertificates.userId, userId),
      isNull(userDeviceCertificates.revokedAt)))
    .returning({ id: userDeviceCertificates.id });
  return revoked.length;
}
