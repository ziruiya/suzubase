// B2-D X-W8: metering rollup, run from the worker maintenance loop.
// Move semantics keep every step exactly-once and idempotent: a source
// row is deleted in the same transaction that adds its counts into the
// coarser table, so re-running a cycle (or crashing mid-cycle) can
// never double-count or lose a bucket.
//   minute -> hourly : every bucket in a closed hour
//   hourly + minute -> daily : every bucket before the start of the
//     tenant's current local day (day boundary = tenants.timeZone via
//     statistics-time.ts, the contract III definition)
// Retention: hourly buckets 90 days, daily rows 400 days (minute rows
// never outlive their move into hourly).
import {
  eq, maintenanceTenants, sql, tenants, withTenantTransaction,
  type TenantTransaction,
} from '@suzubase/db';
import { dayStartUtc, localDateOf, nextLocalDate } from './statistics-time';

const HOURLY_RETENTION_MS = 90 * 24 * 3_600_000;
const DAILY_RETENTION_DAYS = 400;
// BATCH3-C X-W3 (U3-08 frozen retention): duration minute rows live
// 7 days, duration hourly aggregates 90 days.
const DURATION_MINUTE_RETENTION_MS = 7 * 24 * 3_600_000;
// Hygiene batch (B3C-P3-1): each cycle also rescans this window below
// the watermark and REPLACES those hours' aggregates with the current
// minute-row sums. A minute row flushed after its hour was already
// aggregated (the flush interval straddling the hour boundary) used
// to fall outside both sides of the performance read split and was
// never counted; the rescan folds it in. Replace semantics keep the
// invariant: an hour's hourly row always equals the sum of its
// retained minute rows, so re-running can never double-count. The
// window (2h) dwarfs the 15s flush interval; a row delayed longer
// than that cannot exist while the API process lives (its pending
// counters are in memory), and process death loses pending counters
// outright -- the metering module's documented semantics, unchanged.
const DURATION_ROLLUP_RESCAN_MS = 2 * 3_600_000;
const DURATION_HOURLY_RETENTION_MS = 90 * 24 * 3_600_000;

async function rollupTenant(tenantId: string, userId: string, now: Date): Promise<void> {
  await withTenantTransaction({ tenantId, userId }, async (tx) => {
    const [tenant] = await tx.select({ timeZone: tenants.timeZone }).from(tenants)
      .where(eq(tenants.id, tenantId));
    const timeZone = tenant?.timeZone ?? 'Asia/Tokyo';

    await tx.execute(sql`
      INSERT INTO app_request_counters_hourly (tenant_id, attribution, app_id, bucket_start, total, succeeded, failed, throttled)
      SELECT tenant_id, attribution, app_id, date_trunc('hour', bucket_start),
             sum(total), sum(succeeded), sum(failed), sum(throttled)
      FROM app_request_counters_minute
      WHERE bucket_start < date_trunc('hour', now())
      GROUP BY tenant_id, attribution, app_id, date_trunc('hour', bucket_start)
      ON CONFLICT (tenant_id, attribution, app_id, bucket_start) DO UPDATE SET
        total = app_request_counters_hourly.total + EXCLUDED.total,
        succeeded = app_request_counters_hourly.succeeded + EXCLUDED.succeeded,
        failed = app_request_counters_hourly.failed + EXCLUDED.failed,
        throttled = app_request_counters_hourly.throttled + EXCLUDED.throttled
    `);
    await tx.execute(sql`
      DELETE FROM app_request_counters_minute WHERE bucket_start < date_trunc('hour', now())
    `);

    const todayLocal = localDateOf(now, timeZone);
    const todayStart = dayStartUtc(todayLocal, timeZone);
    const closedDays = await tx.execute(sql`
      SELECT DISTINCT (bucket_start AT TIME ZONE ${timeZone})::date::text AS local_date
      FROM (
        SELECT bucket_start FROM app_request_counters_hourly WHERE bucket_start < ${todayStart.toISOString()}::timestamptz
        UNION ALL
        SELECT bucket_start FROM app_request_counters_minute WHERE bucket_start < ${todayStart.toISOString()}::timestamptz
      ) pending_days
    `) as unknown as { rows: { local_date: string }[] };
    for (const { local_date: localDate } of closedDays.rows) {
      const start = dayStartUtc(localDate, timeZone);
      const end = dayStartUtc(nextLocalDate(localDate), timeZone);
      await tx.execute(sql`
        INSERT INTO app_request_counters_daily (tenant_id, attribution, app_id, local_date, day_start_utc, time_zone, total, succeeded, failed, throttled)
        SELECT tenant_id, attribution, app_id, ${localDate}::date, ${start.toISOString()}::timestamptz, ${timeZone},
               sum(total), sum(succeeded), sum(failed), sum(throttled)
        FROM (
          SELECT tenant_id, attribution, app_id, total, succeeded, failed, throttled
          FROM app_request_counters_hourly
          WHERE bucket_start >= ${start.toISOString()}::timestamptz AND bucket_start < ${end.toISOString()}::timestamptz
          UNION ALL
          SELECT tenant_id, attribution, app_id, total, succeeded, failed, throttled
          FROM app_request_counters_minute
          WHERE bucket_start >= ${start.toISOString()}::timestamptz AND bucket_start < ${end.toISOString()}::timestamptz
        ) day_buckets
        GROUP BY tenant_id, attribution, app_id
        ON CONFLICT (tenant_id, attribution, app_id, local_date) DO UPDATE SET
          total = app_request_counters_daily.total + EXCLUDED.total,
          succeeded = app_request_counters_daily.succeeded + EXCLUDED.succeeded,
          failed = app_request_counters_daily.failed + EXCLUDED.failed,
          throttled = app_request_counters_daily.throttled + EXCLUDED.throttled
      `);
      await tx.execute(sql`
        DELETE FROM app_request_counters_hourly
        WHERE bucket_start >= ${start.toISOString()}::timestamptz AND bucket_start < ${end.toISOString()}::timestamptz
      `);
      await tx.execute(sql`
        DELETE FROM app_request_counters_minute
        WHERE bucket_start >= ${start.toISOString()}::timestamptz AND bucket_start < ${end.toISOString()}::timestamptz
      `);
    }

    await rollupDurationsTx(tx, tenantId, now);

    const hourlyCutoff = new Date(now.getTime() - HOURLY_RETENTION_MS).toISOString();
    await tx.execute(sql`
      DELETE FROM app_request_counters_hourly WHERE bucket_start < ${hourlyCutoff}::timestamptz
    `);
    const dailyCutoffDate = localDateOf(new Date(now.getTime() - DAILY_RETENTION_DAYS * 24 * 3_600_000), timeZone);
    await tx.execute(sql`
      DELETE FROM app_request_counters_daily WHERE local_date < ${dailyCutoffDate}::date
    `);
  });
}

interface DurationMinuteRow {
  attribution: string; app_id: string; bucket_start: Date | string;
  total: string | number; succeeded: string | number; failed: string | number;
  throttled: string | number; total_ms: string | number; max_ms: number; buckets: (string | number)[];
}

/**
 * BATCH3-C X-W3: duration hourly build. Unlike the counters' move
 * semantics, minute duration rows are RETAINED (7 days), so the
 * hourly build is watermark-based and exactly-once: every closed
 * hour strictly before the watermark in app_request_duration_state
 * has been aggregated. Aggregation runs in JS because the histogram
 * buckets need element-wise sums; the per-cycle volume is bounded
 * (one tenant's newly closed hours plus the B3C-P3-1 rescan window
 * below the watermark, whose hours are re-derived by replacement).
 */
async function rollupDurationsTx(
  tx: TenantTransaction, tenantId: string, now: Date,
): Promise<void> {
  const horizon = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000);
  const stateResult = await tx.execute(sql`
    SELECT hour_watermark FROM app_request_duration_state WHERE tenant_id = ${tenantId}::uuid
  `) as unknown as { rows: { hour_watermark: Date | string | null }[] };
  let watermark = stateResult.rows[0]?.hour_watermark
    ? new Date(stateResult.rows[0].hour_watermark) : null;
  if (!watermark) {
    const firstResult = await tx.execute(sql`
      SELECT date_trunc('hour', min(bucket_start)) AS first_hour FROM app_request_duration_minute
      WHERE tenant_id = ${tenantId}::uuid
    `) as unknown as { rows: { first_hour: Date | string | null }[] };
    watermark = firstResult.rows[0]?.first_hour ? new Date(firstResult.rows[0].first_hour) : horizon;
  }
  if (watermark <= horizon) {
    const rescanStart = new Date(watermark.getTime() - DURATION_ROLLUP_RESCAN_MS);
    const minuteResult = await tx.execute(sql`
      SELECT attribution, app_id, bucket_start, total, succeeded, failed, throttled, total_ms, max_ms, buckets
      FROM app_request_duration_minute
      WHERE bucket_start >= ${rescanStart.toISOString()}::timestamptz
        AND bucket_start < ${horizon.toISOString()}::timestamptz
      ORDER BY bucket_start
    `) as unknown as { rows: DurationMinuteRow[] };
    interface HourAggregate {
      total: bigint; succeeded: bigint; failed: bigint; throttled: bigint;
      totalMs: bigint; maxMs: number; buckets: bigint[];
    }
    const hours = new Map<string, HourAggregate>();
    for (const row of minuteResult.rows) {
      const hour = new Date(new Date(row.bucket_start).getTime());
      hour.setUTCMinutes(0, 0, 0);
      const key = `${row.attribution}|${row.app_id}|${hour.toISOString()}`;
      const aggregate = hours.get(key) ?? {
        total: 0n, succeeded: 0n, failed: 0n, throttled: 0n,
        totalMs: 0n, maxMs: 0, buckets: new Array<bigint>(12).fill(0n),
      };
      aggregate.total += BigInt(row.total);
      aggregate.succeeded += BigInt(row.succeeded);
      aggregate.failed += BigInt(row.failed);
      aggregate.throttled += BigInt(row.throttled);
      aggregate.totalMs += BigInt(row.total_ms);
      aggregate.maxMs = Math.max(aggregate.maxMs, Number(row.max_ms));
      row.buckets.forEach((value, index) => { aggregate.buckets[index] += BigInt(value); });
      hours.set(key, aggregate);
    }
    const watermarkIso = watermark.toISOString();
    for (const [key, aggregate] of hours) {
      const [attribution, appId, hourIso] = key.split('|');
      const bucketValues = aggregate.buckets.map((value) => sql`${value.toString()}::bigint`);
      if (hourIso < watermarkIso) {
        // Rescan window: this hour was already aggregated. Replace
        // its row with the current minute-row sums so a minute row
        // flushed late is folded in exactly once (B3C-P3-1).
        await tx.execute(sql`
          INSERT INTO app_request_duration_hourly (tenant_id, attribution, app_id, bucket_start, total, succeeded, failed, throttled, total_ms, max_ms, buckets)
          VALUES (${tenantId}::uuid, ${attribution}, ${appId}::uuid, ${hourIso}::timestamptz,
            ${aggregate.total.toString()}::bigint, ${aggregate.succeeded.toString()}::bigint,
            ${aggregate.failed.toString()}::bigint, ${aggregate.throttled.toString()}::bigint,
            ${aggregate.totalMs.toString()}::bigint, ${aggregate.maxMs},
            ARRAY[${sql.join(bucketValues, sql`, `)}]::bigint[])
          ON CONFLICT (tenant_id, attribution, app_id, bucket_start) DO UPDATE SET
            total = EXCLUDED.total,
            succeeded = EXCLUDED.succeeded,
            failed = EXCLUDED.failed,
            throttled = EXCLUDED.throttled,
            total_ms = EXCLUDED.total_ms,
            max_ms = EXCLUDED.max_ms,
            buckets = EXCLUDED.buckets
        `);
        continue;
      }
      await tx.execute(sql`
        INSERT INTO app_request_duration_hourly (tenant_id, attribution, app_id, bucket_start, total, succeeded, failed, throttled, total_ms, max_ms, buckets)
        VALUES (${tenantId}::uuid, ${attribution}, ${appId}::uuid, ${hourIso}::timestamptz,
          ${aggregate.total.toString()}::bigint, ${aggregate.succeeded.toString()}::bigint,
          ${aggregate.failed.toString()}::bigint, ${aggregate.throttled.toString()}::bigint,
          ${aggregate.totalMs.toString()}::bigint, ${aggregate.maxMs},
          ARRAY[${sql.join(bucketValues, sql`, `)}]::bigint[])
        ON CONFLICT (tenant_id, attribution, app_id, bucket_start) DO UPDATE SET
          total = app_request_duration_hourly.total + EXCLUDED.total,
          succeeded = app_request_duration_hourly.succeeded + EXCLUDED.succeeded,
          failed = app_request_duration_hourly.failed + EXCLUDED.failed,
          throttled = app_request_duration_hourly.throttled + EXCLUDED.throttled,
          total_ms = app_request_duration_hourly.total_ms + EXCLUDED.total_ms,
          max_ms = GREATEST(app_request_duration_hourly.max_ms, EXCLUDED.max_ms),
          buckets = (SELECT ARRAY(SELECT a + b FROM unnest(app_request_duration_hourly.buckets, EXCLUDED.buckets) AS pair(a, b)))
      `);
    }
    await tx.execute(sql`
      INSERT INTO app_request_duration_state (tenant_id, hour_watermark)
      VALUES (${tenantId}::uuid, ${horizon.toISOString()}::timestamptz)
      ON CONFLICT (tenant_id) DO UPDATE SET
        hour_watermark = EXCLUDED.hour_watermark, updated_at = now()
    `);
  }
  const minuteCutoff = new Date(now.getTime() - DURATION_MINUTE_RETENTION_MS).toISOString();
  await tx.execute(sql`
    DELETE FROM app_request_duration_minute WHERE bucket_start < ${minuteCutoff}::timestamptz
  `);
  const durationHourlyCutoff = new Date(now.getTime() - DURATION_HOURLY_RETENTION_MS).toISOString();
  await tx.execute(sql`
    DELETE FROM app_request_duration_hourly WHERE bucket_start < ${durationHourlyCutoff}::timestamptz
  `);
}

/** Standalone duration rollup (tests; the worker path runs it inside
 * rollupStatistics via rollupTenant). */
export async function rollupDurations(now = new Date()): Promise<void> {
  for (const context of await maintenanceTenants()) {
    await withTenantTransaction({ tenantId: context.tenantId, userId: context.userId }, async (tx) => {
      await rollupDurationsTx(tx, context.tenantId, now);
    }).catch((error: unknown) => {
      console.warn('duration rollup failed', {
        tenantId: context.tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
}

export async function rollupStatistics(now = new Date()): Promise<void> {
  for (const context of await maintenanceTenants()) {
    await rollupTenant(context.tenantId, context.userId, now).catch((error: unknown) => {
      console.warn('statistics rollup failed', {
        tenantId: context.tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
}
