// B2-D X-W8: persistent per-application request metering.
//
// A pair of Fastify hooks at the same layer as the rate limiter in
// main.ts. Attribution is captured onRequest (BEFORE the rate limiter
// runs: a request it short-circuits with 429 never reaches later
// onRequest hooks, but onResponse still fires, so the outcome of a
// throttled request can only be recorded if its attribution was
// captured first -- installRequestMetering must be installed before
// installRateLimit). Outcomes are classified onResponse purely by
// status code: 429 = throttled, < 400 = succeeded, anything else =
// failed. Counts aggregate in memory per minute bucket and flush to
// app_request_counters_minute every 15 seconds; the worker rolls
// minute rows up to hourly and daily summaries (statistics-rollup.ts).
//
// Attribution contract (docs/app-statistics.md):
//   - an sb1_ API token attributes to the application the token is
//     bound to (the SessionGuard enforces the same binding);
//   - a session request under /apps/<uuid>/... attributes to that app;
//   - /search (global search) spans applications: attribution 'multi',
//     counted once, never fanned out into per-application rows;
//   - any other authenticated tenant request: attribution 'none';
//   - a request whose tenant cannot be resolved is not metered.
// Counts are statistics, not audit: the audit trail is never used to
// derive them, and a flush failure only loses the in-flight window.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  NO_APP_ID, sql, verifyApiToken, verifyOAuthToken, withTenantTransaction,
  type RequestAttribution,
} from '@suzubase/db';

const FLUSH_INTERVAL_MS = 15_000;
const TOKEN_CACHE_TTL_MS = 5 * 60_000;
const TOKEN_CACHE_NEGATIVE_TTL_MS = 30_000;
const MAINTENANCE_USER_ID = '00000000-0000-0000-0000-000000000000';

interface MeterContext { tenantId: string; attribution: RequestAttribution; appId: string }
interface Counter extends MeterContext {
  bucketStart: string;
  total: number; succeeded: number; failed: number; throttled: number;
}

// BATCH3-C X-W3 (U3-08): response-duration extension of this same
// pipeline -- same attribution, same minute buckets, same flush.
// Bucket upper bounds in milliseconds; the 12th bucket is the
// overflow (>= 15000ms). The performance surface estimates
// percentiles from these buckets; no per-request samples are stored.
export const DURATION_BUCKET_BOUNDS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 15000] as const;
export const DURATION_BUCKET_COUNT = DURATION_BUCKET_BOUNDS_MS.length + 1;

export function durationBucketIndex(durationMs: number): number {
  for (let index = 0; index < DURATION_BUCKET_BOUNDS_MS.length; index += 1) {
    if (durationMs < DURATION_BUCKET_BOUNDS_MS[index]) return index;
  }
  return DURATION_BUCKET_BOUNDS_MS.length;
}

interface DurationCounter extends Counter {
  totalMs: number; maxMs: number; buckets: number[];
}

const pending = new Map<string, Counter>();
const pendingDurations = new Map<string, DurationCounter>();
const tokenCache = new Map<string, { context?: MeterContext; expiresAt: number }>();

// The metering context rides on a WeakMap keyed by the request
// object (the api package does not depend on fastify's types; the
// host is described structurally below).
const requestContexts = new WeakMap<object, MeterContext>();
const requestStartedAt = new WeakMap<object, number>();

interface MeterRequest {
  headers: Record<string, unknown>;
  url: string;
}

export interface MeteringHost {
  addHook(hook: 'onRequest', handler: (request: MeterRequest) => Promise<void>): void;
  addHook(hook: 'onResponse', handler: (request: MeterRequest, reply: { statusCode: number }) => Promise<void>): void;
}

// Same verification contract as the rate limiter in main.ts (session
// JWTs only; claims are re-verified by the SessionGuard downstream,
// here they only scope the statistics bucket).
function verifySessionJwt(token: string, secret: string): { tenantId: string; userId: string } | undefined {
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const [head, body, signature] = parts;
    const expected = createHmac('sha256', secret).update(`${head}.${body}`).digest();
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (payload.iss !== 'suzubase' || payload.aud !== 'suzubase-session') return undefined;
    if (typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now()) return undefined;
    if (typeof payload.tenantId !== 'string' || typeof payload.sub !== 'string') return undefined;
    return { tenantId: payload.tenantId, userId: payload.sub };
  } catch {
    return undefined;
  }
}

const appPathPattern = /^\/apps\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i;

function pathAttribution(url: string): { attribution: RequestAttribution; appId: string } {
  const appMatch = appPathPattern.exec(url);
  if (appMatch) return { attribution: 'app', appId: appMatch[1].toLowerCase() };
  if (url === '/search' || url.startsWith('/search/')) return { attribution: 'multi', appId: NO_APP_ID };
  return { attribution: 'none', appId: NO_APP_ID };
}

async function resolveMeterContext(request: { headers: Record<string, unknown>; url: string }, sessionSecret: string): Promise<MeterContext | undefined> {
  const header = String(request.headers.authorization ?? '');
  if (!header.startsWith('Bearer ')) return undefined;
  const credential = header.slice('Bearer '.length).trim();
  const url = request.url.split('?')[0];
  if (credential.startsWith('sb1_')) {
    const cacheKey = createHash('sha256').update(credential).digest('hex');
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.context;
    const token = await verifyApiToken(credential).catch(() => undefined);
    const context = token ? { tenantId: token.tenantId, attribution: 'app' as const, appId: token.appId } : undefined;
    tokenCache.set(cacheKey, { context, expiresAt: Date.now() + (context ? TOKEN_CACHE_TTL_MS : TOKEN_CACHE_NEGATIVE_TTL_MS) });
    return context;
  }
  const claims = verifySessionJwt(credential, sessionSecret);
  if (claims) return { tenantId: claims.tenantId, ...pathAttribution(url) };
  // OAuth access tokens: tenant-scoped, application attribution from
  // the path (grants are not bound to a single application).
  const cacheKey = `oauth:${createHash('sha256').update(credential).digest('hex')}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.context;
  const oauth = await verifyOAuthToken(credential).catch(() => undefined);
  const context = oauth ? { tenantId: oauth.tenantId, ...pathAttribution(url) } : undefined;
  tokenCache.set(cacheKey, { context, expiresAt: Date.now() + (context ? TOKEN_CACHE_TTL_MS : TOKEN_CACHE_NEGATIVE_TTL_MS) });
  return context;
}

export async function flushRequestMeters(): Promise<void> {
  if (!pending.size && !pendingDurations.size) return;
  const rows = [...pending.values()];
  pending.clear();
  const durationRows = [...pendingDurations.values()];
  pendingDurations.clear();
  const byTenant = new Map<string, Counter[]>();
  for (const row of rows) {
    const list = byTenant.get(row.tenantId) ?? [];
    list.push(row);
    byTenant.set(row.tenantId, list);
  }
  const durationsByTenant = new Map<string, DurationCounter[]>();
  for (const row of durationRows) {
    const list = durationsByTenant.get(row.tenantId) ?? [];
    list.push(row);
    durationsByTenant.set(row.tenantId, list);
  }
  const tenantIds = new Set([...byTenant.keys(), ...durationsByTenant.keys()]);
  for (const tenantId of tenantIds) {
    const tenantRows = byTenant.get(tenantId) ?? [];
    const tenantDurations = durationsByTenant.get(tenantId) ?? [];
    try {
      await withTenantTransaction({ tenantId, userId: MAINTENANCE_USER_ID }, async (tx) => {
        if (tenantRows.length) {
          const values = tenantRows.map((row) => sql`(${tenantId}::uuid, ${row.attribution}, ${row.appId}::uuid, ${row.bucketStart}::timestamptz, ${row.total}, ${row.succeeded}, ${row.failed}, ${row.throttled})`);
          await tx.execute(sql`
            INSERT INTO app_request_counters_minute (tenant_id, attribution, app_id, bucket_start, total, succeeded, failed, throttled)
            VALUES ${sql.join(values, sql`, `)}
            ON CONFLICT (tenant_id, attribution, app_id, bucket_start) DO UPDATE SET
              total = app_request_counters_minute.total + EXCLUDED.total,
              succeeded = app_request_counters_minute.succeeded + EXCLUDED.succeeded,
              failed = app_request_counters_minute.failed + EXCLUDED.failed,
              throttled = app_request_counters_minute.throttled + EXCLUDED.throttled
          `);
        }
        if (tenantDurations.length) {
          // X-W3: duration rows ride the SAME per-tenant transaction
          // as the counters, so the two stores can never diverge by
          // a flush boundary. The X-W8 tables above are untouched.
          const durationValues = tenantDurations.map((row) => sql`(${tenantId}::uuid, ${row.attribution}, ${row.appId}::uuid, ${row.bucketStart}::timestamptz, ${row.total}, ${row.succeeded}, ${row.failed}, ${row.throttled}, ${row.totalMs}, ${row.maxMs}, ARRAY[${sql.join(row.buckets.map((value) => sql`${value}::bigint`), sql`, `)}]::bigint[])`);
          await tx.execute(sql`
            INSERT INTO app_request_duration_minute (tenant_id, attribution, app_id, bucket_start, total, succeeded, failed, throttled, total_ms, max_ms, buckets)
            VALUES ${sql.join(durationValues, sql`, `)}
            ON CONFLICT (tenant_id, attribution, app_id, bucket_start) DO UPDATE SET
              total = app_request_duration_minute.total + EXCLUDED.total,
              succeeded = app_request_duration_minute.succeeded + EXCLUDED.succeeded,
              failed = app_request_duration_minute.failed + EXCLUDED.failed,
              throttled = app_request_duration_minute.throttled + EXCLUDED.throttled,
              total_ms = app_request_duration_minute.total_ms + EXCLUDED.total_ms,
              max_ms = GREATEST(app_request_duration_minute.max_ms, EXCLUDED.max_ms),
              buckets = (SELECT ARRAY(SELECT a + b FROM unnest(app_request_duration_minute.buckets, EXCLUDED.buckets) AS pair(a, b)))
          `);
        }
        if (tenantRows.length) {
          const coverageStart = tenantRows.reduce((min, row) => (row.bucketStart < min ? row.bucketStart : min), tenantRows[0].bucketStart);
          await tx.execute(sql`
            INSERT INTO statistics_metering_state (tenant_id, coverage_start)
            VALUES (${tenantId}::uuid, ${coverageStart}::timestamptz)
            ON CONFLICT (tenant_id) DO UPDATE SET
              coverage_start = LEAST(statistics_metering_state.coverage_start, EXCLUDED.coverage_start),
              updated_at = now()
          `);
        }
      });
    } catch (error) {
      console.warn('request metering flush failed', { tenantId, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

export function installRequestMetering(instance: MeteringHost, sessionSecret: string): void {
  instance.addHook('onRequest', async (request) => {
    requestStartedAt.set(request, performance.now());
    const url = request.url.split('?')[0];
    if (url === '/health' || url.startsWith('/docs')) return;
    const context = await resolveMeterContext(request, sessionSecret).catch(() => undefined);
    if (context) requestContexts.set(request, context);
  });
  instance.addHook('onResponse', async (request, reply) => {
    const context = requestContexts.get(request);
    if (!context) return;
    const bucketStart = new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString();
    const key = `${context.tenantId}|${context.attribution}|${context.appId}|${bucketStart}`;
    const counter = pending.get(key) ?? { ...context, bucketStart, total: 0, succeeded: 0, failed: 0, throttled: 0 };
    counter.total += 1;
    if (reply.statusCode === 429) counter.throttled += 1;
    else if (reply.statusCode < 400) counter.succeeded += 1;
    else counter.failed += 1;
    pending.set(key, counter);
    // X-W3: the same classification feeds the duration aggregate.
    const started = requestStartedAt.get(request);
    if (started !== undefined) {
      const durationMs = Math.max(0, Math.round(performance.now() - started));
      const duration = pendingDurations.get(key) ?? {
        ...context, bucketStart, total: 0, succeeded: 0, failed: 0, throttled: 0,
        totalMs: 0, maxMs: 0, buckets: new Array<number>(DURATION_BUCKET_COUNT).fill(0),
      };
      duration.total += 1;
      if (reply.statusCode === 429) duration.throttled += 1;
      else if (reply.statusCode < 400) duration.succeeded += 1;
      else duration.failed += 1;
      duration.totalMs += durationMs;
      duration.maxMs = Math.max(duration.maxMs, durationMs);
      duration.buckets[durationBucketIndex(durationMs)] += 1;
      pendingDurations.set(key, duration);
    }
  });
  const timer = setInterval(() => { void flushRequestMeters(); }, FLUSH_INTERVAL_MS);
  timer.unref();
  // N4 HYG-F1: no signal listeners here. A flush-only SIGTERM/SIGINT
  // listener suppresses the default termination and the process then
  // never exits (the hygiene batch root-caused SEG3-HANG to exactly
  // this). Shutdown is owned by the process bootstrap (main.ts): it
  // closes the HTTP server first, then awaits flushRequestMeters()
  // under a hard deadline before exiting.
}
