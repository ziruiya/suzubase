import {
  and, eq, notifications, pushDeliveries, pushSubscriptions, sql, withTenantTransaction,
  type TenantContext,
} from '@suzubase/db';
import { webhookRetryDelayMs, WEBHOOK_MAX_ATTEMPTS } from './automation-webhook';
import {
  sendWebPush, vapidKeysFromEnv, type VapidKeys, type WebPushDeps, defaultWebPushDeps,
} from './web-push';

// B2-G X-W6: Web Push delivery, hosted in the notification worker cycle.
//
// Landing point (frozen design): the scan reads the NOTIFICATIONS table
// itself, downstream of every insert path — the planner merge point
// (mergeNotification) and all direct insert sites (space posts, backup
// alerts via the system endpoint, testrun, AI thread summaries, space
// invitations) — so no producer needs to know push exists and none can
// be forgotten. For each unread notification inside the fan-out window
// and each active subscription of its recipient, one push_deliveries
// row is created (unique per tenant+subscription+notification;
// ON CONFLICT DO NOTHING makes the scan idempotent and safe to repeat).
//
// Delivery mirrors the SIEM/webhook discipline: claim with a lease,
// send outside the transaction, 2xx = sent; 404/410 = the subscription
// is gone at the push service, so the subscription row is deleted
// (cascading its deliveries); other failures retry with the shared
// webhook backoff up to WEBHOOK_MAX_ATTEMPTS, then dead. When the
// platform VAPID keys are not configured, deliveries stay pending and
// nothing is sent.

export const PUSH_FANOUT_WINDOW_HOURS = 24;
export const PUSH_CLAIM_LEASE_MS = 5 * 60_000;
export const PUSH_MAX_ATTEMPTS = WEBHOOK_MAX_ATTEMPTS;

export interface PushWorkerDeps extends WebPushDeps {
  vapidKeys: VapidKeys | null;
}

export const defaultPushWorkerDeps: PushWorkerDeps = {
  ...defaultWebPushDeps,
  vapidKeys: vapidKeysFromEnv(),
};

export async function scanPushDeliveries(context: TenantContext) {
  return withTenantTransaction(context, async (tx) => {
    const result = await tx.execute(sql`
      INSERT INTO push_deliveries (tenant_id, subscription_id, notification_id)
      SELECT n.tenant_id, s.id, n.id
      FROM notifications n
      JOIN push_subscriptions s
        ON s.tenant_id = n.tenant_id AND s.user_id = n.user_id
      WHERE n.tenant_id = ${context.tenantId}
        AND n.read_at IS NULL
        AND n.created_at > now() - make_interval(hours => ${PUSH_FANOUT_WINDOW_HOURS})
      ON CONFLICT DO NOTHING
    `);
    return { created: result.rowCount ?? 0 };
  });
}

type DeliveryRow = typeof pushDeliveries.$inferSelect;

async function claimDueDelivery(context: TenantContext, now: Date) {
  return withTenantTransaction(context, async (tx) => {
    const [due] = await tx.select().from(pushDeliveries).where(and(
      eq(pushDeliveries.tenantId, context.tenantId),
      sql`(${pushDeliveries.status} = 'pending' OR (${pushDeliveries.status} = 'sending' AND ${pushDeliveries.claimUntil} < ${now.toISOString()}))`,
      sql`${pushDeliveries.nextAttemptAt} <= ${now.toISOString()}`,
    )).orderBy(pushDeliveries.nextAttemptAt, pushDeliveries.id).limit(1)
      .for('update', { skipLocked: true });
    if (!due) return undefined;
    const [claimed] = await tx.update(pushDeliveries).set({
      status: 'sending', attempts: due.attempts + 1,
      claimUntil: new Date(now.getTime() + PUSH_CLAIM_LEASE_MS).toISOString(),
      updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(pushDeliveries.tenantId, context.tenantId), eq(pushDeliveries.id, due.id)))
      .returning();
    return claimed;
  });
}

async function settleDelivery(context: TenantContext, delivery: DeliveryRow,
  update: Partial<DeliveryRow>) {
  await withTenantTransaction(context, async (tx) => {
    await tx.update(pushDeliveries).set({ ...update, updatedAt: sql`clock_timestamp()` })
      .where(and(eq(pushDeliveries.tenantId, context.tenantId), eq(pushDeliveries.id, delivery.id)));
  });
}

/** Sends at most one due delivery; returns false when nothing was due. */
export async function deliverPushOnce(
  context: TenantContext, deps: PushWorkerDeps = defaultPushWorkerDeps,
): Promise<boolean> {
  if (!deps.vapidKeys) return false;
  const now = deps.now();
  const delivery = await claimDueDelivery(context, now);
  if (!delivery) return false;
  const [data] = await withTenantTransaction(context, async (tx) => tx.select({
    endpoint: pushSubscriptions.endpoint, p256dh: pushSubscriptions.p256dh,
    auth: pushSubscriptions.auth, title: notifications.title, body: notifications.body,
  }).from(pushDeliveries)
    .innerJoin(pushSubscriptions, and(eq(pushSubscriptions.tenantId, pushDeliveries.tenantId),
      eq(pushSubscriptions.id, pushDeliveries.subscriptionId)))
    .innerJoin(notifications, and(eq(notifications.tenantId, pushDeliveries.tenantId),
      eq(notifications.id, pushDeliveries.notificationId)))
    .where(and(eq(pushDeliveries.tenantId, context.tenantId), eq(pushDeliveries.id, delivery.id))));
  if (!data) {
    // Subscription or notification vanished between claim and read
    // (the FK cascade normally removes the delivery too): close it out.
    await settleDelivery(context, delivery, { status: 'permanent_failure', claimUntil: null, lastError: 'subscription or notification no longer exists' });
    return true;
  }
  const payload = JSON.stringify({
    title: data.title || 'SuzuBase', body: data.body || '',
    url: '/#notice=' + delivery.notificationId, notificationId: delivery.notificationId,
  });
  let status: number | null = null;
  let retryAfterMs: number | null = null;
  let errorText: string | null = null;
  try {
    const outcome = await sendWebPush(
      { endpoint: data.endpoint, p256dh: data.p256dh, auth: data.auth },
      payload, deps.vapidKeys, deps);
    status = outcome.status;
    retryAfterMs = outcome.retryAfterMs;
  } catch (error) {
    errorText = error instanceof Error ? error.message : String(error);
  }
  if (status !== null && status >= 200 && status < 300) {
    await settleDelivery(context, delivery, {
      status: 'sent', sentAt: new Date().toISOString(), claimUntil: null,
      lastHttpStatus: status, lastError: null,
    });
    return true;
  }
  if (status === 404 || status === 410) {
    // The push service says the subscription is gone: delete it (the
    // cascade removes this and every other pending delivery for it).
    await withTenantTransaction(context, async (tx) => {
      await tx.delete(pushSubscriptions).where(and(
        eq(pushSubscriptions.tenantId, context.tenantId),
        eq(pushSubscriptions.id, delivery.subscriptionId)));
    });
    return true;
  }
  const exhausted = delivery.attempts >= PUSH_MAX_ATTEMPTS;
  await settleDelivery(context, delivery, {
    status: exhausted ? 'dead' : 'pending',
    claimUntil: null, lastHttpStatus: status,
    lastError: (errorText ?? `Push service answered ${status}`).slice(0, 500),
    nextAttemptAt: exhausted ? delivery.nextAttemptAt
      : new Date(deps.now().getTime() + webhookRetryDelayMs(delivery.attempts, retryAfterMs, deps.random)).toISOString(),
  });
  return true;
}

export async function processPush(
  context: TenantContext, deps: PushWorkerDeps = defaultPushWorkerDeps,
) {
  const scanned = await scanPushDeliveries(context);
  let attempted = 0;
  if (deps.vapidKeys) {
    for (let i = 0; i < 20; i++) {
      if (!await deliverPushOnce(context, deps)) break;
      attempted++;
    }
  }
  return { created: scanned.created, attempted, configured: Boolean(deps.vapidKeys) };
}
