import {
  and, eq, inArray, isNull, memberTransferExceptions, records, sql, tenantMembers, workflowAssignments,
  type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { writeTenantAudit } from './tenant-audit';

// B2-B segment 1 (contract ②, U-01 ruling): access revocation and the
// business-responsibility handover are separate phases.
//
//   active -> deactivation_pending_transfer -> inactive
//
// Phase 1 (TenantAdminService.disable) revokes access immediately and is
// never blocked by pending work. Phase 2 hands responsibility items (active
// workflow assignments) to a preset transferee or parks them in the
// management exception queue. The member becomes inactive only once no
// responsibility item is left. This module holds the parts of phase 2 that
// must also run when an item leaves the departed member through ordinary
// workflow paths (handoff, reassign, action, repair), so every path settles
// the state machine the same way.
//
// Revocation entry (phase 1) -- B2-B seg1b ruling 2, contract ①:
// TenantAdminService.revokeAccess (tenant-admin.ts, called only from
// TenantAdminService.disable) is the single merge point where a departing
// member's credentials are revoked: disabled_at + status, session_version
// bump, personal API tokens, OAuth grants / tokens / authorization codes,
// (B2-B seg2) directory management tokens issued by the member, and
// (B2-B seg3) SCIM tokens it issued plus its pending local sign-in invitation.
// No other path may revoke a member's credentials on deactivation. Client
// certificates have no entity in this code base yet, so the receipt reports
// clientCertificates: 'not-applicable'. When X-S1 (client certificate
// revocation) lands it MUST hook into revokeAccess, inside the same
// transaction, and replace 'not-applicable' with the real revoked count --
// never as a parallel revocation path. (Session-only bumps elsewhere --
// guest space revoke/leave, password reset, 2FA change -- are not member
// deactivation and are out of this rule.) See docs/member-deactivation.md.

type RecordScope = { tenantId: string; appId: string; recordId: string };
type AssignmentChange = 'workflow-action' | 'workflow-reassigned' | 'WORKFLOW_REPAIR';

const pendingState = 'deactivation_pending_transfer' as const;

/** Active workflow assignments (on live records) still held by the member. */
export async function remainingAssignments(tx: TenantTransaction, tenantId: string, userId: string) {
  return tx.select({ appId: workflowAssignments.appId, recordId: workflowAssignments.recordId })
    .from(workflowAssignments)
    .innerJoin(records, and(eq(records.tenantId, workflowAssignments.tenantId), eq(records.appId, workflowAssignments.appId),
      eq(records.id, workflowAssignments.recordId), isNull(records.deletedAt)))
    .where(and(eq(workflowAssignments.tenantId, tenantId), eq(workflowAssignments.userId, userId),
      eq(workflowAssignments.active, true)))
    .orderBy(workflowAssignments.appId, workflowAssignments.recordId);
}

/**
 * Moves a pending member to inactive when nothing is left to hand over.
 * Open exception items whose record no longer carries an active assignment
 * of the member (deleted record, item handled elsewhere) are closed first.
 */
export async function finalizeIfSettled(tx: TenantTransaction, context: TenantContext, userId: string, trigger: string) {
  const [member] = await tx.select({ status: tenantMembers.status }).from(tenantMembers)
    .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, userId))).for('update');
  if (member?.status !== pendingState) return member?.status;
  const remaining = await remainingAssignments(tx, context.tenantId, userId);
  const held = new Set(remaining.map(({ appId, recordId }) => appId + ':' + recordId));
  const open = await tx.select({ id: memberTransferExceptions.id, appId: memberTransferExceptions.appId, recordId: memberTransferExceptions.recordId })
    .from(memberTransferExceptions).where(and(eq(memberTransferExceptions.tenantId, context.tenantId),
      eq(memberTransferExceptions.userId, userId), eq(memberTransferExceptions.status, 'open')));
  const stale = open.filter(({ appId, recordId }) => !held.has(appId + ':' + recordId)).map(({ id }) => id);
  if (stale.length) {
    await tx.update(memberTransferExceptions).set({
      status: 'resolved', resolution: 'handled_elsewhere', resolvedBy: context.userId, resolvedAt: sql`clock_timestamp()`,
    }).where(and(eq(memberTransferExceptions.tenantId, context.tenantId), inArray(memberTransferExceptions.id, stale)));
  }
  if (remaining.length) return pendingState;
  await tx.update(tenantMembers).set({ status: 'inactive' })
    .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, userId)));
  await writeTenantAudit(tx, context, 'member.deactivation_completed', 'user', userId, { trigger });
  return 'inactive' as const;
}

/**
 * Hook for every workflow assignment change (WorkflowRuntimeService.persist).
 * When an item leaves a member who is waiting for handover, the matching
 * exception row is closed and the member is finalized if nothing is left.
 */
export async function settleAssignmentChange(tx: TenantTransaction, context: TenantContext, scope: RecordScope,
  previous: string[], next: string[], kind: AssignmentChange) {
  const removed = previous.filter((id) => !next.includes(id));
  if (!removed.length) return;
  const pending = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers).where(and(
    eq(tenantMembers.tenantId, scope.tenantId), inArray(tenantMembers.userId, removed), eq(tenantMembers.status, pendingState)));
  for (const { userId } of pending) {
    await tx.update(memberTransferExceptions).set({
      status: 'resolved', resolution: kind === 'workflow-reassigned' ? 'transferred' : 'handled_elsewhere',
      resolvedBy: context.userId, resolvedAt: sql`clock_timestamp()`,
    }).where(and(eq(memberTransferExceptions.tenantId, scope.tenantId), eq(memberTransferExceptions.userId, userId),
      eq(memberTransferExceptions.appId, scope.appId), eq(memberTransferExceptions.recordId, scope.recordId),
      eq(memberTransferExceptions.status, 'open')));
    await finalizeIfSettled(tx, context, userId, kind);
  }
}
