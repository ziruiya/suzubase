// BATCH3-C X-W3: performance surface over the X-W8 metering store
// extended with durations (U3-08). Includes the cross-batch duty:
// the same flush feeds counters and durations, and the X-W8 read
// behaviour is unchanged (batch2d-statistics is re-run alongside).
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

async function db(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

const BUCKETS = (hot) => {
  const buckets = new Array(12).fill(0);
  buckets[hot.index] = hot.count;
  return buckets;
};

test('B3C W3-01 performance surface: admin only, honest empty shape for a fresh tenant', async () => {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const member = await provision({ tenantId: admin.tenantId });
  const memberToken = await login(member);
  await expectRequest(403, '/tenant/performance', { token: memberToken });
  const reply = await expectRequest(200, '/tenant/performance', { token: adminToken });
  assert.equal(reply.meta.meteringStatus, 'unknown');
  assert.equal(reply.meta.durationWatermark, null);
  assert.deepEqual(reply.series, []);
  assert.deepEqual(reply.apps, []);
  assert.equal(reply.distribution.total, '0');
  assert.equal(reply.distribution.buckets.length, 12);
  assert.deepEqual(reply.hints, []);
});

test('B3C W3-02 metering: durations flush with the counters and agree exactly (X-W8 cross-check)', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const app = await createApp(token, 'w3meter');
  await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  for (let i = 0; i < 4; i += 1) {
    await expectRequest(200, '/apps/' + app.id, { token });
  }
  const deadline = Date.now() + 40_000;
  let counters = 0;
  let durations = 0;
  let bucketSum = 0;
  while (Date.now() < deadline) {
    const rows = await db(async (client) => {
      const counter = await client.query(
        "SELECT coalesce(sum(total),0)::int AS total FROM app_request_counters_minute WHERE tenant_id = $1 AND attribution = 'app' AND app_id = $2",
        [admin.tenantId, app.id]);
      const duration = await client.query(
        "SELECT coalesce(sum(total),0)::int AS total, coalesce(sum(bucket_sum),0)::int AS bucket_sum FROM (SELECT total, (SELECT sum(v) FROM unnest(buckets) AS v) AS bucket_sum FROM app_request_duration_minute WHERE tenant_id = $1 AND attribution = 'app' AND app_id = $2) rows",
        [admin.tenantId, app.id]);
      return { counter: counter.rows[0].total, duration: duration.rows[0] };
    });
    counters = rows.counter;
    durations = rows.duration.total;
    bucketSum = rows.duration.bucket_sum;
    if (counters >= 4 && durations === counters) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.ok(counters >= 4, `counters recorded the app requests (got ${counters})`);
  assert.equal(durations, counters, 'duration totals equal counter totals: one pipeline, one flush');
  assert.equal(bucketSum, durations, 'histogram buckets sum to the request total');
  // The performance surface now reports the application.
  const reply = await expectRequest(200, '/tenant/performance', { token });
  const entry = reply.apps.find((item) => item.appId === app.id);
  assert.ok(entry, 'performance surface lists the metered application');
  assert.ok(BigInt(entry.total) >= 4n);
  assert.ok(entry.avgMs >= 0 && entry.maxMs >= entry.avgMs);
});

test('B3C W3-03 performance surface: seeded aggregates, distribution and hints', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const app = await createApp(token, 'w3seeded');
  await db(async (client) => {
    await client.query(
      `INSERT INTO statistics_metering_state (tenant_id, coverage_start) VALUES ($1, now() - interval '2 days')
       ON CONFLICT (tenant_id) DO UPDATE SET coverage_start = LEAST(statistics_metering_state.coverage_start, EXCLUDED.coverage_start)`,
      [admin.tenantId]);
    // 40 requests averaging 2000ms, all inside the 1000-2500ms bucket.
    await client.query(
      `INSERT INTO app_request_duration_minute (tenant_id, attribution, app_id, bucket_start, total, succeeded, failed, throttled, total_ms, max_ms, buckets)
       VALUES ($1, 'app', $2, date_trunc('minute', now()), 40, 38, 2, 0, 80000, 2400, $3::bigint[])`,
      [admin.tenantId, app.id, BUCKETS({ index: 8, count: 40 })]);
  });
  const reply = await expectRequest(200, '/tenant/performance?granularity=hour', { token });
  assert.equal(reply.meta.meteringStatus, 'ok');
  const entry = reply.apps.find((item) => item.appId === app.id);
  assert.ok(entry);
  assert.equal(entry.total, '40');
  assert.equal(entry.avgMs, 2000);
  assert.equal(entry.failureRatePercent, 5);
  assert.ok(entry.p95Ms !== null && entry.p95Ms >= 1000 && entry.p95Ms <= 2500, 'p95 estimated inside its bucket');
  assert.equal(reply.distribution.total, '40');
  const codes = reply.hints.filter((hint) => hint.appId === app.id).map((hint) => hint.code);
  assert.ok(codes.includes('slow-app'), 'slow-app hint fires');
  assert.ok(codes.includes('failing-app'), 'failing-app hint fires at exactly 5%');
  assert.ok(codes.includes('dominant-app'), 'dominant-app hint fires (only app, avg >= 500ms)');
});

test('B3C W3-04 rollup: watermark build is exactly-once and reads never double-count', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const app = await createApp(token, 'w3rollup');
  await db(async (client) => {
    await client.query(
      `INSERT INTO statistics_metering_state (tenant_id, coverage_start) VALUES ($1, now() - interval '2 days')
       ON CONFLICT (tenant_id) DO UPDATE SET coverage_start = LEAST(statistics_metering_state.coverage_start, EXCLUDED.coverage_start)`,
      [admin.tenantId]);
    // 10 requests three hours ago (a closed hour by the time the
    // worker maintenance cycle runs the duration rollup).
    await client.query(
      `INSERT INTO app_request_duration_minute (tenant_id, attribution, app_id, bucket_start, total, succeeded, failed, throttled, total_ms, max_ms, buckets)
       VALUES ($1, 'app', $2, date_trunc('hour', now() - interval '3 hours') + interval '15 minutes', 10, 10, 0, 0, 5000, 900, $3::bigint[])`,
      [admin.tenantId, app.id, BUCKETS({ index: 7, count: 10 })]);
  });
  const deadline = Date.now() + 120_000;
  let hourlyTotal = 0;
  let watermark = null;
  while (Date.now() < deadline) {
    const rows = await db(async (client) => {
      const hourly = await client.query(
        "SELECT coalesce(sum(total),0)::int AS total FROM app_request_duration_hourly WHERE tenant_id = $1 AND app_id = $2",
        [admin.tenantId, app.id]);
      const state = await client.query(
        'SELECT hour_watermark FROM app_request_duration_state WHERE tenant_id = $1', [admin.tenantId]);
      return { total: hourly.rows[0].total, watermark: state.rows[0]?.hour_watermark ?? null };
    });
    hourlyTotal = rows.total;
    watermark = rows.watermark;
    if (hourlyTotal === 10 && watermark) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  assert.equal(hourlyTotal, 10, 'the closed hour was aggregated into the hourly table');
  assert.ok(watermark, 'the watermark advanced past the seeded hour');
  // Minute rows are RETAINED (7-day rule), yet the read must count
  // the seeded requests exactly once via the watermark split.
  const from = new Date(Date.now() - 6 * 3_600_000).toISOString();
  const reply = await expectRequest(200, `/tenant/performance?granularity=hour&from=${encodeURIComponent(from)}`, { token });
  const entry = reply.apps.find((item) => item.appId === app.id);
  assert.ok(entry);
  assert.equal(entry.total, '10', 'no double count between retained minute rows and hourly aggregates');
  assert.equal(entry.avgMs, 500);
});

test('B3C W3-05 platform host endpoint: fail-closed 404 while no ops token is configured', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  // The test stack never sets SUZUBASE_PLATFORM_OPS_TOKEN.
  const anonymous = await request('/platform/performance/host');
  assert.equal(anonymous.status, 404);
  const bogus = await request('/platform/performance/host', { headers: { 'x-platform-ops-token': 'bogus' } });
  assert.equal(bogus.status, 404);
  const authed = await request('/platform/performance/host', { token });
  assert.equal(authed.status, 404, 'a tenant session is not a platform credential');
});
