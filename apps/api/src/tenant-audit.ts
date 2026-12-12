import {
  tenantAuditEvents, withTenantTransaction, type TenantContext, type TenantTransaction,
} from '@suzubase/db';

// R6B T5: the unified tenant management audit trail. Domain audit tables
// (automation/space/portal/permission) keep their own detail; this trail is
// the cross-domain management surface: who changed tenant-level state.
// Retention is enforced by the maintenance worker (audit-retention.ts):
// B2-G X-S9 aligned BOTH login events and tenant audit events to 3 years
// (1095 days) — the kintone audit-trail retention — superseding the R6B
// brief's 180 / 365 days.
export async function writeTenantAudit(
  tx: TenantTransaction, context: TenantContext, action: string,
  targetType?: string, targetId?: string, detail: Record<string, unknown> = {},
) {
  // B2-B seg2: writes made through a directory management token stay
  // attributable to the concrete token (never its secret).
  const credential = context as { credentialKind?: string; directoryTokenId?: string; scimTokenId?: string;
    scimConnectorId?: string; scimConnectorName?: string; requestId?: string; clientRequestId?: string | null };
  // B2-B seg3: writes made through a SCIM token name the connector identity,
  // the concrete token id and the correlated request id (never a secret).
  const via = credential.credentialKind === 'directory-token'
    ? { credential: { kind: 'directory-token', tokenId: credential.directoryTokenId } }
    : credential.credentialKind === 'scim-token'
      ? { credential: { kind: 'scim-token', tokenId: credential.scimTokenId },
        connector: { id: credential.scimConnectorId, name: credential.scimConnectorName },
        requestId: credential.requestId, clientRequestId: credential.clientRequestId ?? null }
      : {};
  await tx.insert(tenantAuditEvents).values({
    tenantId: context.tenantId, actorId: context.userId, action,
    targetType, targetId, detail: { ...detail, ...via },
  });
}

// B2-G X-S9 (difference 1): egress auditing for flows whose write cannot
// ride the caller's transaction (the payload leaves through a response
// stream or a file read) or whose DENIAL is the event (the caller's
// transaction rolls back / never starts). Opens its own tenant
// transaction and never masks the caller's outcome: an audit failure is
// logged, never thrown over the original result or refusal. Denials are
// recorded with detail.result = 'denied' on the SAME action name (the
// frozen B2-G accounting rule; no separate denial action taxonomy —
// consumers that need a finer split read it from the SIEM side).
export async function writeStandaloneTenantAudit(
  context: TenantContext, action: string,
  options: { targetType?: string; targetId?: string; detail?: Record<string, unknown>; denied?: boolean } = {},
) {
  try {
    await withTenantTransaction(context, async (tx) => {
      await writeTenantAudit(tx, context, action, options.targetType, options.targetId,
        { ...(options.detail ?? {}), ...(options.denied ? { result: 'denied' } : {}) });
    });
  } catch (error) {
    console.error('Egress audit write failed', { tenantId: context.tenantId, action, error });
  }
}
