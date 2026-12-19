// B2-G X-S9 difference 1+2: audit egress coverage for the six surfaces
// that previously wrote nothing (record CSV export, attachment
// download + thumbnail, record delete, record restore, record history
// export, application package export), the denied-result accounting
// rule, and the 1095-day retention alignment for both audit trails.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { existsSync, unlinkSync } = require('node:fs');
const { resolve: resolvePath } = require('node:path');
const { test } = require('node:test');
const { Client } = require('pg');
const { configureRuntime, createApp, addField, expectRequest, login, provision, publish, request } = require('./support.cjs');
const { pruneAuditRetention } = require('../../../apps/api/dist/audit-retention.js');

configureRuntime();

const origin = process.env.TEST_API_URL ?? 'http://api:3000';
const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function db(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function auditRows(tenantId, action) {
  return db(async (client) => {
    const { rows } = await client.query(
      'SELECT actor_id, target_type, target_id, detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = $2 ORDER BY created_at',
      [tenantId, action]);
    return rows;
  });
}

async function raw(path, token, options = {}) {
  const response = await fetch(new URL(path, origin), {
    ...options, headers: { Authorization: 'Bearer ' + token, ...(options.headers ?? {}) },
  });
  return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
}

test('B2G-S1 egress audit: CSV export, file download/thumbnail, delete/restore, history export, package export (+denied)', async () => {
  const owner = await provision({ isAdmin: true, canManageRecycleBin: true });
  const outsider = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const outsiderToken = await login(outsider);
  const app = await createApp(token, 'b2g-egress');
  const textField = await addField(token, app.id, 'title', 'text');
  const fileField = await addField(token, app.id, 'photo', 'attachment');
  // CORE-B1: new apps start shared with the workspace; this suite crafts
  // ACLs from the pre-B1 restricted baseline, so the creator removes the
  // creation preset before the first publish.
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', {
    method: 'PUT', token: token, body: { app: [], record: [], field: [] },
  });
  await publish(token, app.id);
  const base = '/apps/' + app.id;

  const upload = await fetch(new URL(base + '/files?' + new URLSearchParams({ name: 'photo.png', type: 'image/png' }), origin), {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' }, body: PNG_BYTES,
  });
  assert.equal(upload.status, 201);
  const file = await upload.json();
  const record = await expectRequest(201, base + '/records', {
    method: 'POST', token,
    body: { data: { [textField.fieldId]: 'egress probe', [fileField.fieldId]: JSON.stringify([file.id]) } },
  });

  // --- record CSV export: success + denied ---
  const csv = await raw(base + '/csv/export', token);
  assert.equal(csv.status, 200);
  let rows = await auditRows(owner.tenantId, 'record.csv.exported');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].detail.rows, 1);
  assert.equal(rows[0].detail.result, undefined);
  const csvDenied = await raw(base + '/csv/export', outsiderToken);
  assert.ok(csvDenied.status === 403 || csvDenied.status === 404, 'denied export status ' + csvDenied.status);
  rows = await auditRows(owner.tenantId, 'record.csv.exported');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].detail.result, 'denied');
  assert.equal(rows[1].actor_id, outsider.userId);

  // --- attachment download + thumbnail: one action, variant detail ---
  const download = await raw(base + '/files/' + file.id, token);
  assert.equal(download.status, 200);
  const thumb = await raw(base + '/files/' + file.id + '/thumbnail', token);
  assert.equal(thumb.status, 200);
  rows = await auditRows(owner.tenantId, 'record.file.downloaded');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.detail.variant), ['file', 'thumbnail']);
  const deniedDownload = await raw(base + '/files/' + file.id, outsiderToken);
  assert.equal(deniedDownload.status, 404);
  const deniedThumb = await raw(base + '/files/' + file.id + '/thumbnail', outsiderToken);
  assert.equal(deniedThumb.status, 404);
  rows = await auditRows(owner.tenantId, 'record.file.downloaded');
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.slice(2).map((row) => [row.detail.variant, row.detail.result]),
    [['file', 'denied'], ['thumbnail', 'denied']]);

  // --- record history export ---
  const history = await raw(base + '/records/' + record.id + '/history/export', token);
  assert.equal(history.status, 200);
  rows = await auditRows(owner.tenantId, 'record.history.exported');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].detail.recordNo, String(record.recordNo));
  const deniedHistory = await raw(base + '/records/' + record.id + '/history/export', outsiderToken);
  assert.ok(deniedHistory.status === 403 || deniedHistory.status === 404);
  rows = await auditRows(owner.tenantId, 'record.history.exported');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].detail.result, 'denied');

  // --- record delete / restore (denied + conflict are distinct) ---
  const deniedDelete = await request(base + '/records/' + record.id, {
    method: 'DELETE', token: outsiderToken, body: { revision: 1 },
  });
  assert.ok(deniedDelete.status === 403 || deniedDelete.status === 404, 'denied delete ' + deniedDelete.status);
  rows = await auditRows(owner.tenantId, 'record.deleted');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].detail.result, 'denied');
  const conflict = await request(base + '/records/' + record.id, {
    method: 'DELETE', token, body: { revision: 99 },
  });
  assert.equal(conflict.status, 409);
  rows = await auditRows(owner.tenantId, 'record.deleted');
  assert.equal(rows.length, 1, 'a revision conflict is not a denial and writes nothing');
  const deleted = await expectRequest(200, base + '/records/' + record.id, {
    method: 'DELETE', token, body: { revision: 1 },
  });
  rows = await auditRows(owner.tenantId, 'record.deleted');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].detail.result, undefined);
  assert.equal(rows[1].detail.recordNo, String(record.recordNo));
  await expectRequest(201, base + '/records/' + record.id + '/restore', {
    method: 'POST', token, body: { revision: deleted.revision },
  });
  rows = await auditRows(owner.tenantId, 'record.restored');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].detail.result, undefined);

  // --- application package export: job-level accounting ---
  const deniedJob = await request(base + '/exports', { method: 'POST', token: outsiderToken, body: {} });
  assert.ok(deniedJob.status === 403 || deniedJob.status === 404, 'denied job create ' + deniedJob.status);
  rows = await auditRows(owner.tenantId, 'app.package_export.created');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].detail.result, 'denied');
  const job = await expectRequest(201, base + '/exports', { method: 'POST', token, body: {} });
  rows = await auditRows(owner.tenantId, 'app.package_export.created');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].detail.jobId, job.id);
  const ran = await expectRequest(201, base + '/exports/' + job.id + '/run', { method: 'POST', token, body: {} });
  assert.equal(ran.status, 'sealed', JSON.stringify(ran));
  rows = await auditRows(owner.tenantId, 'app.package_export.completed');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actor_id, owner.userId, 'completion is attributed to the requesting member');
  assert.equal(rows[0].detail.jobId, job.id);
  const pkg = await raw(base + '/exports/' + job.id + '/package', token);
  assert.equal(pkg.status, 200);
  rows = await auditRows(owner.tenantId, 'app.package_export.downloaded');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].detail.jobId, job.id);

  // --- package download: a real permission denial still books denied ---
  const deniedPkg = await raw(base + '/exports/' + job.id + '/package', outsiderToken);
  assert.ok(deniedPkg.status === 403 || deniedPkg.status === 404, 'denied package download ' + deniedPkg.status);
  rows = await auditRows(owner.tenantId, 'app.package_export.downloaded');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].detail.result, 'denied');
  assert.equal(rows[1].actor_id, outsider.userId);

  // --- package download: sealed file missing writes NO entry (B2G-P2-1) ---
  // Authorization passes and the job is sealed, but the package file is
  // gone from disk: an infrastructure failure, neither a success nor a
  // denial -- the egress ledger must stay silent (docs/audit-egress.md).
  const exportDir = process.env.EXPORT_DIRECTORY
    ? resolvePath(process.env.EXPORT_DIRECTORY)
    : resolvePath(__dirname, '../../..', process.env.ATTACHMENT_DIRECTORY ?? 'attachments', 'exports');
  const packageFile = resolvePath(exportDir, owner.tenantId, job.id + '.zip');
  assert.ok(existsSync(packageFile), 'sealed package file present before removal: ' + packageFile);
  unlinkSync(packageFile);
  const missingPkg = await raw(base + '/exports/' + job.id + '/package', token);
  assert.equal(missingPkg.status, 404);
  rows = await auditRows(owner.tenantId, 'app.package_export.downloaded');
  assert.equal(rows.length, 2, 'a missing sealed package file writes no downloaded entry');
});

test('B2G-S1 retention: both trails keep 1095 days (login_events aligned by the B2-G ruling)', async () => {
  const owner = await provision();
  await db(async (client) => {
    for (const [table, days] of [['login_events', 200], ['login_events', 400], ['login_events', 1200]]) {
      await client.query(
        `INSERT INTO login_events (tenant_id, user_id, login_name, success, created_at) VALUES ($1, $2, 'retention-probe', true, now() - make_interval(days => $3))`,
        [owner.tenantId, owner.userId, days]);
    }
    for (const days of [200, 400, 1200]) {
      await client.query(
        `INSERT INTO tenant_audit_events (tenant_id, actor_id, action, created_at) VALUES ($1, $2, 'b2g.retention.probe', now() - make_interval(days => $3))`,
        [owner.tenantId, owner.userId, days]);
    }
  });
  const pruned = await pruneAuditRetention({ tenantId: owner.tenantId, userId: owner.userId });
  assert.deepEqual(pruned, { login: 1, audit: 1 });
  await db(async (client) => {
    const login = await client.query('SELECT count(*)::int AS n FROM login_events WHERE tenant_id = $1', [owner.tenantId]);
    assert.equal(login.rows[0].n, 2, 'the 200-day and 400-day login rows survive the aligned 1095-day rule');
    const audit = await client.query(
      "SELECT count(*)::int AS n FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'b2g.retention.probe'", [owner.tenantId]);
    assert.equal(audit.rows[0].n, 2);
  });
});
