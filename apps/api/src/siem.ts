// B2-E X-W7: SIEM administration + Pull API.
//
// Administration (session, tenant administrators only, every mutation
// audited as siem.*):
//   GET    /api/v1/siem/destinations            list (secrets never read back)
//   POST   /api/v1/siem/destinations            create (+ fan-out cursor seed)
//   PATCH  /api/v1/siem/destinations/:id        update (secret: absent=keep,
//                                               null=clear, string=replace)
//   DELETE /api/v1/siem/destinations/:id        delete (deliveries cascade)
//   GET    /api/v1/siem/destinations/:id/status per-stage delivery counts
//   POST   /api/v1/siem/destinations/:id/test   one synthetic event through
//                                               the real adapter (never an
//                                               audit record, never stored)
//   GET    /api/v1/siem/deliveries              delivery rows (status surface)
//   POST   /api/v1/siem/deliveries/:id/replay   manual replay of dead /
//                                               uncertain / failed rows
//   POST   /api/v1/siem/pull-tokens             issue an sba1_ Pull token
//   GET    /api/v1/siem/pull-tokens             list (hashes never read back)
//   DELETE /api/v1/siem/pull-tokens/:id         revoke
//
// Pull (dedicated sba1_ token only; closed route mapping in
// SessionGuard via @SiemPullEndpoint):
//   GET    /api/v1/siem/audit-events            ascending keyset stream of
//                                               the unified event model
//
// Pull cursor contract: (created_at, id) ascending -- never a bare
// occurred_at > last_timestamp comparison. Events become visible after
// a short lag (SIEM_PULL_VISIBILITY_LAG_MS, default 5000) so a
// transaction that started earlier but commits later cannot slip
// behind the cursor. siem.* events are excluded from the stream
// (anti-recursion); pull reads themselves are audited (throttled to
// one row per tenant per minute, like the rate-limit audit).

import {
  Body, Controller, Delete, ForbiddenException, Get, HttpCode, Injectable,
  NotFoundException, Param, Patch, Post, Query, UseGuards,
} from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  and, apiTokenHash, asc, eq, siemDeliveries, siemDestinationState, siemDestinations,
  siemPullTokens, sql, tenantAuditEvents, tenantMembers, users, withTenantTransaction,
  type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { AuthenticatedTenant, SessionGuard, SiemPullEndpoint } from './identity';
import { identifier, parseInput } from './validation';
import { writeTenantAudit } from './tenant-audit';
import { checkWebhookUrl, decryptWebhookSecret, encryptWebhookSecret } from './automation-webhook';
import {
  BASELINE_REDACTION, toSiemEvent, type SiemEvent,
} from './siem-events';
import {
  defaultSiemAdapterDeps, isSentinelDceUrl, pollSplunkAcks, sendSiemBatch, type SiemDestinationLike,
} from './siem-adapters';

const filterSchema = z.strictObject({
  modules: z.array(z.string().min(1).max(120)).max(50).optional(),
  actions: z.array(z.string().min(1).max(200)).max(50).optional(),
  severities: z.array(z.enum(['low', 'medium', 'high', 'critical'])).max(4).optional(),
  results: z.array(z.enum(['success', 'failure'])).max(2).optional(),
  sourceCategories: z.array(z.string().min(1).max(120)).max(50).optional(),
  targetTypes: z.array(z.string().min(1).max(120)).max(50).optional(),
});
const redactionSchema = z.strictObject({
  email: z.enum(['keep', 'mask', 'drop']).optional(),
  displayName: z.enum(['keep', 'mask', 'drop']).optional(),
  ip: z.enum(['keep', 'mask', 'drop']).optional(),
});
const destinationCreateInput = z.strictObject({
  name: z.string().min(1).max(120),
  kind: z.enum(['splunk_hec', 'sentinel_logs', 'https_json']),
  endpointUrl: z.string().min(1).max(2000),
  enabled: z.boolean().default(true),
  config: z.record(z.string(), z.unknown()).default({}),
  secret: z.string().min(1).max(4000).optional(),
  filter: filterSchema.default({}),
  redaction: redactionSchema.default({}),
  policy: z.enum(['AUTO_RETRY_AT_LEAST_ONCE', 'MANUAL_ON_UNCERTAIN']).default('AUTO_RETRY_AT_LEAST_ONCE'),
  rateLimitPerMinute: z.coerce.number().int().min(1).max(100000).default(300),
  startFrom: z.enum(['now', 'epoch']).default('now'),
});
const destinationUpdateInput = z.strictObject({
  name: z.string().min(1).max(120).optional(),
  endpointUrl: z.string().min(1).max(2000).optional(),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  secret: z.string().min(1).max(4000).nullable().optional(),
  filter: filterSchema.optional(),
  redaction: redactionSchema.optional(),
  policy: z.enum(['AUTO_RETRY_AT_LEAST_ONCE', 'MANUAL_ON_UNCERTAIN']).optional(),
  rateLimitPerMinute: z.coerce.number().int().min(1).max(100000).optional(),
});
const pullTokenCreateInput = z.strictObject({
  label: z.string().min(1).max(120),
  expiresAt: z.iso.datetime().nullable().optional(),
});
const deliveriesQuery = z.strictObject({
  destinationId: identifier.optional(),
  status: z.enum(['pending', 'sending', 'sent', 'acknowledged', 'indexed', 'uncertain', 'dead', 'permanent_failure']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
const pullQuery = z.strictObject({
  after: z.string().max(200).optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
});

const jsonObject = z.record(z.string(), z.unknown());
const destinationViewSchema = z.object({
  id: z.string(), name: z.string(), kind: z.string(), enabled: z.boolean(),
  endpointUrl: z.string(), config: jsonObject, secretSet: z.boolean(),
  filter: jsonObject, redaction: jsonObject, policy: z.string(),
  rateLimitPerMinute: z.number().int(), createdAt: z.string(), updatedAt: z.string(),
});
const siemEventSchema = z.object({
  event_id: z.string(), tenant_id: z.string(), occurred_at: z.string(),
  actor_id: z.string(), actor_name: z.string().nullable(),
  action: z.string(), module: z.string(),
  target_type: z.string().nullable(), target_id: z.string().nullable(),
  result: z.string(), severity: z.string(), source_category: z.string(),
  correlation_id: z.string().nullable(), schema_version: z.number().int(),
  detail: jsonObject,
});
export const siemHttp = {
  destinationCreateInput, destinationUpdateInput, pullTokenCreateInput, deliveriesQuery, pullQuery,
  destinationsReply: z.object({ destinations: z.array(destinationViewSchema) }),
  destinationReply: z.object({ destination: destinationViewSchema }),
  deletedReply: z.object({ deleted: z.literal(true) }),
  destinationStatusReply: z.object({
    destination: destinationViewSchema,
    deliveries: z.record(z.string(), z.number().int()),
    lastSentAt: z.string().nullable(), lastAcknowledgedAt: z.string().nullable(),
    lastIndexedAt: z.string().nullable(),
  }),
  destinationTestReply: z.object({
    outcome: z.string(), stage: z.string().nullable(),
    httpStatus: z.number().int().nullable(), errorType: z.string(),
    ackId: z.string().nullable(), ackConfirmed: z.boolean().nullable(),
  }),
  deliveriesReply: z.object({
    total: z.number().int(),
    deliveries: z.array(z.object({
      id: z.string(), destinationId: z.string(), eventId: z.string(),
      action: z.string(), occurredAt: z.string(), status: z.string(),
      attempts: z.number().int(), lastError: z.string().nullable(),
      lastHttpStatus: z.number().int().nullable(), nextAttemptAt: z.string().nullable(),
      sentAt: z.string().nullable(), acknowledgedAt: z.string().nullable(),
      indexedAt: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(),
    })),
  }),
  replayReply: z.object({ replayed: z.literal(true), status: z.literal('pending') }),
  pullTokenCreatedReply: z.object({
    token: z.string(),
    pullToken: z.object({
      id: z.string(), label: z.string(),
      expiresAt: z.string().nullable(), createdAt: z.string(),
    }),
  }),
  pullTokensReply: z.object({
    pullTokens: z.array(z.object({
      id: z.string(), label: z.string(), issuedBy: z.string(),
      expiresAt: z.string().nullable(), lastUsedAt: z.string().nullable(),
      createdAt: z.string(), revokedAt: z.string().nullable(),
    })),
  }),
  pullTokenRevokedReply: z.object({ revoked: z.literal(true) }),
  pullEventsReply: z.object({ items: z.array(siemEventSchema), next: z.string().nullable() }),
};

type DestinationRow = typeof siemDestinations.$inferSelect;

function destinationView(row: DestinationRow) {
  return {
    id: row.id, name: row.name, kind: row.kind, enabled: row.enabled,
    endpointUrl: row.endpointUrl, config: row.config, secretSet: row.secretCiphertext !== null,
    filter: row.filter, redaction: row.redaction, policy: row.policy,
    rateLimitPerMinute: row.rateLimitPerMinute,
    createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

// Normalizes a destination endpoint at the admin boundary: structural
// HTTPS safety via the shared webhook gate; per-kind contract checks
// (Sentinel must be a real DCE host; a pasted full HEC event URL is
// folded back to the collector base the adapter expects).
export function normalizeDestinationEndpoint(kind: string, raw: string): string {
  let value = raw.trim();
  if (kind === 'splunk_hec') {
    value = value.replace(/\/services\/collector(\/event)?\/?$/, '');
  }
  const safety = checkWebhookUrl(value);
  if (!safety.ok) throw new ForbiddenException({ code: safety.code, message: safety.message });
  if (kind === 'sentinel_logs' && !isSentinelDceUrl(value)) {
    throw new ForbiddenException({
      code: 'SIEM_DCE_URL_INVALID',
      message: 'Sentinel endpoint must be a Data Collection Endpoint (https://<dce>.<region>.ingest.monitor.azure.com)',
    });
  }
  return value;
}

async function requireSiemAdmin(tx: TenantTransaction, context: TenantContext): Promise<void> {
  const [member] = await tx.select({ isAdmin: tenantMembers.isAdmin }).from(tenantMembers).where(and(
    eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
  ));
  if (!member?.isAdmin) {
    throw new ForbiddenException('SIEM administration is limited to tenant administrators');
  }
}

@Injectable()
export class SiemService {
  async listDestinations(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await requireSiemAdmin(tx, context);
      const rows = await tx.select().from(siemDestinations)
        .where(eq(siemDestinations.tenantId, context.tenantId)).orderBy(asc(siemDestinations.createdAt));
      return { destinations: rows.map(destinationView) };
    });
  }

  async createDestination(context: TenantContext, input: z.infer<typeof destinationCreateInput>) {
    const endpointUrl = normalizeDestinationEndpoint(input.kind, input.endpointUrl);
    const config = { ...input.config };
    if (input.kind === 'splunk_hec' && config.ackEnabled === true
      && typeof config.ackChannel !== 'string') {
      config.ackChannel = randomUUID();
    }
    return withTenantTransaction(context, async (tx) => {
      await requireSiemAdmin(tx, context);
      const [row] = await tx.insert(siemDestinations).values({
        tenantId: context.tenantId, name: input.name, kind: input.kind, enabled: input.enabled,
        endpointUrl, config,
        secretCiphertext: input.secret ? encryptWebhookSecret(input.secret) : null,
        filter: input.filter, redaction: input.redaction, policy: input.policy,
        rateLimitPerMinute: input.rateLimitPerMinute, createdBy: context.userId,
      }).returning();
      // Seed the fan-out cursor: 'now' starts at the creation instant
      // (the max uuid keeps same-instant earlier rows behind the
      // cursor); 'epoch' backfills the whole retention window.
      const seed = input.startFrom === 'epoch'
        ? { scanCreatedAt: '1970-01-01T00:00:00.000Z', scanId: '00000000-0000-0000-0000-000000000000' }
        : { scanCreatedAt: new Date().toISOString(), scanId: 'ffffffff-ffff-ffff-ffff-ffffffffffff' };
      await tx.insert(siemDestinationState).values({
        tenantId: context.tenantId, destinationId: row.id, ...seed,
      });
      await writeTenantAudit(tx, context, 'siem.destination.created', 'siem-destination', row.id,
        { kind: input.kind, startFrom: input.startFrom });
      return { destination: destinationView(row) };
    });
  }

  async updateDestination(context: TenantContext, id: string, input: z.infer<typeof destinationUpdateInput>) {
    return withTenantTransaction(context, async (tx) => {
      await requireSiemAdmin(tx, context);
      const [row] = await tx.select().from(siemDestinations)
        .where(and(eq(siemDestinations.tenantId, context.tenantId), eq(siemDestinations.id, id)));
      if (!row) throw new NotFoundException('SIEM destination not found');
      const patch: Partial<typeof siemDestinations.$inferInsert> = { updatedAt: new Date().toISOString() };
      if (input.name !== undefined) patch.name = input.name;
      if (input.endpointUrl !== undefined) patch.endpointUrl = normalizeDestinationEndpoint(row.kind, input.endpointUrl);
      if (input.enabled !== undefined) patch.enabled = input.enabled;
      if (input.config !== undefined) {
        const config = { ...input.config };
        if (row.kind === 'splunk_hec' && config.ackEnabled === true
          && typeof config.ackChannel !== 'string') config.ackChannel = randomUUID();
        patch.config = config;
      }
      if (input.secret === null) patch.secretCiphertext = null;
      else if (typeof input.secret === 'string') patch.secretCiphertext = encryptWebhookSecret(input.secret);
      if (input.filter !== undefined) patch.filter = input.filter;
      if (input.redaction !== undefined) patch.redaction = input.redaction;
      if (input.policy !== undefined) patch.policy = input.policy;
      if (input.rateLimitPerMinute !== undefined) patch.rateLimitPerMinute = input.rateLimitPerMinute;
      const [updated] = await tx.update(siemDestinations).set(patch)
        .where(and(eq(siemDestinations.tenantId, context.tenantId), eq(siemDestinations.id, id))).returning();
      await writeTenantAudit(tx, context, 'siem.destination.updated', 'siem-destination', id,
        { fields: Object.keys(input), secretChanged: input.secret !== undefined });
      return { destination: destinationView(updated) };
    });
  }

  async deleteDestination(context: TenantContext, id: string) {
    return withTenantTransaction(context, async (tx) => {
      await requireSiemAdmin(tx, context);
      const deleted = await tx.delete(siemDestinations)
        .where(and(eq(siemDestinations.tenantId, context.tenantId), eq(siemDestinations.id, id)))
        .returning({ id: siemDestinations.id });
      if (!deleted.length) throw new NotFoundException('SIEM destination not found');
      await writeTenantAudit(tx, context, 'siem.destination.deleted', 'siem-destination', id, {});
      return { deleted: true };
    });
  }

  async destinationStatus(context: TenantContext, id: string) {
    return withTenantTransaction(context, async (tx) => {
      await requireSiemAdmin(tx, context);
      const [row] = await tx.select().from(siemDestinations)
        .where(and(eq(siemDestinations.tenantId, context.tenantId), eq(siemDestinations.id, id)));
      if (!row) throw new NotFoundException('SIEM destination not found');
      const counts = await tx.select({
        status: siemDeliveries.status, n: sql<string>`count(*)::text`,
      }).from(siemDeliveries).where(and(
        eq(siemDeliveries.tenantId, context.tenantId), eq(siemDeliveries.destinationId, id),
      )).groupBy(siemDeliveries.status);
      const [latest] = await tx.select({
        lastSentAt: sql<string | null>`max(${siemDeliveries.sentAt})`,
        lastAcknowledgedAt: sql<string | null>`max(${siemDeliveries.acknowledgedAt})`,
        lastIndexedAt: sql<string | null>`max(${siemDeliveries.indexedAt})`,
      }).from(siemDeliveries).where(and(
        eq(siemDeliveries.tenantId, context.tenantId), eq(siemDeliveries.destinationId, id),
      ));
      const byStatus: Record<string, number> = {};
      for (const entry of counts) byStatus[entry.status] = Number(entry.n);
      return {
        destination: destinationView(row),
        deliveries: byStatus,
        lastSentAt: latest?.lastSentAt ?? null,
        lastAcknowledgedAt: latest?.lastAcknowledgedAt ?? null,
        lastIndexedAt: latest?.lastIndexedAt ?? null,
      };
    });
  }

  async listDeliveries(context: TenantContext, input: z.infer<typeof deliveriesQuery>) {
    return withTenantTransaction(context, async (tx) => {
      await requireSiemAdmin(tx, context);
      const where = and(
        eq(siemDeliveries.tenantId, context.tenantId),
        input.destinationId ? eq(siemDeliveries.destinationId, input.destinationId) : undefined,
        input.status ? eq(siemDeliveries.status, input.status) : undefined,
      );
      const rows = await tx.select().from(siemDeliveries).where(where)
        .orderBy(sql`${siemDeliveries.eventCreatedAt} DESC, ${siemDeliveries.id} DESC`)
        .limit(input.limit).offset(input.offset);
      const [total] = await tx.select({ n: sql<string>`count(*)::text` }).from(siemDeliveries).where(where);
      return {
        total: Number(total.n),
        deliveries: rows.map((row) => {
          const payload = row.payload as unknown as SiemEvent;
          return {
            id: row.id, destinationId: row.destinationId, eventId: row.eventId,
            action: payload.action, occurredAt: payload.occurred_at,
            status: row.status, attempts: row.attempts, lastError: row.lastError,
            lastHttpStatus: row.lastHttpStatus, nextAttemptAt: row.nextAttemptAt,
            sentAt: row.sentAt, acknowledgedAt: row.acknowledgedAt, indexedAt: row.indexedAt,
            createdAt: row.createdAt, updatedAt: row.updatedAt,
          };
        }),
      };
    });
  }

  async replayDelivery(context: TenantContext, deliveryId: string) {
    return withTenantTransaction(context, async (tx) => {
      await requireSiemAdmin(tx, context);
      const [row] = await tx.select().from(siemDeliveries)
        .where(and(eq(siemDeliveries.tenantId, context.tenantId), eq(siemDeliveries.id, deliveryId)));
      if (!row) throw new NotFoundException('SIEM delivery not found');
      if (!['dead', 'uncertain', 'permanent_failure'].includes(row.status)) {
        throw new ForbiddenException({ code: 'SIEM_REPLAY_NOT_ALLOWED', message: `A delivery in status ${row.status} cannot be replayed` });
      }
      await tx.update(siemDeliveries).set({
        status: 'pending', attempts: 0, nextAttemptAt: new Date().toISOString(),
        claimUntil: null, lastError: null, updatedAt: new Date().toISOString(),
      }).where(and(eq(siemDeliveries.tenantId, context.tenantId), eq(siemDeliveries.id, deliveryId)));
      await writeTenantAudit(tx, context, 'siem.delivery.replayed', 'siem-delivery', deliveryId,
        { destinationId: row.destinationId, eventId: row.eventId, fromStatus: row.status });
      return { replayed: true, status: 'pending' as const };
    });
  }

  async testDestination(context: TenantContext, id: string) {
    const destination = await withTenantTransaction(context, async (tx) => {
      await requireSiemAdmin(tx, context);
      const [row] = await tx.select().from(siemDestinations)
        .where(and(eq(siemDestinations.tenantId, context.tenantId), eq(siemDestinations.id, id)));
      if (!row) throw new NotFoundException('SIEM destination not found');
      return row;
    });
    const event: SiemEvent = {
      event_id: randomUUID(), tenant_id: context.tenantId, occurred_at: new Date().toISOString(),
      actor_id: context.userId, actor_name: null, action: 'siem.test', module: 'siem',
      target_type: 'siem-destination', target_id: destination.id, result: 'success',
      severity: 'low', source_category: 'session', correlation_id: null,
      schema_version: 1,
      detail: { synthetic: true, note: 'SIEM destination test event -- synthetic, not an audit record' },
    };
    let secret: string | null = null;
    if (destination.secretCiphertext) {
      try { secret = decryptWebhookSecret(destination.secretCiphertext); } catch { secret = null; }
    }
    const like: SiemDestinationLike = {
      id: destination.id, kind: destination.kind, endpointUrl: destination.endpointUrl,
      config: destination.config, secret,
    };
    const outcome = await sendSiemBatch([event], like, defaultSiemAdapterDeps);
    let ackConfirmed: boolean | null = null;
    if (outcome.ackId && outcome.ackChannel) {
      const confirmed = await pollSplunkAcks(like,
        [{ deliveryId: event.event_id, ackId: outcome.ackId, ackChannel: outcome.ackChannel }],
        defaultSiemAdapterDeps);
      ackConfirmed = confirmed.get(event.event_id) === true;
    }
    await withTenantTransaction(context, async (tx) => {
      await writeTenantAudit(tx, context, 'siem.destination.tested', 'siem-destination', id,
        { outcome: outcome.outcome, stage: outcome.stage, httpStatus: outcome.httpStatus });
    });
    return {
      outcome: outcome.outcome, stage: outcome.stage, httpStatus: outcome.httpStatus,
      errorType: outcome.errorType, ackId: outcome.ackId, ackConfirmed,
    };
  }

  async createPullToken(context: TenantContext, input: z.infer<typeof pullTokenCreateInput>) {
    const token = 'sba1_' + randomBytes(32).toString('base64url');
    return withTenantTransaction(context, async (tx) => {
      await requireSiemAdmin(tx, context);
      const [row] = await tx.insert(siemPullTokens).values({
        tenantId: context.tenantId, issuedBy: context.userId, label: input.label,
        secretHash: apiTokenHash(token), expiresAt: input.expiresAt ?? null,
      }).returning({
        id: siemPullTokens.id, label: siemPullTokens.label,
        expiresAt: siemPullTokens.expiresAt, createdAt: siemPullTokens.createdAt,
      });
      await writeTenantAudit(tx, context, 'siem.pull_token.created', 'siem-pull-token', row.id, { label: input.label });
      return { token, pullToken: row };
    });
  }

  async listPullTokens(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await requireSiemAdmin(tx, context);
      const rows = await tx.select({
        id: siemPullTokens.id, label: siemPullTokens.label, issuedBy: siemPullTokens.issuedBy,
        expiresAt: siemPullTokens.expiresAt, lastUsedAt: siemPullTokens.lastUsedAt,
        createdAt: siemPullTokens.createdAt, revokedAt: siemPullTokens.revokedAt,
      }).from(siemPullTokens).where(eq(siemPullTokens.tenantId, context.tenantId))
        .orderBy(asc(siemPullTokens.createdAt));
      return { pullTokens: rows };
    });
  }

  async revokePullToken(context: TenantContext, id: string) {
    return withTenantTransaction(context, async (tx) => {
      await requireSiemAdmin(tx, context);
      const updated = await tx.update(siemPullTokens).set({ revokedAt: new Date().toISOString() })
        .where(and(eq(siemPullTokens.tenantId, context.tenantId), eq(siemPullTokens.id, id),
          sql`${siemPullTokens.revokedAt} IS NULL`)).returning({ id: siemPullTokens.id });
      if (!updated.length) throw new NotFoundException('SIEM pull token not found');
      await writeTenantAudit(tx, context, 'siem.pull_token.revoked', 'siem-pull-token', id, {});
      return { revoked: true };
    });
  }
}

// ---------------------------------------------------------------------------
// Pull stream.
// ---------------------------------------------------------------------------

const pullAuditThrottle = new Map<string, number>();

function cursorParts(after: string | undefined): { at: string; id: string } | null {
  if (!after) return null;
  const split = after.lastIndexOf('|');
  if (split <= 0) return null;
  const at = after.slice(0, split);
  const id = after.slice(split + 1);
  if (Number.isNaN(Date.parse(at)) || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  return { at, id };
}

@Injectable()
export class SiemPullService {
  async pullEvents(context: TenantContext, input: z.infer<typeof pullQuery>) {
    const credential = context as { credentialKind?: string };
    if (credential.credentialKind !== 'siem-token') {
      throw new ForbiddenException('The SIEM Pull API requires a dedicated SIEM pull token (sba1_)');
    }
    const lagMs = Number(process.env.SIEM_PULL_VISIBILITY_LAG_MS ?? 5000);
    const visibleUntil = new Date(Date.now() - (Number.isFinite(lagMs) && lagMs >= 0 ? lagMs : 5000)).toISOString();
    const cursor = cursorParts(input.after);
    const result = await withTenantTransaction(context, async (tx) => {
      const rows = await tx.select().from(tenantAuditEvents).where(and(
        eq(tenantAuditEvents.tenantId, context.tenantId),
        sql`${tenantAuditEvents.action} NOT LIKE 'siem.%'`,
        sql`${tenantAuditEvents.createdAt} <= ${visibleUntil}::timestamptz`,
        input.from ? sql`${tenantAuditEvents.createdAt} >= ${input.from}::timestamptz` : undefined,
        input.to ? sql`${tenantAuditEvents.createdAt} < ${input.to}::timestamptz` : undefined,
        cursor ? sql`(${tenantAuditEvents.createdAt}, ${tenantAuditEvents.id}) > (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : undefined,
      )).orderBy(asc(tenantAuditEvents.createdAt), asc(tenantAuditEvents.id)).limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      const names = new Map<string, string>();
      for (const row of page) {
        if (names.has(row.actorId)) continue;
        const [user] = await tx.select({
          name: sql<string>`COALESCE(${users.displayName}, ${users.loginName}, ${users.email})`,
        }).from(users).where(and(eq(users.tenantId, context.tenantId), eq(users.id, row.actorId)));
        if (user) names.set(row.actorId, user.name);
      }
      const items = page.map((row) => toSiemEvent({
        id: row.id, tenantId: row.tenantId, actorId: row.actorId, action: row.action,
        targetType: row.targetType, targetId: row.targetId, detail: row.detail, createdAt: row.createdAt,
      }, names.get(row.actorId) ?? null, BASELINE_REDACTION));
      const last = page[page.length - 1];
      return {
        items,
        next: rows.length > input.limit && last ? `${last.createdAt}|${last.id}` : null,
      };
    });
    // Audit the pull itself (kintone parity: pulls are recorded in the
    // local audit). Throttled per tenant; the siem.* action keeps the
    // row out of every delivery loop.
    const lastAudit = pullAuditThrottle.get(context.tenantId) ?? 0;
    if (Date.now() - lastAudit >= 60_000) {
      pullAuditThrottle.set(context.tenantId, Date.now());
      await withTenantTransaction(context, async (tx) => {
        await writeTenantAudit(tx, context, 'siem.pull', 'tenant', context.tenantId,
          { returned: result.items.length });
      }).catch(() => undefined);
    }
    return result;
  }
}

@Controller('api/v1/siem')
@UseGuards(SessionGuard)
export class SiemController {
  constructor(private readonly siem: SiemService) {}

  @Get('destinations')
  listDestinations(@AuthenticatedTenant() context: TenantContext) { return this.siem.listDestinations(context); }

  @Post('destinations')
  createDestination(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.siem.createDestination(context, parseInput(destinationCreateInput, body));
  }

  @Patch('destinations/:id')
  updateDestination(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.siem.updateDestination(context, parseInput(identifier, id), parseInput(destinationUpdateInput, body));
  }

  @Delete('destinations/:id')
  deleteDestination(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.siem.deleteDestination(context, parseInput(identifier, id));
  }

  @Get('destinations/:id/status')
  destinationStatus(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.siem.destinationStatus(context, parseInput(identifier, id));
  }

  @Post('destinations/:id/test')
  @HttpCode(200)
  testDestination(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.siem.testDestination(context, parseInput(identifier, id));
  }

  @Get('deliveries')
  listDeliveries(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.siem.listDeliveries(context, parseInput(deliveriesQuery, query ?? {}));
  }

  @Post('deliveries/:id/replay')
  @HttpCode(200)
  replayDelivery(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.siem.replayDelivery(context, parseInput(identifier, id));
  }

  @Post('pull-tokens')
  createPullToken(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.siem.createPullToken(context, parseInput(pullTokenCreateInput, body));
  }

  @Get('pull-tokens')
  listPullTokens(@AuthenticatedTenant() context: TenantContext) { return this.siem.listPullTokens(context); }

  @Delete('pull-tokens/:id')
  revokePullToken(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.siem.revokePullToken(context, parseInput(identifier, id));
  }
}

@Controller('api/v1/siem')
@UseGuards(SessionGuard)
export class SiemPullController {
  constructor(private readonly pull: SiemPullService) {}

  @Get('audit-events')
  @SiemPullEndpoint()
  auditEvents(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.pull.pullEvents(context, parseInput(pullQuery, query ?? {}));
  }
}
