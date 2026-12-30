import { loginEvents, lt, mailSendFailures, tenantAuditEvents, withTenantTransaction, type TenantContext } from '@suzubase/db';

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

// Perfection D4 (P-04): mail_send_failures had NO retention at all --
// one row per failed send attempt, growing without bound. Ruling:
// 90 days (the tenant view only reads the last month; 90 keeps a
// troubleshooting margin without an ever-growing table). This task
// body is all this batch ships: the worker runs it per tenant like
// the audit retention above; no production cleanup is executed as
// part of the build, and the first production run's deleted-row
// count is reported by the worker log line, not pre-computed here.
export const MAIL_FAILURE_RETENTION_DAYS = 90;

export async function pruneMailFailureRetention(context: TenantContext) {
  return withTenantTransaction(context, async (tx) => {
    const deleted = await tx.delete(mailSendFailures).where(lt(mailSendFailures.attemptedAt,
      new Date(Date.now() - MAIL_FAILURE_RETENTION_DAYS * 86400_000).toISOString()))
      .returning({ id: mailSendFailures.id });
    return { mailFailures: deleted.length };
  });
}
