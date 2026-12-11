// B2-E X-W7: the unified SIEM event model (contract III). The T5 tenant
// audit trail (tenant_audit_events) is the single authoritative source;
// this module maps its rows onto the external event shape, decides which
// events a destination's filter admits, and produces the redacted
// EXTERNAL copy. The local audit row is never modified and never
// filtered: filtering and redaction apply to the external copy only.
//
// Field derivations (frozen in docs/siem-integration.md):
//   module          -- the action prefix before the first '.'
//   result          -- detail.result / detail.outcome when present, an
//                      action carrying a failure marker, else 'success'
//                      (management audit rows are written in the same
//                      transaction as the change they record, so an
//                      unmarked row is a completed action)
//   severity        -- the ordered rule table below, default 'medium'
//   source_category -- the credential kind recorded on the audit row
//                      ('session' when none), 'system' for the platform
//                      maintenance principal
//   correlation_id  -- detail.requestId / correlationId / clientRequestId
//
// Anti-recursion (frozen hard requirement): events whose action starts
// with 'siem.' are produced by the SIEM machinery itself (destination
// administration, pull reads, replays). They stay in the local audit
// trail but NEVER enter a delivery loop -- neither Push fan-out nor the
// Pull stream -- and this exclusion is not configurable.

import type { SiemDestinationFilter, SiemRedactionPolicy } from '@suzubase/db';

export const SIEM_EVENT_SCHEMA_VERSION = 1;
export const SIEM_ACTION_PREFIX = 'siem.';

export type SiemSeverity = 'low' | 'medium' | 'high' | 'critical';
export type SiemResult = 'success' | 'failure';

export interface SiemEvent {
  event_id: string;
  tenant_id: string;
  occurred_at: string;
  actor_id: string;
  actor_name: string | null;
  action: string;
  module: string;
  target_type: string | null;
  target_id: string | null;
  result: SiemResult;
  severity: SiemSeverity;
  source_category: string;
  correlation_id: string | null;
  schema_version: number;
  detail: Record<string, unknown>;
}

export interface AuditRowLike {
  id: string;
  tenantId: string;
  actorId: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  detail: Record<string, unknown>;
  createdAt: string;
}

const SYSTEM_PRINCIPALS = new Set([
  '00000000-0000-0000-0000-000000000000',
  '00000000-0000-0000-0000-0000000000a1',
]);

const CRITICAL_PATTERNS: readonly RegExp[] = [
  /break-glass/,
  /secure-access|client-ca|certificate-authority/,
  /ip-policy|ip_policy|ip-restriction/,
  /password-policy/,
  /saml.*(config|certificate|idp|metadata)/,
  /(directory-token|scim|oauth|api-token|siem).*(creat|issu|revok|rotat)/,
  /tenant.*(delet|purge)/,
];
const HIGH_PATTERNS: readonly RegExp[] = [
  /permission|role|is-admin|admin.*(grant|revok)/,
  /(deactivat|disabl|remov).*(member|user)|member.*(deactivat|disabl|remov)/,
  /audit\.export/,
  /organization.*(delet|remov|move)/,
  /governance\.(rule|exemption)/,
  /branding.*(logo|asset)/,
];
const LOW_PATTERNS: readonly RegExp[] = [
  /\.(list|view|read|get|status)$/,
  /\.listed$/,
];

export function siemSeverity(action: string): SiemSeverity {
  if (CRITICAL_PATTERNS.some((pattern) => pattern.test(action))) return 'critical';
  if (HIGH_PATTERNS.some((pattern) => pattern.test(action))) return 'high';
  if (LOW_PATTERNS.some((pattern) => pattern.test(action))) return 'low';
  return 'medium';
}

export function siemResult(action: string, detail: Record<string, unknown>): SiemResult {
  const declared = detail.result ?? detail.outcome;
  if (typeof declared === 'string') {
    if (['failure', 'failed', 'error', 'denied'].includes(declared.toLowerCase())) return 'failure';
    if (['success', 'succeeded', 'ok'].includes(declared.toLowerCase())) return 'success';
  }
  if (/(fail|denied|reject|blocked)/.test(action)) return 'failure';
  return 'success';
}

export function siemSourceCategory(actorId: string, detail: Record<string, unknown>): string {
  if (SYSTEM_PRINCIPALS.has(actorId)) return 'system';
  const credential = detail.credential as { kind?: unknown } | undefined;
  if (credential && typeof credential.kind === 'string') return credential.kind;
  if (typeof detail.source === 'string') return detail.source;
  return 'session';
}

export function siemCorrelationId(detail: Record<string, unknown>): string | null {
  for (const key of ['requestId', 'correlationId', 'clientRequestId'] as const) {
    if (typeof detail[key] === 'string' && detail[key]) return detail[key] as string;
  }
  return null;
}

export function isSiemInternalAction(action: string): boolean {
  return action.startsWith(SIEM_ACTION_PREFIX);
}

// ---------------------------------------------------------------------------
// Redaction. Secrets are dropped unconditionally (a secret must never
// leave in an external copy, whatever the tenant policy says); email /
// display-name / IP values follow the destination's policy. The walk is
// structural: plain objects and arrays are traversed, everything else is
// passed through. Token-shaped string values (our own credential
// prefixes) are dropped wherever they appear.
// ---------------------------------------------------------------------------

const SECRET_KEY = /(password|passwd|secret|token|cookie|authorization|credential|api[-_]?key|private[-_]?key|session[-_]?id|client[-_]?secret)/i;
const TOKEN_VALUE = /\b(sb1_|sbd1_|sbs1_|sbo1_|sba1_|sbcs_|sboc_)[A-Za-z0-9_-]{8,}/;
const EMAIL_KEY = /e-?mail/i;
const IP_KEY = /(^|[-_])(ip|ipaddress|clientip|remoteaddr)([-_]|$)|ip[-_]?addr/i;
const NAME_KEY = /^(display[-_]?name|actor[-_]?name)$/i;

export type RedactionMode = 'keep' | 'mask' | 'drop';
export interface EffectiveRedaction { email: RedactionMode; displayName: RedactionMode; ip: RedactionMode }

export const BASELINE_REDACTION: EffectiveRedaction = { email: 'keep', displayName: 'keep', ip: 'keep' };
export const DEFAULT_DESTINATION_REDACTION: EffectiveRedaction = { email: 'mask', displayName: 'keep', ip: 'mask' };

export function effectiveRedaction(policy: SiemRedactionPolicy | undefined): EffectiveRedaction {
  return {
    email: policy?.email ?? DEFAULT_DESTINATION_REDACTION.email,
    displayName: policy?.displayName ?? DEFAULT_DESTINATION_REDACTION.displayName,
    ip: policy?.ip ?? DEFAULT_DESTINATION_REDACTION.ip,
  };
}

export function maskEmail(value: string): string {
  const at = value.indexOf('@');
  if (at <= 0) return '***';
  return value.slice(0, 1) + '***' + value.slice(at);
}

export function maskIp(value: string): string {
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)) {
    const parts = value.split('.');
    return `${parts[0]}.${parts[1]}.*.*`;
  }
  if (value.includes(':')) return value.split(':')[0] + '::';
  return '***';
}

function applyMode(mode: RedactionMode, value: string, mask: (value: string) => string): string | undefined {
  if (mode === 'keep') return value;
  if (mode === 'drop') return undefined;
  return mask(value);
}

function redactValue(key: string, value: unknown, policy: EffectiveRedaction): unknown {
  if (typeof value === 'string') {
    if (TOKEN_VALUE.test(value)) return undefined;
    if (EMAIL_KEY.test(key)) return applyMode(policy.email, value, maskEmail);
    if (IP_KEY.test(key)) return applyMode(policy.ip, value, maskIp);
    if (NAME_KEY.test(key)) return applyMode(policy.displayName, value, (name) => (name ? name.slice(0, 1) + '***' : name));
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(key, entry, policy)).filter((entry) => entry !== undefined);
  }
  if (value && typeof value === 'object') return redactDetail(value as Record<string, unknown>, policy);
  return value;
}

export function redactDetail(detail: Record<string, unknown>, policy: EffectiveRedaction): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (SECRET_KEY.test(key)) continue;
    const redacted = redactValue(key, value, policy);
    if (redacted !== undefined) out[key] = redacted;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Event mapping + destination filter.
// ---------------------------------------------------------------------------

export function toSiemEvent(row: AuditRowLike, actorName: string | null, policy: EffectiveRedaction): SiemEvent {
  const detail = redactDetail(row.detail ?? {}, policy);
  let name = actorName;
  if (name && policy.displayName === 'mask') name = name.slice(0, 1) + '***';
  if (policy.displayName === 'drop') name = null;
  return {
    event_id: row.id,
    tenant_id: row.tenantId,
    occurred_at: row.createdAt,
    actor_id: row.actorId,
    actor_name: name,
    action: row.action,
    module: row.action.split('.')[0] ?? row.action,
    target_type: row.targetType,
    target_id: row.targetId,
    result: siemResult(row.action, row.detail ?? {}),
    severity: siemSeverity(row.action),
    source_category: siemSourceCategory(row.actorId, row.detail ?? {}),
    correlation_id: siemCorrelationId(row.detail ?? {}),
    schema_version: SIEM_EVENT_SCHEMA_VERSION,
    detail,
  };
}

// A filter list that is absent or empty admits everything on that axis.
// `actions` entries match exactly or as a dotted prefix ('oauth' admits
// 'oauth.client.created'; 'oauth.client' admits its children too).
export function matchesFilter(event: SiemEvent, filter: SiemDestinationFilter | undefined): boolean {
  if (!filter) return true;
  const any = (list: string[] | undefined, value: string, prefix = false) => {
    if (!list || !list.length) return true;
    return list.some((entry) => entry === value || (prefix && (value === entry || value.startsWith(entry + '.'))));
  };
  return any(filter.modules, event.module)
    && any(filter.actions, event.action, true)
    && any(filter.severities, event.severity)
    && any(filter.results, event.result)
    && any(filter.sourceCategories, event.source_category)
    && any(filter.targetTypes, event.target_type ?? '');
}
