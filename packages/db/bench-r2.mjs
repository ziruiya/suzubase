// R2 admission benchmark: planner-shaped aggregate SQL over 100k records.
// Usage: node tools/bench-r2/bench.mjs [--seed] [--samples N]
// Env: BENCH_ADMIN_URL (db=postgres), BENCH_MIGRATION_URL (db=suzubase_bench)
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';

const SAMPLES = Number(process.argv.find((a) => a.startsWith('--samples='))?.split('=')[1] ?? 20);
const SEED = process.argv.includes('--seed');

const F = {
  status: '11111111-1111-4111-8111-111111111111',
  region: '22222222-2222-4222-8222-222222222222',
  amount: '33333333-3333-4333-8333-333333333333',
  date: '44444444-4444-4444-8444-444444444444',
  code: '55555555-5555-4555-8555-555555555555',
  tags: '66666666-6666-4666-8666-666666666666',
};
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const APP = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const adminUrl = process.env.BENCH_ADMIN_URL;
const benchUrl = process.env.BENCH_MIGRATION_URL;
if (!adminUrl || !benchUrl) throw new Error('BENCH_ADMIN_URL / BENCH_MIGRATION_URL required');

async function seed() {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS suzubase_bench');
  await admin.query('CREATE DATABASE suzubase_bench');
  await admin.end();
  console.log('bench db created; run migrations separately, then re-run with --seed-data');
}

async function seedData() {
  const c = new Client({ connectionString: benchUrl });
  await c.connect();
  await c.query('BEGIN');
  await c.query('INSERT INTO tenants (id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING', [TENANT, 'Bench tenant']);
  await c.query('INSERT INTO users (tenant_id, id, email) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [TENANT, USER, 'bench@example.test']);
  await c.query(`INSERT INTO tenant_members (tenant_id, user_id, can_create_apps, is_admin, can_manage_recycle_bin)
    VALUES ($1,$2,true,true,false) ON CONFLICT DO NOTHING`, [TENANT, USER]);
  await c.query(`INSERT INTO apps (tenant_id, id, code, name, created_by, published_schema_version)
    VALUES ($1::uuid,$2::uuid,'bench','Bench app',$3::uuid,1) ON CONFLICT DO NOTHING`, [TENANT, APP, USER]);
  await c.query(`INSERT INTO app_versions (tenant_id, app_id, version) VALUES ($1::uuid,$2::uuid,1) ON CONFLICT DO NOTHING`, [TENANT, APP]);
  const fields = [
    [F.status, 'status', 'Status', 'select', JSON.stringify(['new', 'open', 'pending', 'won', 'lost'].map((v) => ({ value: v, label: v, disabled: false })))],
    [F.region, 'region', 'Region', 'select', JSON.stringify(Array.from({ length: 12 }, (_, i) => ({ value: 'r' + i, label: 'Region ' + i, disabled: false })))],
    [F.amount, 'amount', 'Amount', 'number', '[]'],
    [F.date, 'bdate', 'Date', 'date', '[]'],
    [F.code, 'code', 'Code', 'text', '[]'],
    [F.tags, 'tags', 'Tags', 'multiselect', JSON.stringify(['alpha', 'beta', 'gamma', 'delta', 'eps'].map((v) => ({ value: v, label: v, disabled: false })))],
  ];
  for (const [fid, code, name, type, options] of fields) {
    await c.query(`INSERT INTO fields (tenant_id, app_id, field_id, introduced_in, code, name, type, options)
      VALUES ($1::uuid,$2::uuid,$3::uuid,1,$4,$5,$6::field_type,$7::jsonb) ON CONFLICT DO NOTHING`, [TENANT, APP, fid, code, name, type, options]);
  }
  await c.query('COMMIT');
  // 100k records in 4 chunks of 25k
  for (let chunk = 0; chunk < 4; chunk++) {
    await c.query(`
      INSERT INTO records (tenant_id, app_id, id, record_no, data, schema_version, created_by, updated_by)
      SELECT $1::uuid, $2::uuid, gen_random_uuid(), g,
        jsonb_build_object(
          $3::text, (ARRAY['new','open','pending','won','lost'])[1 + (g % 5)],
          $4::text, 'r' || (g % 12),
          $5::text, ((g * 37) % 100000)::text,
          $6::text, (DATE '2025-01-01' + (g % 700))::text,
          $7::text, 'C-' || (g % 5000),
          $8::text, (CASE WHEN g % 7 = 0 THEN '[]'
                    WHEN g % 3 = 0 THEN '["alpha","gamma"]'
                    WHEN g % 3 = 1 THEN '["beta"]'
                    ELSE '["alpha","beta","delta"]' END)
        ), 1, $9::uuid, $9::uuid
      FROM generate_series($10::int, $11::int) AS g`,
      [TENANT, APP, F.status, F.region, F.amount, F.date, F.code, F.tags, USER, chunk * 25000 + 1, (chunk + 1) * 25000]);
    console.log('seeded chunk', chunk + 1);
  }
  const { rows } = await c.query('SELECT count(*)::int AS n FROM records WHERE tenant_id=$1 AND app_id=$2', [TENANT, APP]);
  console.log('records:', rows[0].n);
  await c.end();
}

const scope = `tenant_id = '${TENANT}' AND app_id = '${APP}' AND deleted_at IS NULL`;

async function timeQuery(c, label, sqlText, params = []) {
  const times = [];
  let rowCount = 0; let firstRows;
  for (let i = 0; i < SAMPLES; i++) {
    const t0 = performance.now();
    const res = await c.query(sqlText, params);
    times.push(performance.now() - t0);
    rowCount = res.rowCount;
    if (i === 0) firstRows = res.rows.slice(0, 3);
  }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length * 0.5)];
  const p95 = times[Math.floor(times.length * 0.95)];
  console.log(JSON.stringify({ label, rows: rowCount, p50ms: +p50.toFixed(1), p95ms: +p95.toFixed(1), maxMs: +times[times.length - 1].toFixed(1), sample: firstRows }));
  return { label, rowCount, p95 };
}

async function run() {
  const c = new Client({ connectionString: benchUrl });
  await c.connect();
  await c.query(`SET statement_timeout = '3000ms'`);
  const results = [];
  results.push(await timeQuery(c, 'Q1 group1 count (status)',
    `SELECT data->>'${F.status}' AS k, count(*)::text AS cnt FROM records WHERE ${scope} GROUP BY 1 ORDER BY 2 DESC, 1`));
  results.push(await timeQuery(c, 'Q2 group3 sum (status,region,month)',
    `SELECT data->>'${F.status}' AS k1, data->>'${F.region}' AS k2, to_char((data->>'${F.date}')::date,'YYYY-MM') AS k3,
       sum(NULLIF(data->>'${F.amount}','')::numeric)::text AS s FROM records WHERE ${scope} GROUP BY 1,2,3 ORDER BY 4 DESC NULLS LAST, 1, 2, 3`));
  results.push(await timeQuery(c, 'Q3 high-card group count (code, ~5000 groups)',
    `SELECT data->>'${F.code}' AS k, count(*)::text AS cnt FROM records WHERE ${scope} GROUP BY 1 ORDER BY 2 DESC, 1`));
  results.push(await timeQuery(c, 'Q4a crosstab cells (status x region)',
    `SELECT data->>'${F.status}' AS r, data->>'${F.region}' AS col, count(*)::text AS cnt FROM records WHERE ${scope} GROUP BY 1,2 ORDER BY r, col`));
  results.push(await timeQuery(c, 'Q4b crosstab row totals (status)',
    `SELECT data->>'${F.status}' AS r, count(*)::text AS cnt FROM records WHERE ${scope} GROUP BY 1 ORDER BY r`));
  results.push(await timeQuery(c, 'Q6 flat aggregate',
    `SELECT count(*)::text AS cnt, sum(NULLIF(data->>'${F.amount}','')::numeric)::text AS s,
       avg(NULLIF(data->>'${F.amount}','')::numeric)::text AS a, max(NULLIF(data->>'${F.amount}','')::numeric)::text AS mx,
       min(NULLIF(data->>'${F.amount}','')::numeric)::text AS mn FROM records WHERE ${scope}`));
  results.push(await timeQuery(c, 'Q7 multiselect explode group count',
    `SELECT t AS k, count(*)::text AS cnt FROM records, LATERAL jsonb_array_elements_text(COALESCE(NULLIF(data->>'${F.tags}',''),'[]')::jsonb) AS t
       WHERE ${scope} GROUP BY 1 ORDER BY 2 DESC, 1`));
  // Q5 cursor pagination over Q3 groups, page 500, keyset on (cnt desc, key asc)
  {
    const t0 = performance.now();
    const seen = new Set(); let cursor = null; let pages = 0; let dup = 0;
    for (;;) {
      const where = cursor
        ? `AND (cnt < $1 OR (cnt = $1 AND k > $2))`
        : '';
      const sqlText = `SELECT k, cnt FROM (SELECT data->>'${F.code}' AS k, count(*) AS cnt FROM records WHERE ${scope} GROUP BY 1) s
        ${cursor ? 'WHERE (cnt < $1 OR (cnt = $1 AND k > $2))' : ''} ORDER BY cnt DESC, k LIMIT 500`;
      const res = await c.query(sqlText, cursor ?? []);
      pages++;
      for (const r of res.rows) { if (seen.has(r.k)) dup++; seen.add(r.k); }
      if (res.rowCount < 500) break;
      const last = res.rows[res.rows.length - 1];
      cursor = [last.cnt, last.k];
      if (pages > 50) throw new Error('pagination runaway');
    }
    console.log(JSON.stringify({ label: 'Q5 cursor traversal 5000 groups', groups: seen.size, duplicates: dup, pages, totalMs: +(performance.now() - t0).toFixed(1) }));
  }
  await c.end();
}

if (SEED) await seed();
else if (process.argv.includes('--seed-data')) await seedData();
else await run();
