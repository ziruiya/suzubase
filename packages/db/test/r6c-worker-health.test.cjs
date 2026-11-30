const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { resolve } = require('node:path');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

async function withSql(url, fn) {
  const client = new Client({ connectionString: url ?? process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}
const adminUrl = () => process.env.ADMIN_DATABASE_URL;
const scratchUrl = (base, db) => {
  const url = new URL(base);
  url.pathname = '/' + db;
  return url.toString();
};

test('R6C-C1 planner fan-out caps at 5000 distinct recipients per event', { timeout: 900000 }, async () => {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const tenantId = admin.tenantId;
  const orgId = randomUUID();
  const MEMBERS = 5001;
  await withSql(null, async (db) => {
    await db.query('INSERT INTO organizations (tenant_id, id, name) VALUES ($1,$2,$3)', [tenantId, orgId, 'big-org']);
    await db.query(
      `INSERT INTO users (tenant_id, id, email)
       SELECT $1, gen_random_uuid(), 'bulk' || g || '@example.test' FROM generate_series(1,$2) g`,
      [tenantId, MEMBERS]);
    await db.query(
      `INSERT INTO tenant_members (tenant_id, user_id, organization_id)
       SELECT $1, id, $2 FROM users WHERE tenant_id=$1 AND email LIKE 'bulk%@example.test'`,
      [tenantId, orgId]);
  });
  const app = await createApp(adminToken, 'r6c-fanout');
  const field = await addField(adminToken, app.id, 'title', 'text');
  await publish(adminToken, app.id);
  // The whole organization may view the app and its records.
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', {
    method: 'PUT', token: adminToken,
    body: {
      app: [
        { action: 'view', subject: { kind: 'organization', id: orgId } },
        { action: 'view', subject: { kind: 'user', id: admin.userId } },
        { action: 'create', subject: { kind: 'user', id: admin.userId } },
      ],
      record: [
        { action: 'view', subject: { kind: 'organization', id: orgId }, conditions: [] },
        { action: 'view', subject: { kind: 'user', id: admin.userId }, conditions: [] },
      ],
      field: [],
    },
  });
  await publish(adminToken, app.id);
  // A created-rule aimed at the whole organization.
  const rule = {
    id: randomUUID(), enabled: true, trigger: 'created', conditions: [],
    recipients: [{ kind: 'organization', id: orgId }], title: 'New record', body: 'Created',
  };
  await withSql(null, (db) => db.query(
    'UPDATE app_versions SET notification_rules = $1::jsonb WHERE tenant_id=$2 AND app_id=$3',
    [JSON.stringify([rule]), tenantId, app.id]));
  const origin = process.env.TEST_API_URL ?? 'http://127.0.0.1:13000';
  const created = await fetch(new URL('/apps/' + app.id + '/records', origin), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: { [field.fieldId]: 'boom' } }),
    signal: AbortSignal.timeout(600000),
  });
  assert.equal(created.status, 201, await created.text().catch(() => ''));
  const rows = await withSql(null, (db) => db.query(
    'SELECT jsonb_array_length(notifications) AS n FROM outbox WHERE tenant_id=$1 AND app_id=$2 AND notifications IS NOT NULL ORDER BY n DESC LIMIT 1',
    [tenantId, app.id]).then((r) => r.rows));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].n, 5000, 'fan-out capped at exactly 5000');
});

test('R6C-C2 worker failures are classified into worker_health and surfaced to tenant admins', { timeout: 600000 }, async () => {
  const DB = 'suzubase_health_r6c';
  const tenantId = randomUUID();
  await withSql(null, async (db) => {
    await db.query('DROP DATABASE IF EXISTS ' + DB);
    await db.query('CREATE DATABASE ' + DB);
  });
  try {
    const migrationUrl = scratchUrl(process.env.MIGRATION_DATABASE_URL, DB);
    const run = (command, args, env) => new Promise((resolvePromise, reject) => {
      const child = spawn(command, args, {
        cwd: resolve(__dirname, '../../..'), env: { ...process.env, ...env }, stdio: 'inherit',
      });
      child.on('error', reject);
      child.on('close', resolvePromise);
    });
    assert.equal(await run(process.execPath, ['packages/db/dist/migrate.js'], {
      MIGRATION_DATABASE_URL: scratchUrl(adminUrl(), DB), ADMIN_DATABASE_URL: adminUrl(),
    }), 0);
    const scratchAdmin = scratchUrl(adminUrl(), DB);
    await withSql(scratchAdmin, async (db) => {
      await db.query('INSERT INTO tenants (id, name) VALUES ($1,$2)', [tenantId, 'Health tenant']);
      // Break exactly one subsystem: the elevation sweep reads space_members.
      await db.query('DROP TABLE space_members');
    });
    const code = await run(process.execPath, ['apps/api/dist/worker.js', '--once'], {
      DATABASE_URL: scratchUrl(adminUrl(), DB),
    });
    assert.equal(code, 1, 'worker reports failure');
    const rows = await withSql(scratchAdmin, (db) => db.query(
      'SELECT component, category, failures FROM worker_health WHERE tenant_id=$1', [tenantId])
      .then((r) => r.rows));
    const sweep = rows.find((row) => row.component === 'elevation-sweep');
    assert.ok(sweep, 'elevation-sweep failure recorded: ' + JSON.stringify(rows));
    assert.ok(sweep.failures >= 1);
    assert.equal(sweep.category, 'error');
  } finally {
    await withSql(null, (db) => db.query('DROP DATABASE IF EXISTS ' + DB));
  }
  // The admin surface: admins get the (empty) list, plain members are denied.
  const admin = await provision({ isAdmin: true });
  const member = await provision({ tenantId: admin.tenantId });
  const adminToken = await login(admin);
  const memberToken = await login(member);
  assert.deepEqual(await expectRequest(200, '/tenant/worker-health', { token: adminToken }), []);
  const denied = await request('/tenant/worker-health', { token: memberToken });
  assert.ok([403, 404].includes(denied.status), 'member denied: ' + denied.status);
});
