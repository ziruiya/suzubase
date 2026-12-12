import { loginEvents, lt, tenantAuditEvents, withTenantTransaction, type TenantContext } from '@suzubase/db';

// B2-G X-S9 (difference 2): audit-trail retention aligned to kintone's
// 3 years for BOTH trails. The R6B T5 original kept login events 180
// days and tenant audit events 365 days; the B2-G main-line ruling
// aligned login_events to the same 1095 days (an explicit scope ruling:
// login history is part of the audit trail the SIEM pull stream and the
// export surfaces promise). One transaction, both tables — extracted
// from the worker loop so the behaviour is directly testable.
export const AUDIT_RETENTION_DAYS = 1095;
export const LOGIN_RETENTION_DAYS = 1095;

export async function pruneAuditRetention(context: TenantContext) {
  return withTenantTransaction(context, async (tx) => {
    const login = await tx.delete(loginEvents).where(lt(loginEvents.createdAt,
      new Date(Date.now() - LOGIN_RETENTION_DAYS * 86400_000).toISOString())).returning({ id: loginEvents.id });
    const audit = await tx.delete(tenantAuditEvents).where(lt(tenantAuditEvents.createdAt,
      new Date(Date.now() - AUDIT_RETENTION_DAYS * 86400_000).toISOString())).returning({ id: tenantAuditEvents.id });
    return { login: login.length, audit: audit.length };
  });
}
