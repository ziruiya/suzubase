const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { createHash } = require('node:crypto');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, configureRuntime, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

// R7 second wave, Q11 (brief-w2-q11): application lifecycle -- 14-day
// restore window on the database clock, restore across a deleted space,
// task-based permanent purge with five-surface verification, and the
// space-purge invariant for soft-deleted applications.

async function withSql(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function owner() {
  const identity = await provision({ canManageRecycleBin: true, isAdmin: true });
  return { identity, token: await login(identity) };
}

const lifecycle = (token, appId, body, status = 201) =>
  expectRequest(status, '/apps/' + appId + '/lifecycle', { method: 'POST', token, body });
const softDeleteApp = (token, appId) =>
  expectRequest(200, '/apps/' + appId, { method: 'DELETE', token });
const binList = (token) => expectRequest(200, '/apps?bin=true', { token });

test('R7-W2Q11-01 restore inside the window; bin list presents the DB-clock deadline', async () => {
  const { token } = await owner();
  const app = await createApp(token, 'q11-window');
  await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  await softDeleteApp(token, app.id);
  const bin = await binList(token);
  const row = bin.find((entry) => entry.id === app.id);
  assert.ok(row, 'deleted app is listed in the bin');
  assert.equal(row.restorable, true);
  const drift = Math.abs(Date.parse(row.restoreDeadline) - (Date.parse(row.deletedAt) + 14 * 86400_000));
  assert.ok(drift < 5000, 'deadline is deleted_at + 14 days, drift ' + drift + 'ms');
  const restored = await lifecycle(token, app.id, { action: 'restore' });
  assert.equal(restored.deletedAt, null);
  const after = await binList(token);
  assert.ok(!after.some((entry) => entry.id === app.id), 'restored app leaves the bin');
});

test('R7-W2Q11-02 restore past the window is rejected; purge remains available', async () => {
  const { identity, token } = await owner();
  const app = await createApp(token, 'q11-expired');
  await softDeleteApp(token, app.id);
  await withSql((db) => db.query(
    "UPDATE apps SET deleted_at = clock_timestamp() - interval '15 days' WHERE tenant_id = $1 AND id = $2",
    [identity.tenantId, app.id]));
  const row = (await binList(token)).find((entry) => entry.id === app.id);
  assert.equal(row.restorable, false, 'bin list marks the window expired');
  const rejected = await request('/apps/' + app.id + '/lifecycle', {
    method: 'POST', token, body: { action: 'restore' },
  });
  assert.equal(rejected.status, 400);
  assert.match(JSON.stringify(rejected.body), /14-day restore window/);
  const task = await expectRequest(201, '/apps/' + app.id + '/purge-tasks', { method: 'POST', token, body: {} });
  const done = await expectRequest(201, '/apps/' + app.id + '/purge-tasks/' + task.id + '/execute', {
    method: 'POST', token, body: {},
  });
  assert.equal(done.status, 'COMPLETED');
});

test('R7-W2Q11-03 restore across a deleted space: restore-space-first, reassign, detach', async () => {
  const { token } = await owner();
  const mkSpace = (name) => expectRequest(201, '/spaces', { method: 'POST', token, body: { name, visibility: 'members-only' } });
  const mkAppIn = async (code, spaceId) => expectRequest(201, '/apps', {
    method: 'POST', token, body: { code, name: code, spaceId, acceptRestrictedSpacePlacement: true },
  });

  // (a) no disposition -> 409 naming the deleted space; reassign works.
  const s1 = await mkSpace('q11-s1');
  const a1 = await mkAppIn('q11-a1', s1.id);
  await softDeleteApp(token, a1.id);
  await expectRequest(200, '/spaces/' + s1.id, { method: 'DELETE', token });
  const conflict = await request('/apps/' + a1.id + '/lifecycle', {
    method: 'POST', token, body: { action: 'restore' },
  });
  assert.equal(conflict.status, 409);
  assert.match(JSON.stringify(conflict.body), /space-deleted/);
  const s2 = await mkSpace('q11-s2');
  const moved = await lifecycle(token, a1.id, { action: 'restore', targetSpaceId: s2.id });
  assert.equal(moved.spaceId, s2.id);
  assert.equal(moved.deletedAt, null);

  // (b) detach works.
  const s3 = await mkSpace('q11-s3');
  const a2 = await mkAppIn('q11-a2', s3.id);
  await softDeleteApp(token, a2.id);
  await expectRequest(200, '/spaces/' + s3.id, { method: 'DELETE', token });
  const detached = await lifecycle(token, a2.id, { action: 'restore', detachFromSpace: true });
  assert.equal(detached.spaceId, null);

  // (c) restoring the space first makes a plain restore work.
  const s4 = await mkSpace('q11-s4');
  const a3 = await mkAppIn('q11-a3', s4.id);
  await softDeleteApp(token, a3.id);
  await expectRequest(200, '/spaces/' + s4.id, { method: 'DELETE', token });
  await expectRequest(201, '/spaces/' + s4.id + '/restore', { method: 'POST', token, body: {} });
  const plain = await lifecycle(token, a3.id, { action: 'restore' });
  assert.equal(plain.spaceId, s4.id);
});

test('R7-W2Q11-04 purge clears all five surfaces and keeps the audit trail', async () => {
  const { identity, token } = await owner();
  const app = await createApp(token, 'q11-purge');
  const base = '/apps/' + app.id;
  const title = await addField(token, app.id, 'title', 'text');
  const attachment = await addField(token, app.id, 'attachment', 'attachment');
  await publish(token, app.id);
  const record = await expectRequest(201, base + '/records', {
    method: 'POST', token, body: { data: { [title.fieldId]: 'purge me' } },
  });
  const origin = process.env.TEST_API_URL ?? 'http://api:3000';
  const posted = await fetch(new URL(base + '/files?' + new URLSearchParams({
    name: 'receipt.pdf', type: 'application/pdf',
  }), origin), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('%PDF-1.4\n%%EOF\n'),
  });
  assert.equal(posted.status, 201);
  const file = await posted.json();
  const other = await createApp(token, 'q11-keeper');

  await withSql(async (db) => {
    await db.query(
      `INSERT INTO authentication.api_tokens (tenant_id, app_id, id, issued_by, label, secret_hash, actions)
       VALUES ($1, $2, $3, $4, 'q11', $5, '["view"]'::jsonb)`,
      [identity.tenantId, app.id, randomUUID(), identity.userId, randomUUID()]);
    await db.query(
      `INSERT INTO search_documents (tenant_id, generation, app_id, record_id, source_kind, doc_key, text_normalized, change_seq)
       VALUES ($1, 1, $2, $3, 'record', 'title', 'purge me', 1)`,
      [identity.tenantId, app.id, record.id]);
    const portal = await db.query(
      `INSERT INTO portals (tenant_id, id, name, kind, current_published_version, created_by)
       VALUES ($1, $2, 'q11 portal', 'custom', 1, $3) RETURNING id`,
      [identity.tenantId, randomUUID(), identity.userId]);
    const pages = [{
      id: 'p1', title: 'Home', widgets: [
        { instanceId: 'w1', typeId: 'app-grid', config: { appId: app.id }, layout: { x: 0, y: 0, w: 6, h: 4 } },
        { instanceId: 'w2', typeId: 'rich-text', config: { html: '<p>keep</p>' }, layout: { x: 0, y: 4, w: 6, h: 2 } },
      ],
    }];
    await db.query(
      `INSERT INTO portal_versions (tenant_id, portal_id, version, status, pages, created_by)
       VALUES ($1, $2, 1, 'PUBLISHED', $3::jsonb, $4)`,
      [identity.tenantId, portal.rows[0].id, JSON.stringify(pages), identity.userId]);
  });

  const storageDir = process.env.ATTACHMENT_DIRECTORY ?? './attachments';
  const key = join(storageDir, identity.tenantId, app.id, file.id, '1');
  assert.ok(existsSync(key), 'storage object exists before purge');

  await softDeleteApp(token, app.id);
  const task = await expectRequest(201, base + '/purge-tasks', { method: 'POST', token, body: {} });
  assert.equal(task.status, 'PENDING');
  const done = await expectRequest(201, base + '/purge-tasks/' + task.id + '/execute', {
    method: 'POST', token, body: {},
  });
  assert.equal(done.status, 'COMPLETED', JSON.stringify(done));
  assert.deepEqual(done.details.surfaces, {
    databaseRows: 0, searchDocuments: 0, apiTokens: 0, runtimeIndexObjects: 0, portalReferences: 0, storageObjects: 0,
  });

  await withSql(async (db) => {
    const count = async (sqlText, params) => (await db.query(sqlText, params)).rows[0].n;
    assert.equal(await count('SELECT count(*)::int AS n FROM apps WHERE tenant_id = $1 AND id = $2', [identity.tenantId, app.id]), 0);
    assert.equal(await count('SELECT count(*)::int AS n FROM records WHERE tenant_id = $1 AND app_id = $2', [identity.tenantId, app.id]), 0);
    assert.equal(await count('SELECT count(*)::int AS n FROM files WHERE tenant_id = $1 AND app_id = $2', [identity.tenantId, app.id]), 0);
    assert.equal(await count('SELECT count(*)::int AS n FROM authentication.api_tokens WHERE tenant_id = $1 AND app_id = $2', [identity.tenantId, app.id]), 0);
    assert.equal(await count('SELECT count(*)::int AS n FROM search_documents WHERE tenant_id = $1 AND app_id = $2', [identity.tenantId, app.id]), 0);
    const pages = (await db.query('SELECT pages FROM portal_versions WHERE tenant_id = $1', [identity.tenantId])).rows[0].pages;
    assert.ok(!JSON.stringify(pages).includes(app.id), 'portal reference stripped');
    assert.ok(JSON.stringify(pages).includes('keep'), 'unrelated widget survives');
    assert.equal(await count("SELECT count(*)::int AS n FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'app.purge.completed'", [identity.tenantId]), 1);
    assert.equal(await count('SELECT count(*)::int AS n FROM apps WHERE tenant_id = $1 AND id = $2', [identity.tenantId, other.id]), 1, 'other app untouched');
  });
  assert.ok(!existsSync(key), 'storage object removed');

  // The task record outlives the application and stays readable.
  const tasks = await expectRequest(200, base + '/purge-tasks', { token });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, 'COMPLETED');
  void attachment;
});

test('R7-W2Q11-05 purge is blocked by references from live and soft-deleted dependents', async () => {
  const { identity, token } = await owner();
  const target = await createApp(token, 'q11-target');
  const key = await expectRequest(201, '/apps/' + target.id + '/fields', {
    method: 'POST', token, body: { code: 'key', name: 'Key', type: 'text', uniqueValue: true },
  });
  const amount = await addField(token, target.id, 'amount', 'number');
  await publish(token, target.id);
  const dependent = await createApp(token, 'q11-dependent');
  const local = await addField(token, dependent.id, 'key', 'text');
  const copy = await addField(token, dependent.id, 'copy', 'number');
  await expectRequest(201, '/apps/' + dependent.id + '/fields', {
    method: 'POST', token,
    body: {
      code: 'lookup', name: 'Lookup', type: 'lookup',
      lookup: {
        appId: target.id, keyFieldId: key.fieldId, localKeyFieldId: local.fieldId,
        copies: [{ sourceFieldId: amount.fieldId, targetFieldId: copy.fieldId }],
      },
    },
  });
  await publish(token, dependent.id);
  // Delete the dependent first: the schema delete check only scans live
  // dependents, so the target can then be binned -- but purge must still
  // refuse while the deleted dependent holds the reference.
  await softDeleteApp(token, dependent.id);
  await softDeleteApp(token, target.id);
  const blocked = await request('/apps/' + target.id + '/purge-tasks', { method: 'POST', token, body: {} });
  assert.equal(blocked.status, 409);
  assert.match(JSON.stringify(blocked.body), /field-reference/);

  // A record-level reference inserted directly also blocks creation.
  const target2 = await createApp(token, 'q11-target2');
  const t2field = await addField(token, target2.id, 'title', 'text');
  await publish(token, target2.id);
  const t2record = await expectRequest(201, '/apps/' + target2.id + '/records', {
    method: 'POST', token, body: { data: { [t2field.fieldId]: 'referenced' } },
  });
  const holder = await createApp(token, 'q11-holder');
  const hfield = await addField(token, holder.id, 'title', 'text');
  await publish(token, holder.id);
  const hrecord = await expectRequest(201, '/apps/' + holder.id + '/records', {
    method: 'POST', token, body: { data: { [hfield.fieldId]: 'holder' } },
  });
  await softDeleteApp(token, target2.id);
  // The reference materializes while the target sits in the bin (a
  // dependent restored later, a staged import, ...): purge creation must
  // still refuse it. Inserted directly because the API delete check would
  // have blocked binning the target with the reference already present.
  await withSql((db) => db.query(
    `INSERT INTO record_references (tenant_id, app_id, record_id, field_id, target_app_id, target_record_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [identity.tenantId, holder.id, hrecord.id, hfield.fieldId, target2.id, t2record.id]));
  const blocked2 = await request('/apps/' + target2.id + '/purge-tasks', { method: 'POST', token, body: {} });
  assert.equal(blocked2.status, 409);
  assert.match(JSON.stringify(blocked2.body), /record-reference/);
});

test('R7-W2Q11-06 purge/restore mutual exclusion, duplicate guard, retry after failure', async () => {
  const { identity, token } = await owner();
  const app = await createApp(token, 'q11-race');
  await softDeleteApp(token, app.id);
  const task = await expectRequest(201, '/apps/' + app.id + '/purge-tasks', { method: 'POST', token, body: {} });
  const dup = await request('/apps/' + app.id + '/purge-tasks', { method: 'POST', token, body: {} });
  assert.equal(dup.status, 409, 'a second active task is refused');
  const restore = await request('/apps/' + app.id + '/lifecycle', {
    method: 'POST', token, body: { action: 'restore' },
  });
  assert.equal(restore.status, 409, 'restore is refused while a purge task is active');
  assert.match(JSON.stringify(restore.body), /purge task is in progress/);

  // Simulate a transient failure mid-run: retry requeues and completes.
  await withSql((db) => db.query(
    "UPDATE app_purge_tasks SET status = 'FAILED_RETRYABLE', step = 'database', error = 'simulated' WHERE tenant_id = $1 AND id = $2",
    [identity.tenantId, task.id]));
  const requeued = await expectRequest(201, '/apps/' + app.id + '/purge-tasks/' + task.id + '/retry', {
    method: 'POST', token, body: {},
  });
  assert.equal(requeued.status, 'PENDING');
  const done = await expectRequest(201, '/apps/' + app.id + '/purge-tasks/' + task.id + '/execute', {
    method: 'POST', token, body: {},
  });
  assert.equal(done.status, 'COMPLETED');
  const again = await expectRequest(201, '/apps/' + app.id + '/purge-tasks/' + task.id + '/execute', {
    method: 'POST', token, body: {},
  });
  assert.equal(again.status, 'COMPLETED', 're-executing a completed task is a no-op');
  const gone = await request('/apps/' + app.id + '/lifecycle', {
    method: 'POST', token, body: { action: 'restore' },
  });
  assert.equal(gone.status, 404, 'a purged application cannot be restored');
});

test('R7-W2Q11-07 space purge stays blocked by a soft-deleted application', async () => {
  const { token } = await owner();
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token, body: { name: 'q11-space', visibility: 'members-only' },
  });
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token, body: { code: 'q11-sp-app', name: 'q11-sp-app', spaceId: space.id, acceptRestrictedSpacePlacement: true },
  });
  await softDeleteApp(token, app.id);
  await expectRequest(200, '/spaces/' + space.id, { method: 'DELETE', token });
  const blocked = await request('/spaces/' + space.id + '/purge', { method: 'POST', token, body: {} });
  assert.equal(blocked.status, 409);
  assert.match(JSON.stringify(blocked.body), /q11-sp-app/);
});

// ---- R1 rework tests (GPT Q11-CODE-01..06, P2-01) ----

async function runtimeClient() {
  configureRuntime();
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  return client;
}

test('R7-W2Q11-08 purge SQL functions reject cross-tenant and unbound calls (CODE-01)', async () => {
  const { identity, token } = await owner();
  const app = await createApp(token, 'q11-bind');
  await softDeleteApp(token, app.id);
  const task = await expectRequest(201, '/apps/' + app.id + '/purge-tasks', { method: 'POST', token, body: {} });
  const lease = randomUUID();
  await withSql((db) => db.query(
    "UPDATE app_purge_tasks SET status = 'RUNNING', lease_token = $3, lease_expires_at = clock_timestamp() + interval '10 minutes' WHERE tenant_id = $1 AND id = $2",
    [identity.tenantId, task.id, lease]));
  const rc = await runtimeClient();
  try {
    // (a) session tenant != argument tenant -> hard refusal (42501).
    await rc.query('BEGIN');
    await rc.query("SET LOCAL suzubase.tenant_id = '" + randomUUID() + "'");
    await assert.rejects(
      rc.query('SELECT public.purge_application_data($1, $2, $3, $4) AS outcome',
        [identity.tenantId, app.id, task.id, lease]),
      /tenant binding mismatch/);
    await rc.query('ROLLBACK');
    await rc.query('BEGIN');
    await rc.query("SET LOCAL suzubase.tenant_id = '" + randomUUID() + "'");
    await assert.rejects(
      rc.query('SELECT public.purge_application_verify($1, $2, $3, $4) AS outcome',
        [identity.tenantId, app.id, task.id, lease]),
      /tenant binding mismatch/);
    await rc.query('ROLLBACK');
    // (b) correct tenant, wrong lease -> soft refusal, nothing deleted.
    await rc.query('BEGIN');
    await rc.query("SET LOCAL suzubase.tenant_id = '" + identity.tenantId + "'");
    const wrong = await rc.query('SELECT public.purge_application_data($1, $2, $3, $4) AS outcome',
      [identity.tenantId, app.id, task.id, randomUUID()]);
    assert.equal(wrong.rows[0].outcome.purged, false);
    assert.match(wrong.rows[0].outcome.reason, /task binding/);
    const noTask = await rc.query('SELECT public.purge_application_data($1, $2, $3, $4) AS outcome',
      [identity.tenantId, app.id, randomUUID(), lease]);
    assert.equal(noTask.rows[0].outcome.purged, false);
    await rc.query('ROLLBACK');
  } finally {
    await rc.end();
  }
  const stillThere = await withSql((db) => db.query(
    'SELECT count(*)::int AS n FROM apps WHERE tenant_id = $1 AND id = $2', [identity.tenantId, app.id]));
  assert.equal(stillThere.rows[0].n, 1, 'refused calls deleted nothing');
});

test('R7-W2Q11-09 task actions require target-app management, not just recycle access (CODE-02)', async () => {
  const { identity, token } = await owner();
  const member = await provision({ tenantId: identity.tenantId, canManageRecycleBin: true, isAdmin: false });
  const memberToken = await login(member);
  const app = await createApp(token, 'q11-authz');
  await softDeleteApp(token, app.id);
  const task = await expectRequest(201, '/apps/' + app.id + '/purge-tasks', { method: 'POST', token, body: {} });
  const deniedExecute = await request('/apps/' + app.id + '/purge-tasks/' + task.id + '/execute', {
    method: 'POST', token: memberToken, body: {},
  });
  assert.equal(deniedExecute.status, 404, 'recycle-only member cannot execute');
  const deniedRetry = await request('/apps/' + app.id + '/purge-tasks/' + task.id + '/retry', {
    method: 'POST', token: memberToken, body: {},
  });
  assert.equal(deniedRetry.status, 404, 'recycle-only member cannot retry');
  const deniedList = await request('/apps/' + app.id + '/purge-tasks', { token: memberToken });
  assert.equal(deniedList.status, 404, 'recycle-only member cannot list the task');
  const deniedCreate = await request('/apps/' + app.id + '/purge-tasks', {
    method: 'POST', token: memberToken, body: {},
  });
  assert.ok(deniedCreate.status === 404 || deniedCreate.status === 409, 'recycle-only member cannot create a task');
  const ownerList = await expectRequest(200, '/apps/' + app.id + '/purge-tasks', { token });
  assert.equal(ownerList.length, 1, 'the managing owner still sees the task');
});

test('R7-W2Q11-10 file marks are lease-fenced; a held lease rejects a second executor (CODE-03)', async () => {
  const { identity, token } = await owner();
  const app = await createApp(token, 'q11-fence');
  await softDeleteApp(token, app.id);
  const task = await expectRequest(201, '/apps/' + app.id + '/purge-tasks', { method: 'POST', token, body: {} });
  const liveToken = randomUUID();
  const staleToken = randomUUID();
  const fileId = randomUUID();
  await withSql(async (db) => {
    await db.query(
      "UPDATE app_purge_tasks SET status = 'RUNNING', step = 'database', lease_token = $3, lease_expires_at = clock_timestamp() + interval '10 minutes' WHERE tenant_id = $1 AND id = $2",
      [identity.tenantId, task.id, liveToken]);
    await db.query(
      'INSERT INTO app_purge_task_files (tenant_id, task_id, file_id, storage_key) VALUES ($1, $2, $3, $4)',
      [identity.tenantId, task.id, fileId, identity.tenantId + '/' + app.id + '/' + fileId + '/1']);
  });
  const busy = await request('/apps/' + app.id + '/purge-tasks/' + task.id + '/execute', {
    method: 'POST', token, body: {},
  });
  assert.equal(busy.status, 409, 'a held lease rejects a second executor');
  // The exact conditional mark the files step issues: a stale token marks
  // nothing; the live token marks the row.
  const rc = await runtimeClient();
  try {
    await rc.query('BEGIN');
    await rc.query("SET LOCAL suzubase.tenant_id = '" + identity.tenantId + "'");
    const mark = `UPDATE app_purge_task_files SET status = 'DELETED', updated_at = clock_timestamp()
      WHERE tenant_id = $1 AND task_id = $2 AND file_id = $3 AND status = 'PENDING'
        AND EXISTS (SELECT 1 FROM app_purge_tasks
          WHERE tenant_id = $1 AND id = $2 AND lease_token = $4::uuid
            AND lease_expires_at > clock_timestamp() AND status IN ('RUNNING', 'VERIFYING'))`;
    const stale = await rc.query(mark, [identity.tenantId, task.id, fileId, staleToken]);
    assert.equal(stale.rowCount, 0, 'stale executor cannot register file progress');
    const live = await rc.query(mark, [identity.tenantId, task.id, fileId, liveToken]);
    assert.equal(live.rowCount, 1, 'live executor registers file progress');
    await rc.query('COMMIT');
  } finally {
    await rc.end();
  }
  // After the lease expires, a takeover claim completes the task.
  await withSql((db) => db.query(
    "UPDATE app_purge_tasks SET lease_expires_at = clock_timestamp() - interval '1 minute' WHERE tenant_id = $1 AND id = $2",
    [identity.tenantId, task.id]));
  const done = await expectRequest(201, '/apps/' + app.id + '/purge-tasks/' + task.id + '/execute', {
    method: 'POST', token, body: {},
  });
  assert.equal(done.status, 'COMPLETED', 'takeover after lease expiry completes the purge');
});

test('R7-W2Q11-11 storage exists(): only ENOENT means absent (CODE-04)', async () => {
  const { LocalStorageAdapter } = require('../../../apps/api/dist/storage.js');
  const { mkdirSync } = require('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'q11-storage-'));
  const tenant = randomUUID(), app = randomUUID(), file = randomUUID();
  const key = (f) => tenant + '/' + app + '/' + f + '/1';
  mkdirSync(join(root, tenant, app, file), { recursive: true });
  writeFileSync(join(root, tenant, app, file, '1'), 'x');
  const blockedTenant = randomUUID();
  writeFileSync(join(root, blockedTenant), 'x');
  const adapter = new LocalStorageAdapter(root);
  assert.equal(await adapter.exists(key(randomUUID())), false, 'ENOENT -> false');
  assert.equal(await adapter.exists(key(file)), true, 'present -> true');
  await assert.rejects(adapter.exists(blockedTenant + '/' + app + '/' + file + '/1'), /ENOTDIR/,
    'an indeterminate storage state must throw, never read as absent');
});

test('R7-W2Q11-12 purge drops the physical runtime index objects (CODE-05)', async () => {
  const { identity, token } = await owner();
  const app = await createApp(token, 'q11-index');
  const field = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  const jobId = randomUUID();
  const indexName = 'sb_runtime_' + createHash('md5')
    .update(identity.tenantId + ':' + app.id + ':' + jobId).digest('hex');
  await withSql(async (db) => {
    await db.query(
      `INSERT INTO runtime_indexes (tenant_id, app_id, id, field_id, field_type, purpose, reason, state, requested_by)
       VALUES ($1, $2, $3, $4, 'text', 'filter', 'q11-code-05', 'available', $5)`,
      [identity.tenantId, app.id, jobId, field.fieldId, identity.userId]);
    await db.query('CREATE INDEX "' + indexName + '" ON records (record_no)');
  });
  await softDeleteApp(token, app.id);
  const task = await expectRequest(201, '/apps/' + app.id + '/purge-tasks', { method: 'POST', token, body: {} });
  const done = await expectRequest(201, '/apps/' + app.id + '/purge-tasks/' + task.id + '/execute', {
    method: 'POST', token, body: {},
  });
  assert.equal(done.status, 'COMPLETED');
  assert.deepEqual(done.runtimeIndexIds, [jobId], 'the task captured the index job identity');
  const remaining = await withSql((db) => db.query(
    "SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1", [indexName]));
  assert.equal(remaining.rows[0].n, 0, 'the physical index object is gone');
});

test('R7-W2Q11-13 bin list surfaces space-orphaned apps to tenant admins only (CODE-06)', async () => {
  const { identity, token } = await owner();
  const member = await provision({ tenantId: identity.tenantId, canManageRecycleBin: true, isAdmin: false });
  const memberToken = await login(member);
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token, body: { name: 'q11-orphan-space', visibility: 'members-only' },
  });
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token, body: { code: 'q11-orphan', name: 'q11-orphan', spaceId: space.id, acceptRestrictedSpacePlacement: true },
  });
  await softDeleteApp(token, app.id);
  await expectRequest(200, '/spaces/' + space.id, { method: 'DELETE', token });
  const adminBin = await binList(token);
  assert.ok(adminBin.some((entry) => entry.id === app.id),
    'tenant admin sees the space-orphaned application in the bin');
  const memberBin = await binList(memberToken);
  assert.ok(!memberBin.some((entry) => entry.id === app.id),
    'a non-admin member does not see the space-orphaned application');
});

test('R7-W2Q11-14 purge task creation refuses a live application (P2-01)', async () => {
  const { identity, token } = await owner();
  const app = await createApp(token, 'q11-live');
  const refused = await request('/apps/' + app.id + '/purge-tasks', { method: 'POST', token, body: {} });
  assert.ok(refused.status === 404 || refused.status === 409,
    'creating a purge task for a live application is refused, got ' + refused.status);
  const tasks = await withSql((db) => db.query(
    'SELECT count(*)::int AS n FROM app_purge_tasks WHERE tenant_id = $1 AND app_id = $2',
    [identity.tenantId, app.id]));
  assert.equal(tasks.rows[0].n, 0, 'no task was created');
});

test('R7-W2Q11-15 tenant-admin fallback applies only to deleted-space orphans (CODE-02-R1)', async () => {
  const { identity, token } = await owner();
  const admin2 = await provision({ tenantId: identity.tenantId, canManageRecycleBin: true, isAdmin: true });
  const admin2Token = await login(admin2);
  const space = await expectRequest(201, '/spaces', { method: 'POST', token, body: { name: 'q11-r1-space', visibility: 'members-only' } });
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token, body: { code: 'q11-r1-app', name: 'Q11 R1 App', spaceId: space.id, acceptRestrictedSpacePlacement: true },
  });
  await softDeleteApp(token, app.id);
  const task = await expectRequest(201, '/apps/' + app.id + '/purge-tasks', { method: 'POST', token, body: {} });
  // The space is still ACTIVE: tenant-admin status alone must not unlock
  // the task through the fallback.
  const deniedExecute = await request('/apps/' + app.id + '/purge-tasks/' + task.id + '/execute', {
    method: 'POST', token: admin2Token, body: {},
  });
  assert.equal(deniedExecute.status, 404, 'tenant admin cannot execute for a deleted app in an active space');
  const deniedList = await request('/apps/' + app.id + '/purge-tasks', { token: admin2Token });
  assert.equal(deniedList.status, 404, 'tenant admin cannot list for a deleted app in an active space');
  // Positive control: once the space is deleted too, the same admin IS
  // the disposition fallback.
  await expectRequest(200, '/spaces/' + space.id, { method: 'DELETE', token });
  const allowedList = await request('/apps/' + app.id + '/purge-tasks', { token: admin2Token });
  assert.equal(allowedList.status, 200, 'tenant admin reaches the orphaned application task');
  assert.equal(allowedList.body.length, 1);
});

test('R7-W2Q11-16 file marking is fenced by the task row lock against concurrent takeover (CODE-03-R1)', async () => {
  const { identity, token } = await owner();
  const app = await createApp(token, 'q11-lock');
  await addField(token, app.id, 'att', 'attachment');
  await publish(token, app.id);
  const origin = process.env.TEST_API_URL ?? 'http://api:3000';
  const posted = await fetch(new URL('/apps/' + app.id + '/files?' + new URLSearchParams({
    name: 'lock.pdf', type: 'application/pdf',
  }), origin), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('%PDF-1.4\n%%EOF\n'),
  });
  assert.equal(posted.status, 201);
  const fileId = (await posted.json()).id;
  await softDeleteApp(token, app.id);
  const task = await expectRequest(201, '/apps/' + app.id + '/purge-tasks', { method: 'POST', token, body: {} });
  const tokenA = randomUUID();
  await withSql((db) => db.query(
    "UPDATE app_purge_tasks SET status = 'RUNNING', step = 'files', lease_token = $3, lease_expires_at = clock_timestamp() + interval '10 minutes' WHERE tenant_id = $1 AND id = $2",
    [identity.tenantId, task.id, tokenA]));
  await withSql((db) => db.query(
    "INSERT INTO app_purge_task_files (tenant_id, task_id, file_id, storage_key) SELECT f.tenant_id, $2, f.id, f.tenant_id || '/' || f.app_id || '/' || f.id || '/1' FROM files f WHERE f.tenant_id = $1 AND f.id = $3",
    [identity.tenantId, task.id, fileId]));
  const a = await runtimeClient();
  const b = await runtimeClient();
  try {
    await b.query("SELECT set_config('suzubase.tenant_id', $1, false)", [identity.tenantId]);
    await a.query('BEGIN');
    await a.query("SELECT set_config('suzubase.tenant_id', $1, true)", [identity.tenantId]);
    // Executor A performs exactly the product mark transaction's lock step.
    const locked = await a.query(
      `SELECT id FROM app_purge_tasks WHERE tenant_id = $1 AND id = $2 AND lease_token = $3
         AND lease_expires_at > clock_timestamp() AND status IN ('RUNNING', 'VERIFYING') FOR UPDATE`,
      [identity.tenantId, task.id, tokenA]);
    assert.equal(locked.rowCount, 1, 'executor A locks the task row under its lease');
    // Executor B's takeover claim must serialize behind A's row lock: it
    // cannot complete while A holds the lock mid-mark.
    await b.query("SET statement_timeout = '1500ms'");
    await assert.rejects(
      b.query(
        `UPDATE app_purge_tasks SET lease_token = $3, lease_expires_at = clock_timestamp() + interval '10 minutes'
          WHERE tenant_id = $1 AND id = $2`,
        [identity.tenantId, task.id, randomUUID()]),
      /statement timeout|canceling statement/i,
      'the takeover claim blocks on the task row lock');
    await b.query("SET statement_timeout = '30s'");
    // A registers the file progress inside the same transaction and commits.
    const marked = await a.query(
      `UPDATE app_purge_task_files SET status = 'DELETED', updated_at = clock_timestamp()
        WHERE tenant_id = $1 AND task_id = $2 AND file_id = $3 AND status = 'PENDING'`,
      [identity.tenantId, task.id, fileId]);
    assert.equal(marked.rowCount, 1, 'A marks the file under its lock');
    await a.query('COMMIT');
    // After the lease expires, B takes over; A's fencing statement now
    // locks nothing, so a stale A could no longer register progress.
    await withSql((db) => db.query(
      "UPDATE app_purge_tasks SET lease_expires_at = clock_timestamp() - interval '1 minute' WHERE tenant_id = $1 AND id = $2",
      [identity.tenantId, task.id]));
    const tokenB = randomUUID();
    await b.query(
      `UPDATE app_purge_tasks SET lease_token = $3, lease_expires_at = clock_timestamp() + interval '10 minutes'
        WHERE tenant_id = $1 AND id = $2 AND lease_expires_at <= clock_timestamp()`,
      [identity.tenantId, task.id, tokenB]);
    const stale = await b.query(
      `SELECT id FROM app_purge_tasks WHERE tenant_id = $1 AND id = $2 AND lease_token = $3
         AND lease_expires_at > clock_timestamp() AND status IN ('RUNNING', 'VERIFYING') FOR UPDATE`,
      [identity.tenantId, task.id, tokenA]);
    assert.equal(stale.rowCount, 0, 'the stale executor locks nothing after takeover');
  } finally {
    await a.end().catch(() => {});
    await b.end().catch(() => {});
  }
});
