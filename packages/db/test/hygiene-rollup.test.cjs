'use strict';
// Hygiene batch directed tests for the statistics rollups.
// - B2D-P3-1 (X-W8 counters): the rollup's exactly-once property was
//   proven by code reading at B2-D review time but had no automated
//   test. These cases pin it: repeated runs never double-count, and
//   the daily step splits buckets at the tenant time zone's day
//   boundary.
// - B3C-P3-1 (X-W3 durations): a minute row flushed after its hour
//   was already aggregated used to fall outside both sides of the
//   performance read split (minute rows serve >= watermark, hourly
//   rows serve < watermark, and the row was in neither). The rollup
//   rescan window below the watermark must fold it in, exactly once.
// Both suites drive the real rollup entry points with the real clock
// so the assertions hold whether the calls below or the shared
// worker's maintenance cycle performs a given step: every property
// asserted is an end-state invariant of the rollup itself.
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { test } = require('node:test');
const { configureRuntime, provision, waitFor } = require('./support.cjs');
const { rollupDurations, rollupStatistics } = require('../../../apps/api/dist/statistics-rollup.js');

configureRuntime();

const NO_APP = '00000000-0000-0000-0000-000000000000';

// XW5R-P3-1 family (hygiene batch 2026-12-14): a rollup pass walks
// EVERY tenant on the shared database and isolates per-tenant
// failures, so a fixed number of bare calls is not a readiness
// contract -- on a loaded database one pass can take minutes and this
// tenant's step can sit behind other tenants' work (an isolated
// pre-batch run measured 78s for one pass). Converge by end state
// through support.cjs waitFor; the assertions after convergence keep
// their full strength, and one extra pass after convergence proves
// the exactly-once property this suite exists to pin.
async function rollupUntil(description, rollup, read) {
  return waitFor(description, async () => {
    await rollup(new Date());
    return read();
  }, { timeoutMs: 300_000, intervalMs: 500 });
}

async function db(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function seedCounterMinute(client, tenantId, bucketStart, total) {
  await client.query(
    `INSERT INTO app_request_counters_minute (tenant_id, attribution, app_id, bucket_start, total, succeeded, failed, throttled)
     VALUES ($1, 'none', $2, $3::timestamptz, $4, $4, 0, 0)`,
    [tenantId, NO_APP, bucketStart.toISOString(), total]);
}

async function seedDurationMinute(client, tenantId, bucketStart, total, totalMs, maxMs) {
  const buckets = new Array(12).fill(0);
  buckets[0] = total;
  await client.query(
    `INSERT INTO app_request_duration_minute (tenant_id, attribution, app_id, bucket_start, total, succeeded, failed, throttled, total_ms, max_ms, buckets)
     VALUES ($1, 'none', $2, $3::timestamptz, $4, $4, 0, 0, $5, $6, $7::bigint[])`,
    [tenantId, NO_APP, bucketStart.toISOString(), total, totalMs, maxMs, `{${buckets.join(',')}}`]);
}

test('HYG-B2D-1 counters rollup: repeated runs never double-count (move semantics)', async () => {
  const owner = await provision();
  const hour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 - 2 * 3_600_000);
  await db(async (client) => {
    await seedCounterMinute(client, owner.tenantId, new Date(hour.getTime() + 10 * 60_000), 7);
    await seedCounterMinute(client, owner.tenantId, new Date(hour.getTime() + 20 * 60_000), 8);
  });
  // The conserved quantity is the seeded sum across hourly + daily:
  // the seeded hour is two hours ago, so when this suite runs in the
  // first hours after the tenant's local midnight that hour already
  // belongs to a CLOSED local day and the same pass moves it through
  // hourly into the daily rows. (The pre-hygiene version of this
  // test asserted the hourly total alone and was silently
  // time-of-day dependent for the same reason.)
  const readState = () => db(async (client) => {
    const minute = await client.query(
      'SELECT count(*)::int AS n FROM app_request_counters_minute WHERE tenant_id = $1', [owner.tenantId]);
    const hourly = await client.query(
      'SELECT coalesce(sum(total), 0)::int AS total FROM app_request_counters_hourly WHERE tenant_id = $1', [owner.tenantId]);
    const daily = await client.query(
      'SELECT coalesce(sum(total), 0)::int AS total FROM app_request_counters_daily WHERE tenant_id = $1', [owner.tenantId]);
    return { minute: minute.rows[0].n, total: hourly.rows[0].total + daily.rows[0].total };
  });
  const converged = await rollupUntil('HYG-B2D-1 counters converge', rollupStatistics, async () => {
    const state = await readState();
    return state.minute === 0 && state.total === 15 ? state : null;
  });
  assert.equal(converged.minute, 0, 'minute rows are moved out by the rollup');
  assert.equal(converged.total, 15, 'the seeded sum is conserved across hourly + daily');
  await rollupStatistics(new Date());
  const state = await readState();
  assert.equal(state.minute, 0, 'minute rows stay moved out after another run');
  assert.equal(state.total, 15, 'the conserved total is unchanged by another run (never double-counts)');
});

test('HYG-B2D-2 counters rollup: the daily step splits at the tenant time zone day boundary', async () => {
  const owner = await provision();
  // The provisioned tenant defaults to Asia/Tokyo. Local date D is
  // two days before today (JST); 23:30 JST on D is 14:30 UTC and
  // 00:30 JST on D+1 is 15:30 UTC -- two instants on one UTC date
  // that straddle the local midnight.
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const part = (type) => Number(parts.find((entry) => entry.type === type).value);
  const dUtc = Date.UTC(part('year'), part('month') - 1, part('day')) - 2 * 86_400_000;
  const d = new Date(dUtc);
  const dLabel = d.toISOString().slice(0, 10);
  const dNextLabel = new Date(dUtc + 86_400_000).toISOString().slice(0, 10);
  const beforeMidnight = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 14, 30));
  const afterMidnight = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 15, 30));
  await db(async (client) => {
    await seedCounterMinute(client, owner.tenantId, beforeMidnight, 3);
    await seedCounterMinute(client, owner.tenantId, afterMidnight, 4);
  });
  const expected = [
    { local_date: dLabel, total: 3 },
    { local_date: dNextLabel, total: 4 },
  ];
  const daily = await rollupUntil('HYG-B2D-2 daily split converges', rollupStatistics, async () => {
    const result = await db((client) => client.query(
      'SELECT local_date::text AS local_date, total::int AS total FROM app_request_counters_daily WHERE tenant_id = $1 ORDER BY local_date',
      [owner.tenantId]));
    return JSON.stringify(result.rows) === JSON.stringify(expected) ? result : null;
  });
  assert.deepEqual(daily.rows, expected);
});

test('HYG-B3C-1 duration rollup: a minute row flushed after its hour closed is folded in by the rescan, exactly once', async () => {
  const owner = await provision();
  // The previous (just closed) hour: inside the rescan envelope no
  // matter when the shared worker last advanced this tenant's
  // watermark (at most the current hour start).
  const hour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000);
  await db((client) => seedDurationMinute(client, owner.tenantId, new Date(hour.getTime() + 10 * 60_000), 10, 1000, 200));
  const readHourly = () => db((client) => client.query(
    `SELECT total::int AS total, total_ms::int AS total_ms, max_ms, buckets[1]::int AS bucket0
     FROM app_request_duration_hourly WHERE tenant_id = $1 AND bucket_start = $2::timestamptz`,
    [owner.tenantId, hour.toISOString()]));
  const first = await rollupUntil('HYG-B3C-1 closed hour converges', rollupDurations, async () => {
    const result = await readHourly();
    return result.rows[0]?.total === 10 ? result : null;
  });
  assert.equal(first.rows[0]?.total, 10, 'the closed hour is aggregated');
  // The late flush (B3C-P3-1): a minute row belonging to the closed
  // hour lands only now, below the watermark.
  await db((client) => seedDurationMinute(client, owner.tenantId, new Date(hour.getTime() + 59 * 60_000), 5, 500, 300));
  await rollupUntil('HYG-B3C-1 late row converges', rollupDurations, async () => {
    const result = await readHourly();
    return result.rows[0]?.total === 15 ? result : null;
  });
  await rollupDurations(new Date());
  const hourly = await readHourly();
  assert.deepEqual(hourly.rows, [{ total: 15, total_ms: 1500, max_ms: 300, bucket0: 15 }],
    'the late row is folded in exactly once across repeated cycles');
});
