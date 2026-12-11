import { tenantAuditEvents, type TenantContext, type TenantTransaction } from '@suzubase/db';

// R6B T5: the unified tenant management audit trail. Domain audit tables
// (automation/space/portal/permission) keep their own detail; this trail is
// the cross-domain management surface: who changed tenant-level state.
// Retention is enforced by the maintenance worker: login events 180 days,
// tenant audit events 365 days (frozen in the R6B brief).
export async function writeTenantAudit(
  tx: TenantTransaction, context: TenantContext, action: string,
  targetType?: string, targetId?: string, detail: Record<string, unknown> = {},
) {
  // B2-B seg2: writes made through a directory management token stay
  // attributable to the concrete token (never its secret).
  const via = (context as { credentialKind?: string; directoryTokenId?: string }).credentialKind === 'directory-token'
    ? { credential: { kind: 'directory-token', tokenId: (context as { directoryTokenId?: string }).directoryTokenId } } : {};
  await tx.insert(tenantAuditEvents).values({
    tenantId: context.tenantId, actorId: context.userId, action,
    targetType, targetId, detail: { ...detail, ...via },
  });
}
