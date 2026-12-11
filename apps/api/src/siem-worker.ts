// B2-E X-W7: the SIEM delivery worker. Runs inside the maintenance
// worker loop (worker.ts) once per tenant per cycle:
//
//   1. Fan-out enqueue -- scan the tenant audit trail after each
//      destination's keyset cursor, build the redacted external copy,
//      apply the destination filter, and insert one delivery row per
//      admitted event. The scan cursor advances over EVERY scanned row
//      (including filtered-out and siem.* rows), so nothing is rescanned
//      and nothing admitted is skipped: "no silent loss" between the
//      local audit and the delivery queue is enforced by the cursor +
//      the (destination, event) unique constraint.
//   2. Delivery -- claim due deliveries (SKIP LOCKED, claim lease),
//      send per-adapter batches, and fold the outcome back into the
//      per-target delivery state: exponential backoff with jitter,
//      Retry-After honoured, dead letters after SIEM_MAX_ATTEMPTS,
//      uncertain outcomes held for manual replay under the
//      MANUAL_ON_UNCERTAIN policy.
//   3. Ack polling -- for Splunk HEC destinations with indexer
//      acknowledgment, poll outstanding ack ids and promote confirmed
//      deliveries to 'indexed'.
//
// Anti-recursion: siem.* audit events (produced by this machinery) are
// never enqueued. Rate limiting is per destination (events/minute,
// in-process sliding window; a worker restart merely resets the
// window, never the delivery state, which is fully persisted).

import {
  and, asc, eq, gt, inArray, isNull, lt, lte, or, siemDeliveries, siemDestinationState,
  siemDestinations, sql, tenantAuditEvents, users, withTenantTransaction,
  type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { decryptWebhookSecret, webhookRetryDelayMs, WEBHOOK_MAX_ATTEMPTS } from './automation-webhook';
import { effectiveRedaction, isSiemInternalAction, matchesFilter, toSiemEvent, type SiemEvent } from './siem-events';
import {
  defaultSiemAdapterDeps, hecAckEnabled, pollSplunkAcks, sendSiemBatch,
  type SiemAdapterDeps, type SiemBatchOutcome, type SiemDestinationLike,
} from './siem-adapters';
import type { SiemDestinationKind } from '@suzubase/db';

export const SIEM_MAX_ATTEMPTS = WEBHOOK_MAX_ATTEMPTS;
export const SIEM_CLAIM_LEASE_MS = 5 * 60_000;
const SCAN_BATCH = 500;
const ACK_POLL_BATCH = 500;
const BATCH_SIZE: Record<SiemDestinationKind, number> = { splunk_hec: 100, sentinel_logs: 200, https_json: 100 };

export interface SiemWorkerDeps extends SiemAdapterDeps {
  now: () => Date;
  random: () => number;
  maxAttempts: number;
}

export const defaultSiemWorkerDeps: SiemWorkerDeps = {
  ...defaultSiemAdapterDeps,
  now: () => new Date(),
  random: () => Math.random(),
  maxAttempts: SIEM_MAX_ATTEMPTS,
};

type DestinationRow = typeof siemDestinations.$inferSelect;
type DeliveryRow = typeof siemDeliveries.$inferSelect;

// In-process per-destination send window (event timestamps, ms).
const sendWindows = new Map<string, number[]>();

function rateBudget(destinationId: string, limitPerMinute: number, nowMs: number): number {
  const window = (sendWindows.get(destinationId) ?? []).filter((at) => at > nowMs - 60_000);
  sendWindows.set(destinationId, window);
  return Math.max(0, limitPerMinute - window.length);
}

function noteSent(destinationId: string, count: number, nowMs: number) {
  const window = sendWindows.get(destinationId) ?? [];
  for (let i = 0; i < count; i++) window.push(nowMs);
  sendWindows.set(destinationId, window);
}

export function resetSiemRateWindows() { sendWindows.clear(); }

async function actorNames(tx: TenantTransaction, tenantId: string, actorIds: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const unique = [...new Set(actorIds)];
  if (!unique.length) return names;
  const rows = await tx.select({
    id: users.id,
    name: sql<string>`COALESCE(${users.displayName}, ${users.loginName}, ${users.email})`,
  }).from(users).where(and(eq(users.tenantId, tenantId), inArray(users.id, unique)));
  for (const row of rows) names.set(row.id, row.name);
  return names;
}

export async function enqueueDestinationDeliveries(
  context: TenantContext, destination: DestinationRow, now: Date,
): Promise<{ scanned: number; enqueued: number }> {
  return withTenantTransaction(context, async (tx) => {
    const [state] = await tx.select().from(siemDestinationState)
      .where(and(eq(siemDestinationState.tenantId, context.tenantId), eq(siemDestinationState.destinationId, destination.id)));
    // Destinations created through the admin API always carry a state
    // row; a missing row is treated as "scan from the epoch" so a
    // hand-repaired destination backfills instead of silently idling.
    const cursor = state ?? { scanCreatedAt: '1970-01-01T00:00:00.000Z', scanId: '00000000-0000-0000-0000-000000000000' };
    const rows = await tx.select().from(tenantAuditEvents).where(and(
      eq(tenantAuditEvents.tenantId, context.tenantId),
      sql`(${tenantAuditEvents.createdAt}, ${tenantAuditEvents.id}) > (${cursor.scanCreatedAt}::timestamptz, ${cursor.scanId}::uuid)`,
    )).orderBy(asc(tenantAuditEvents.createdAt), asc(tenantAuditEvents.id)).limit(SCAN_BATCH);
    if (!rows.length) return { scanned: 0, enqueued: 0 };
    const names = await actorNames(tx, context.tenantId, rows.map((row) => row.actorId));
    const policy = effectiveRedaction(destination.redaction);
    const inserts: (typeof siemDeliveries.$inferInsert)[] = [];
    for (const row of rows) {
      if (isSiemInternalAction(row.action)) continue;
      const event = toSiemEvent({
        id: row.id, tenantId: row.tenantId, actorId: row.actorId, action: row.action,
        targetType: row.targetType, targetId: row.targetId, detail: row.detail, createdAt: row.createdAt,
      }, names.get(row.actorId) ?? null, policy);
      if (!matchesFilter(event, destination.filter)) continue;
      inserts.push({
        tenantId: context.tenantId, destinationId: destination.id, eventId: row.id,
        eventCreatedAt: row.createdAt, payload: event as unknown as Record<string, unknown>,
      });
    }
    if (inserts.length) await tx.insert(siemDeliveries).values(inserts).onConflictDoNothing();
    const last = rows[rows.length - 1];
    if (state) {
      await tx.update(siemDestinationState).set({
        scanCreatedAt: last.createdAt, scanId: last.id, updatedAt: now.toISOString(),
      }).where(and(eq(siemDestinationState.tenantId, context.tenantId), eq(siemDestinationState.destinationId, destination.id)));
    } else {
      await tx.insert(siemDestinationState).values({
        tenantId: context.tenantId, destinationId: destination.id,
        scanCreatedAt: last.createdAt, scanId: last.id, updatedAt: now.toISOString(),
      }).onConflictDoNothing();
    }
    return { scanned: rows.length, enqueued: inserts.length };
  });
}

async function claimDeliveries(
  context: TenantContext, destinationId: string, limit: number, now: Date,
): Promise<DeliveryRow[]> {
  return withTenantTransaction(context, async (tx) => {
    const due = await tx.select().from(siemDeliveries).where(and(
      eq(siemDeliveries.tenantId, context.tenantId),
      eq(siemDeliveries.destinationId, destinationId),
      or(
        and(eq(siemDeliveries.status, 'pending'), lte(siemDeliveries.nextAttemptAt, now.toISOString())),
        and(eq(siemDeliveries.status, 'sending'), lt(siemDeliveries.claimUntil, now.toISOString())),
      ),
    )).orderBy(asc(siemDeliveries.eventCreatedAt), asc(siemDeliveries.id)).limit(limit).for('update', { skipLocked: true });
    if (!due.length) return due;
    const claimUntil = new Date(now.getTime() + SIEM_CLAIM_LEASE_MS).toISOString();
    for (const row of due) {
      await tx.update(siemDeliveries).set({
        status: 'sending', claimUntil, attempts: row.attempts + 1, updatedAt: now.toISOString(),
      }).where(and(eq(siemDeliveries.tenantId, context.tenantId), eq(siemDeliveries.id, row.id)));
    }
    return due.map((row) => ({ ...row, status: 'sending' as const, attempts: row.attempts + 1, claimUntil }));
  });
}

async function applyOutcome(
  context: TenantContext, destination: DestinationRow, claimed: DeliveryRow[],
  outcome: SiemBatchOutcome, deps: SiemWorkerDeps,
) {
  const now = deps.now();
  await withTenantTransaction(context, async (tx) => {
    for (const row of claimed) {
      const base = { claimUntil: null, updatedAt: now.toISOString(), lastHttpStatus: outcome.httpStatus };
      if (outcome.outcome === 'SUCCEEDED') {
        await tx.update(siemDeliveries).set({
          ...base,
          status: outcome.stage ?? 'sent',
          sentAt: row.sentAt ?? now.toISOString(),
          acknowledgedAt: outcome.stage === 'acknowledged' ? now.toISOString() : row.acknowledgedAt,
          ackId: outcome.ackId, ackChannel: outcome.ackChannel,
          lastError: null,
        }).where(and(eq(siemDeliveries.tenantId, context.tenantId), eq(siemDeliveries.id, row.id)));
        continue;
      }
      if (outcome.outcome === 'PERMANENT_FAILURE') {
        await tx.update(siemDeliveries).set({
          ...base, status: 'permanent_failure', lastError: outcome.errorType,
        }).where(and(eq(siemDeliveries.tenantId, context.tenantId), eq(siemDeliveries.id, row.id)));
        continue;
      }
      if (outcome.outcome === 'UNCERTAIN' && destination.policy === 'MANUAL_ON_UNCERTAIN') {
        await tx.update(siemDeliveries).set({
          ...base, status: 'uncertain', lastError: outcome.errorType,
        }).where(and(eq(siemDeliveries.tenantId, context.tenantId), eq(siemDeliveries.id, row.id)));
        continue;
      }
      // Retryable failure, or an uncertain outcome under the
      // at-least-once policy: back off, or dead-letter when the
      // attempt budget is spent.
      if (row.attempts >= deps.maxAttempts) {
        await tx.update(siemDeliveries).set({
          ...base, status: 'dead', lastError: outcome.errorType,
        }).where(and(eq(siemDeliveries.tenantId, context.tenantId), eq(siemDeliveries.id, row.id)));
      } else {
        const delay = webhookRetryDelayMs(row.attempts, outcome.retryAfterMs, deps.random);
        await tx.update(siemDeliveries).set({
          ...base, status: 'pending', lastError: outcome.errorType,
          nextAttemptAt: new Date(now.getTime() + delay).toISOString(),
        }).where(and(eq(siemDeliveries.tenantId, context.tenantId), eq(siemDeliveries.id, row.id)));
      }
    }
  });
}

export async function deliverDestination(
  context: TenantContext, destination: DestinationRow, deps: SiemWorkerDeps,
): Promise<{ attempted: number; batches: number }> {
  let secret: string | null = null;
  let decryptFailed = false;
  if (destination.secretCiphertext) {
    try { secret = decryptWebhookSecret(destination.secretCiphertext); } catch { decryptFailed = true; }
  }
  const like: SiemDestinationLike = {
    id: destination.id, kind: destination.kind, endpointUrl: destination.endpointUrl,
    config: destination.config, secret,
  };
  let attempted = 0;
  let batches = 0;
  for (;;) {
    const budget = rateBudget(destination.id, destination.rateLimitPerMinute, deps.now().getTime());
    if (budget <= 0) break;
    const limit = Math.min(BATCH_SIZE[destination.kind], budget);
    const claimed = await claimDeliveries(context, destination.id, limit, deps.now());
    if (!claimed.length) break;
    batches++;
    attempted += claimed.length;
    noteSent(destination.id, claimed.length, deps.now().getTime());
    if (decryptFailed) {
      await applyOutcome(context, destination, claimed, {
        outcome: 'RETRYABLE_FAILURE', errorType: 'SIEM_SECRET_DECRYPT_FAILED', retryAfterMs: null,
        stage: null, httpStatus: null, ackId: null, ackChannel: null,
      }, deps);
      break;
    }
    const events = claimed.map((row) => row.payload as unknown as SiemEvent);
    const outcome = await sendSiemBatch(events, like, deps);
    await applyOutcome(context, destination, claimed, outcome, deps);
    if (claimed.length < limit) break;
  }
  return { attempted, batches };
}

export async function pollDestinationAcks(
  context: TenantContext, destination: DestinationRow, deps: SiemWorkerDeps,
): Promise<{ indexed: number }> {
  if (destination.kind !== 'splunk_hec' || !hecAckEnabled(destination)) return { indexed: 0 };
  let secret: string | null = null;
  if (destination.secretCiphertext) {
    try { secret = decryptWebhookSecret(destination.secretCiphertext); } catch { return { indexed: 0 }; }
  }
  const pending = await withTenantTransaction(context, async (tx) => tx.select().from(siemDeliveries).where(and(
    eq(siemDeliveries.tenantId, context.tenantId),
    eq(siemDeliveries.destinationId, destination.id),
    eq(siemDeliveries.status, 'acknowledged'),
    sql`${siemDeliveries.ackId} IS NOT NULL`,
  )).limit(ACK_POLL_BATCH));
  if (!pending.length) return { indexed: 0 };
  const like: SiemDestinationLike = {
    id: destination.id, kind: destination.kind, endpointUrl: destination.endpointUrl,
    config: destination.config, secret,
  };
  const confirmed = await pollSplunkAcks(like,
    pending.map((row) => ({ deliveryId: row.id, ackId: row.ackId!, ackChannel: row.ackChannel ?? '' })), deps);
  if (!confirmed.size) return { indexed: 0 };
  const now = deps.now();
  await withTenantTransaction(context, async (tx) => {
    for (const deliveryId of confirmed.keys()) {
      await tx.update(siemDeliveries).set({
        status: 'indexed', indexedAt: now.toISOString(), updatedAt: now.toISOString(),
      }).where(and(eq(siemDeliveries.tenantId, context.tenantId), eq(siemDeliveries.id, deliveryId)));
    }
  });
  return { indexed: confirmed.size };
}

export async function processSiem(
  context: TenantContext, deps: SiemWorkerDeps = defaultSiemWorkerDeps,
): Promise<{ destinations: number; enqueued: number; attempted: number; indexed: number }> {
  const destinations = await withTenantTransaction(context, async (tx) => tx.select().from(siemDestinations)
    .where(and(eq(siemDestinations.tenantId, context.tenantId), eq(siemDestinations.enabled, true))));
  let enqueued = 0;
  let attempted = 0;
  let indexed = 0;
  for (const destination of destinations) {
    const enq = await enqueueDestinationDeliveries(context, destination, deps.now());
    enqueued += enq.enqueued;
    const del = await deliverDestination(context, destination, deps);
    attempted += del.attempted;
    const ack = await pollDestinationAcks(context, destination, deps);
    indexed += ack.indexed;
  }
  return { destinations: destinations.length, enqueued, attempted, indexed };
}
