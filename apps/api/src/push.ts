import {
  BadRequestException, Body, Controller, Delete, Get, NotFoundException, Post, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, asc, eq, inArray, pushDeliveries, pushSubscriptions, withTenantTransaction, type TenantContext,
} from '@suzubase/db';
import { z } from 'zod';
import { AuthenticatedTenant, GuestAccessible, SessionGuard } from './identity';
import { writeTenantAudit } from './tenant-audit';
import { parseInput } from './validation';
import { webPushPublicKey } from './web-push';

// B2-G X-W6: Web Push subscription management. The subscription switch
// is the member's own explicit action in the notification preferences
// panel (default OFF — nothing subscribes a browser but the member).
// Subscriptions are per member and per browser endpoint; registering an
// endpoint this tenant already knows refreshes its keys and last-seen
// stamp (and transfers it if a different member of the same tenant now
// uses that browser). The VAPID public key is platform configuration
// from the environment, handed to the browser for
// PushManager.subscribe; the private key never leaves the server.

const subscribeInput = z.strictObject({
  endpoint: z.string().min(1).max(2048),
  keys: z.strictObject({
    p256dh: z.string().min(1).max(256),
    auth: z.string().min(1).max(128),
  }),
  userAgent: z.string().max(512).optional(),
});
const unsubscribeInput = z.strictObject({ endpoint: z.string().min(1).max(2048) });
const subscriptionReply = z.object({
  id: z.string(), endpoint: z.string(), userAgent: z.string().nullable(),
  createdAt: z.string(), lastSeenAt: z.string(),
});
export const pushHttp = {
  subscribeInput, unsubscribeInput,
  publicKeyReply: z.object({ configured: z.boolean(), publicKey: z.string().nullable() }),
  subscriptionReply,
  listReply: z.object({ subscriptions: z.array(subscriptionReply) }),
  unsubscribeReply: z.object({ removed: z.literal(true) }),
};

function validateSubscription(input: z.infer<typeof subscribeInput>) {
  let url: URL;
  try { url = new URL(input.endpoint); } catch { throw new BadRequestException('Invalid push endpoint'); }
  if (url.protocol !== 'https:') throw new BadRequestException('Push endpoint must be https');
  const p256dh = Buffer.from(input.keys.p256dh, 'base64url');
  if (p256dh.length !== 65 || p256dh[0] !== 0x04) throw new BadRequestException('Invalid p256dh key');
  const auth = Buffer.from(input.keys.auth, 'base64url');
  if (auth.length !== 16) throw new BadRequestException('Invalid auth secret');
}

@ApiTags('notifications')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('notifications/push')
export class PushController {
  @Get('public-key')
  @GuestAccessible()
  publicKey() {
    const publicKey = webPushPublicKey();
    return { configured: publicKey !== null, publicKey };
  }

  @Get('subscriptions')
  @GuestAccessible()
  list(@AuthenticatedTenant() context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      const rows = await tx.select({
        id: pushSubscriptions.id, endpoint: pushSubscriptions.endpoint,
        userAgent: pushSubscriptions.userAgent, createdAt: pushSubscriptions.createdAt,
        lastSeenAt: pushSubscriptions.lastSeenAt,
      }).from(pushSubscriptions).where(and(
        eq(pushSubscriptions.tenantId, context.tenantId),
        eq(pushSubscriptions.userId, context.userId),
      )).orderBy(asc(pushSubscriptions.createdAt));
      return { subscriptions: rows };
    });
  }

  @Post('subscriptions')
  @GuestAccessible()
  async subscribe(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(subscribeInput, body);
    validateSubscription(input);
    return withTenantTransaction(context, async (tx) => {
      // B2G-P3-4 (evaluated in the 2026-12-14 hygiene batch): the
      // endpoint IS the subscription identity -- one browser endpoint
      // serves one member at a time, so a second member subscribing
      // the same browser legitimately TRANSFERS the binding (the old
      // unconditional userId overwrite was right about the binding,
      // silent about the consequences). Two consequences are now
      // handled: the previous member's still-queued deliveries for
      // this device are dropped -- they were addressed to that member
      // and must never surface under the new owner -- and the transfer
      // is recorded in the tenant audit trail with both member ids.
      const [previous] = await tx.select({ id: pushSubscriptions.id, userId: pushSubscriptions.userId })
        .from(pushSubscriptions)
        .where(and(eq(pushSubscriptions.tenantId, context.tenantId), eq(pushSubscriptions.endpoint, input.endpoint)))
        .limit(1);
      if (previous && previous.userId !== context.userId) {
        const dropped = await tx.delete(pushDeliveries).where(and(
          eq(pushDeliveries.tenantId, context.tenantId),
          eq(pushDeliveries.subscriptionId, previous.id),
          inArray(pushDeliveries.status, ['pending', 'sending']),
        )).returning({ id: pushDeliveries.id });
        await writeTenantAudit(tx, context, 'push.subscription.transferred', 'push_subscription', previous.id, {
          fromUserId: previous.userId, droppedDeliveries: dropped.length,
        });
      }
      const [row] = await tx.insert(pushSubscriptions).values({
        tenantId: context.tenantId, userId: context.userId, endpoint: input.endpoint,
        p256dh: input.keys.p256dh, auth: input.keys.auth, userAgent: input.userAgent ?? null,
      }).onConflictDoUpdate({
        target: [pushSubscriptions.tenantId, pushSubscriptions.endpoint],
        set: {
          userId: context.userId, p256dh: input.keys.p256dh, auth: input.keys.auth,
          userAgent: input.userAgent ?? null, lastSeenAt: new Date().toISOString(),
        },
      }).returning({
        id: pushSubscriptions.id, endpoint: pushSubscriptions.endpoint,
        userAgent: pushSubscriptions.userAgent, createdAt: pushSubscriptions.createdAt,
        lastSeenAt: pushSubscriptions.lastSeenAt,
      });
      return { subscription: row };
    });
  }

  @Delete('subscriptions')
  @GuestAccessible()
  async unsubscribe(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(unsubscribeInput, body);
    return withTenantTransaction(context, async (tx) => {
      const removed = await tx.delete(pushSubscriptions).where(and(
        eq(pushSubscriptions.tenantId, context.tenantId),
        eq(pushSubscriptions.userId, context.userId),
        eq(pushSubscriptions.endpoint, input.endpoint),
      )).returning({ id: pushSubscriptions.id });
      if (!removed.length) throw new NotFoundException('Push subscription not found');
      return { removed: true as const };
    });
  }
}
