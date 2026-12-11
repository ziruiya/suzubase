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
} from '@suzubase/db';
import { dayStartUtc, localDateOf, nextLocalDate } from './statistics-time';

const HOURLY_RETENTION_MS = 90 * 24 * 3_600_000;
const DAILY_RETENTION_DAYS = 400;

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
