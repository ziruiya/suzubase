const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, configureRuntime, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

// J5-3: OneDrive connector surface (drives enumeration, upload and
// download actions), the polling delta change-detection layer
// (connector.fileChanged trigger materializing changed files as
// records through the normal write funnel), the F-1 expiry-notice
// epoch dedup (a genuine second transition into expired on the same
// UTC day notifies again; one transition still notifies exactly
// once), and the F-2 worker hardening (a forged SYSTEM row whose
// eventType or payload.connectionId does not match is never mailed).
// Everything is proven against the Graph stand-in on 127.0.0.1:18781;
// real Microsoft 365 live verification remains deferred by the
// 2026-12-13 ledger ruling and nothing here claims a live connection.
const STUB = 'http://127.0.0.1:18781';
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const maintenanceContext = (tenantId) => Object.freeze({ tenantId, userId: NIL_UUID });
const emptyGroup = { operator: 'and', groups: [] };
const ruleConfig = (actions, extra = {}) => ({
  schemaVersion: 1, ...extra,
  trigger: { eventType: 'record.created', allowManual: true },
  conditions: { eventSnapshot: emptyGroup, currentState: emptyGroup }, actions,
});

async function stubMode(mode) {
  const response = await fetch(`${STUB}/__control`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }),
  });
  assert.equal(response.status, 200);
}
async function stubReset() {
  const response = await fetch(`${STUB}/__reset`, { method: 'POST' });
  assert.equal(response.status, 200);
}
async function stubRequests() {
  const response = await fetch(`${STUB}/__requests`);
  assert.equal(response.status, 200);
  return (await response.json()).requests;
}
async function drivePut(item) {
  const response = await fetch(`${STUB}/__drive/put`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(item),
  });
  assert.equal(response.status, 200);
}
async function dbClient() {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  return client;
}
async function setGate(token, state) {
  return expectRequest(200, '/tenant/feature-gates/j5-connectors', {
    token, method: 'PUT', body: { state },
  });
}
async function makeConnection(token, service, extra = {}) {
  const result = await expectRequest(201, '/tenant/connector-connections', {
    token, method: 'POST', body: { service, name: `${service} conn`, ...extra },
  });
  return result.connection;
}
async function authorize(token, connectionId) {
  const start = await expectRequest(201, `/tenant/connector-connections/${connectionId}/authorize-start`, {
    token, method: 'POST', body: {},
  });
  const complete = await request(`/tenant/connector-connections/${connectionId}/authorize-complete`, {
    token, method: 'POST', body: { code: 'stub-code', state: start.state },
  });
  assert.equal(complete.status, 201, JSON.stringify(complete.body));
  return complete.body.connection;
}
const writer = (token, base) => (path, body, method = 'POST', code = 201) =>
  expectRequest(code, base + path, { token, body, method });

async function makeRule(write, name, config, grant) {
  const saved = await write('/automation/rules', { name, config });
  const version = saved.version.version;
  await write(`/automation/rules/${saved.rule.id}/grants`, { version, ...grant });
  const preflight = await write(`/automation/rules/${saved.rule.id}/preflight`, { version });
  assert.equal(preflight.publishable, true, `preflight must pass for ${name}: ${JSON.stringify(preflight.findings)}`);
  await write(`/automation/rules/${saved.rule.id}/publish`, { version });
  await write(`/automation/rules/${saved.rule.id}/enable`, { enabled: true });
  return { id: saved.rule.id, version, saved };
}
async function manualRun(base, token, ruleId, recordId, key) {
  return expectRequest(201, `${base}/automation/rules/${ruleId}/manual-runs`, {
    token, method: 'POST', body: { recordId, idempotencyKey: key },
  });
}
function buildEngine() {
  const { AppSchemaService } = require('../../../apps/api/dist/app-schema.js');
  const { AuthorizationService } = require('../../../apps/api/dist/authorization.js');
  const { AutomationService } = require('../../../apps/api/dist/automation.js');
  const { NotificationPlanner } = require('../../../apps/api/dist/notification-planner.js');
  const { RecordQueryService } = require('../../../apps/api/dist/record-query.js');
  const { RecordService } = require('../../../apps/api/dist/records.js');
  const { FileService } = require('../../../apps/api/dist/files.js');
  const { WorkflowRuntimeService } = require('../../../apps/api/dist/workflow-runtime.js');
  const { FeatureGateService } = require('../../../apps/api/dist/feature-gates.js');
  const { ExternalDataService } = require('../../../apps/api/dist/external-apps.js');
  const authorization = new AuthorizationService();
  const schema = new AppSchemaService(authorization, new FeatureGateService());
  const planner = new NotificationPlanner(schema, authorization);
  const externalData = new ExternalDataService(schema, authorization);
  const records = new RecordService(schema, authorization,
    new RecordQueryService(schema, authorization, externalData), new FileService(schema, authorization), planner, externalData, new FeatureGateService());
  return new AutomationService(schema, authorization, records,
    new WorkflowRuntimeService(schema, authorization, planner));
}
async function uploadFile(base, token, name, body, type = 'text/plain') {
  const origin = process.env.TEST_API_URL ?? 'http://api:3000';
  const response = await fetch(new URL(base + '/files?' + new URLSearchParams({ name, type }), origin), {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' }, body,
  });
  assert.equal(response.status, 201, await response.clone().text().catch(() => ''));
  return response.json();
}
async function downloadFile(base, token, fileId) {
  const origin = process.env.TEST_API_URL ?? 'http://api:3000';
  const response = await fetch(new URL(base + '/files/' + fileId, origin), {
    headers: { Authorization: 'Bearer ' + token },
  });
  assert.equal(response.status, 200);
  return Buffer.from(await response.arrayBuffer()).toString('utf8');
}

test('J53-1 OneDrive connection surface: scopes, drives enumeration, fail-closed service binding', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');

  const drive = await makeConnection(token, 'onedrive');
  assert.equal(drive.status, 'pending_auth');
  const start = await expectRequest(201, `/tenant/connector-connections/${drive.id}/authorize-start`, {
    token, method: 'POST', body: {},
  });
  const scope = new URL(start.authorizeUrl).searchParams.get('scope') ?? '';
  assert.ok(scope.includes('Files.ReadWrite'), `onedrive scope must include Files.ReadWrite: ${scope}`);
  assert.ok(scope.includes('offline_access'));
  const completed = await authorize(token, drive.id);
  assert.equal(completed.status, 'active');

  const drives = await expectRequest(200, `/tenant/connector-connections/${drive.id}/drives`, { token });
  assert.deepEqual(drives.drives, [{ id: 'drive-1', displayName: 'OneDrive' }]);

  const teams = await makeConnection(token, 'teams');
  await authorize(token, teams.id);
  const refused = await request(`/tenant/connector-connections/${teams.id}/drives`, { token });
  assert.equal(refused.status, 400, 'drives on a non-onedrive connection must be refused');

  const bad = await request('/tenant/connector-connections', {
    token, method: 'POST', body: { service: 'dropbox', name: 'nope' },
  });
  assert.equal(bad.status, 400, 'unknown services stay refused');
});

test('J53-2 F-1: a genuine second expiry transition on the same UTC day notifies again', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');
  const connection = await makeConnection(token, 'teams');
  await stubMode('token-shortlived');
  await authorize(token, connection.id);

  const client = await dbClient();
  const expiryNotices = async () => (await client.query(
    "SELECT dedup_key FROM notifications WHERE tenant_id = $1 AND rule_key = 'CONNECTOR_AUTHORIZATION_EXPIRED' ORDER BY created_at",
    [admin.tenantId])).rows;
  try {
    await stubMode('refresh-invalid');
    assert.equal((await request(`/tenant/connector-connections/${connection.id}/teams`, { token })).status, 401);
    let notices = await expiryNotices();
    assert.equal(notices.length, 1, 'first transition notifies once');
    assert.match(notices[0].dedup_key, /:e1$/);

    // Repeating the failing call while already expired: no duplicate.
    assert.equal((await request(`/tenant/connector-connections/${connection.id}/teams`, { token })).status, 401);
    assert.equal((await expiryNotices()).length, 1, 'the same transition still notifies exactly once');

    // Recover (re-authorize bumps the auth epoch), then expire again
    // the same day: the second genuine transition must notify again.
    await stubReset();
    await stubMode('token-shortlived');
    const recovered = await authorize(token, connection.id);
    assert.equal(recovered.status, 'active');
    await stubMode('refresh-invalid');
    assert.equal((await request(`/tenant/connector-connections/${connection.id}/teams`, { token })).status, 401);
    notices = await expiryNotices();
    assert.equal(notices.length, 2, 'the second genuine transition notifies again (F-1)');
    assert.match(notices[1].dedup_key, /:e2$/);
  } finally { await client.end(); }
});

test('J53-3 F-2: forged SYSTEM rows are skipped by the mail worker; the genuine row is mailed', async () => {
  configureRuntime();
  const admin = await provision({ isAdmin: true });
  const connectionId = randomUUID();
  const { deliverNotificationEmail } = require('../../../apps/api/dist/notification-worker.js');
  const sent = [];
  const send = async (email, deliveryId) => { sent.push({ email, deliveryId }); };
  const client = await dbClient();
  const insert = async (eventType, payload) => {
    const id = randomUUID();
    await client.query(
      `INSERT INTO notifications (tenant_id, id, source_type, user_id, rule_key, title, body, email_state,
         email_next_at, source_event_id, dedup_key, event_type, target_role, payload)
       VALUES ($1, $2, 'SYSTEM', $3, 'CONNECTOR_AUTHORIZATION_EXPIRED', 't', 'b', 'pending',
         now() - interval '1 minute', $4, $5, $6, 'TENANT_ADMIN', $7::jsonb)`,
      [admin.tenantId, id, admin.userId, randomUUID(), `forged-test:${id}`, eventType, JSON.stringify(payload)]);
    return id;
  };
  try {
    const wrongEvent = await insert('FORGED_EVENT_TYPE', { connectionId });
    const noConnection = await insert('CONNECTOR_AUTHORIZATION_EXPIRED', {});
    const wrongRule = await insert('CONNECTOR_AUTHORIZATION_EXPIRED', { connectionId });
    // wrongRule carries the right eventType/payload but is inserted
    // under a different rule key: it must fall to the ordinary path
    // (no appId) and be skipped as well, never mailed.
    await client.query("UPDATE notifications SET rule_key = 'SOME_OTHER_RULE' WHERE id = $1", [wrongRule]);
    const genuine = await insert('CONNECTOR_AUTHORIZATION_EXPIRED', { connectionId });

    const context = maintenanceContext(admin.tenantId);
    for (let i = 0; i < 6; i += 1) {
      if (!(await deliverNotificationEmail(context, send))) break;
    }
    assert.equal(sent.length, 1, 'exactly the genuine row is mailed');
    assert.equal(sent[0].email, `${admin.userId}@example.test`);
    const states = await client.query(
      'SELECT id, email_state FROM notifications WHERE tenant_id = $1', [admin.tenantId]);
    const byId = new Map(states.rows.map((row) => [row.id, row.email_state]));
    assert.equal(byId.get(genuine), 'sent');
    assert.equal(byId.get(wrongEvent), 'skipped');
    assert.equal(byId.get(noConnection), 'skipped');
    // The renamed-rule row is outside the worker's selection entirely
    // (SYSTEM mail is selected by rule key), so it is never mailed and
    // simply stays pending in the center.
    assert.equal(byId.get(wrongRule), 'pending');
  } finally { await client.end(); }
});

test('J53-4 OneDrive upload and download actions move real bytes through the stub', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');
  const drive = await makeConnection(token, 'onedrive');
  await authorize(token, drive.id);

  const app = await createApp(token, 'j53-files');
  const base = `/apps/${app.id}`;
  const write = writer(token, base);
  const attach = await addField(token, app.id, 'j53_attach', 'attachment');
  await publish(token, app.id);

  // The upload endpoint enforces content signatures, so the fixture
  // is a minimal PDF carrying a marker line (same shape as G1-07).
  const pdfBody = Buffer.from('%PDF-1.4\nupload-body-53\n%%EOF\n');
  const uploaded = await uploadFile(base, token, 'report.pdf', pdfBody, 'application/pdf');
  const record = await write('/records', { data: { [attach.fieldId]: JSON.stringify([uploaded.id]) } });

  const uploadRule = await makeRule(write, 'J53 upload', ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_ONEDRIVE_UPLOAD', connector: {
      connectionId: drive.id, sourceFieldId: attach.fieldId, folderPath: 'Inbox' } },
  ]), {
    sourceAppId: app.id, readableFieldIds: [attach.fieldId], targetAppIds: [], writableFieldIds: [],
    allowedOperations: ['CONNECTOR_ONEDRIVE_UPLOAD'],
  });
  const uploadRun = await manualRun(base, token, uploadRule.id, record.id, 'j53-upload-1');
  assert.equal(uploadRun.run.status, 'SUCCEEDED', JSON.stringify(uploadRun));
  assert.match(uploadRun.actions[0].resultRef, /^onedrive-upload:/);
  const put = (await stubRequests()).find((entry) => entry.method === 'PUT'
    && entry.path === '/v1.0/me/drive/root:/Inbox/report.pdf:/content');
  assert.ok(put, 'the stub must see the simple-upload PUT');
  assert.equal(Buffer.from(put.body.base64, 'base64').toString('utf8'), pdfBody.toString('utf8'));

  // Negative: a record without attachments fails with the
  // configuration code instead of uploading nothing silently.
  const empty = await write('/records', { data: {} });
  const emptyRun = await manualRun(base, token, uploadRule.id, empty.id, 'j53-upload-2');
  assert.equal(emptyRun.run.status, 'FAILED');
  assert.equal(emptyRun.actions[0].errorCode, 'CONNECTOR_CONFIGURATION_ERROR');

  const downloadRule = await makeRule(write, 'J53 download', ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_ONEDRIVE_DOWNLOAD', connector: {
      connectionId: drive.id, itemId: 'file-a', targetFieldId: attach.fieldId } },
  ]), {
    sourceAppId: app.id, readableFieldIds: [], targetAppIds: [], writableFieldIds: [attach.fieldId],
    allowedOperations: ['CONNECTOR_ONEDRIVE_DOWNLOAD'],
  });
  const target = await write('/records', { data: {} });
  const downloadRun = await manualRun(base, token, downloadRule.id, target.id, 'j53-download-1');
  assert.equal(downloadRun.run.status, 'SUCCEEDED', JSON.stringify(downloadRun));
  assert.equal(downloadRun.actions[0].resultRef, 'onedrive-download:file-a');
  const list = await expectRequest(200, `${base}/records`, { token });
  const after = (list.items ?? list).find((entry) => entry.id === target.id);
  assert.ok(after, 'the download target record must be listed');
  const attachedIds = JSON.parse(after.data[attach.fieldId]);
  assert.equal(attachedIds.length, 1);
  assert.notEqual(attachedIds[0], uploaded.id);
  assert.equal(await downloadFile(base, token, attachedIds[0]), 'alpha-body');
});

async function watchRuleSetup(t) {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');
  const drive = await makeConnection(token, 'onedrive');
  await authorize(token, drive.id);
  const app = await createApp(token, 'j53-watch');
  const base = `/apps/${app.id}`;
  const write = writer(token, base);
  const name = await addField(token, app.id, 'j53_name', 'text');
  const attach = await addField(token, app.id, 'j53_file', 'attachment');
  const kind = await addField(token, app.id, 'j53_kind', 'text');
  await publish(token, app.id);
  const config = {
    schemaVersion: 1,
    trigger: { eventType: 'connector.fileChanged', connectorFileWatch: {
      connectionId: drive.id, kinds: ['added', 'changed'], fileMappings: [
        { targetFieldId: name.fieldId, mode: 'source', sourceFieldId: 'filename' },
        { targetFieldId: attach.fieldId, mode: 'source', sourceFieldId: 'file' },
        { targetFieldId: kind.fieldId, mode: 'source', sourceFieldId: 'changekind' },
      ] } },
    conditions: { eventSnapshot: emptyGroup, currentState: emptyGroup },
    actions: [{ actionId: randomUUID(), type: 'NOTIFY', notify: {
      title: 'File {{' + name.fieldId + '}}', recipientUserIds: [admin.userId] } }],
  };
  const rule = await makeRule(write, 'J53 watch', config, {
    sourceAppId: app.id, readableFieldIds: [name.fieldId], targetAppIds: [],
    writableFieldIds: [name.fieldId, attach.fieldId, kind.fieldId],
    allowedOperations: ['NOTIFY'],
  });
  return { admin, token, app, base, name, attach, kind, rule };
}

test('J53-5 detection: baseline first, added fires once, re-poll dedups, changed fires again', async () => {
  const { admin, token, app, base, name, attach, kind, rule } = await watchRuleSetup();
  const engine = buildEngine();
  const context = maintenanceContext(admin.tenantId);
  const client = await dbClient();
  const runs = async () => (await client.query(
    'SELECT status FROM automation_runs WHERE tenant_id = $1 AND rule_id = $2 ORDER BY started_at',
    [admin.tenantId, rule.id])).rows;
  const records = async () => (await client.query(
    'SELECT data FROM records WHERE tenant_id = $1 AND app_id = $2 ORDER BY created_at',
    [admin.tenantId, app.id])).rows;
  const t0 = Date.now();
  try {
    const first = await engine.processConnectorFileWatches(context, { now: new Date(t0) });
    assert.equal(first.watches, 1);
    assert.equal(first.fired, 0, 'the first poll only establishes the baseline');
    assert.equal((await runs()).length, 0);
    const baselineEvents = await client.query(
      "SELECT change_kind, count(*)::int AS n FROM connector_file_events WHERE tenant_id = $1 GROUP BY change_kind",
      [admin.tenantId]);
    assert.deepEqual(baselineEvents.rows, [{ change_kind: 'baseline', n: 2 }]);

    await drivePut({ id: 'file-c', name: 'gamma.txt', content: 'gamma-body' });
    const second = await engine.processConnectorFileWatches(context, { now: new Date(t0 + 901_000) });
    assert.equal(second.fired, 1);
    const runRows = await runs();
    assert.equal(runRows.length, 1);
    assert.equal(runRows[0].status, 'SUCCEEDED');
    const created = await records();
    assert.equal(created.length, 1);
    assert.equal(created[0].data[name.fieldId], 'gamma.txt');
    assert.equal(created[0].data[kind.fieldId], 'added');
    const gammaFile = JSON.parse(created[0].data[attach.fieldId])[0];
    assert.equal(await downloadFile(base, token, gammaFile), 'gamma-body');
    const notices = await client.query(
      "SELECT count(*)::int AS n FROM notifications WHERE tenant_id = $1 AND title = 'File gamma.txt'",
      [admin.tenantId]);
    assert.equal(notices.rows[0].n, 1, 'the run actions (NOTIFY) executed for the materialized record');

    const third = await engine.processConnectorFileWatches(context, { now: new Date(t0 + 1_802_000) });
    assert.equal(third.fired, 0, 'an unchanged delta never refires');
    assert.equal((await runs()).length, 1);

    await drivePut({ id: 'file-c', name: 'gamma.txt', content: 'gamma-v2' });
    const fourth = await engine.processConnectorFileWatches(context, { now: new Date(t0 + 2_703_000) });
    assert.equal(fourth.fired, 1);
    assert.equal((await runs()).length, 2);
    const after = await records();
    assert.equal(after.length, 2);
    assert.equal(after[1].data[kind.fieldId], 'changed');
    const v2File = JSON.parse(after[1].data[attach.fieldId])[0];
    assert.equal(await downloadFile(base, token, v2File), 'gamma-v2');

    // Tenant isolation: another tenant's pass sees none of this.
    const other = await provision({ isAdmin: true });
    const isolated = await engine.processConnectorFileWatches(maintenanceContext(other.tenantId), { now: new Date(t0 + 3_604_000) });
    assert.equal(isolated.watches, 0);
  } finally { await client.end(); }
});

test('J53-6 detection: a failing poll backs off without advancing the cursor, then recovers exactly once', async () => {
  const { admin, rule } = await watchRuleSetup();
  const engine = buildEngine();
  const context = maintenanceContext(admin.tenantId);
  const client = await dbClient();
  const t0 = Date.now();
  const watch = async () => (await client.query(
    'SELECT status, delta_cursor, consecutive_failures, last_error FROM connector_file_watches WHERE tenant_id = $1 AND rule_id = $2',
    [admin.tenantId, rule.id])).rows[0];
  try {
    await engine.processConnectorFileWatches(context, { now: new Date(t0) });
    const baseline = await watch();
    assert.ok(baseline.delta_cursor);
    await stubMode('delta-500');
    await drivePut({ id: 'file-d', name: 'delta.txt', content: 'delta-body' });
    await engine.processConnectorFileWatches(context, { now: new Date(t0 + 901_000) });
    const failed = await watch();
    assert.equal(failed.consecutive_failures, 1);
    assert.equal(failed.delta_cursor, baseline.delta_cursor, 'a failed poll never advances the cursor');
    assert.ok(failed.last_error, 'the failure is recorded on the watch');

    // Clear only the failure mode (a full stub reset would reseed the
    // drive and rewind its version counter, invalidating the cursor).
    await stubMode('ok');
    // Backoff for one failure is 2 intervals; polling after it must
    // succeed and fire the pending change exactly once.
    const recovered = await engine.processConnectorFileWatches(context, { now: new Date(t0 + 901_000 + 1_801_000) });
    assert.equal(recovered.fired, 1);
    const after = await watch();
    assert.equal(after.consecutive_failures, 0);
    const runCount = await client.query(
      'SELECT count(*)::int AS n FROM automation_runs WHERE tenant_id = $1 AND rule_id = $2',
      [admin.tenantId, rule.id]);
    assert.equal(runCount.rows[0].n, 1);
  } finally { await client.end(); }
});

test('J53-7 detection: a revoked grant pauses the watch and the rule authorization latch', async () => {
  const { admin, rule } = await watchRuleSetup();
  const engine = buildEngine();
  const context = maintenanceContext(admin.tenantId);
  const client = await dbClient();
  const t0 = Date.now();
  try {
    await engine.processConnectorFileWatches(context, { now: new Date(t0) });
    await client.query(
      'UPDATE automation_grants SET revoked_at = now() WHERE tenant_id = $1 AND rule_id = $2',
      [admin.tenantId, rule.id]);
    await drivePut({ id: 'file-e', name: 'echo.txt', content: 'echo-body' });
    const result = await engine.processConnectorFileWatches(context, { now: new Date(t0 + 901_000) });
    assert.equal(result.fired, 0);
    const watchRow = (await client.query(
      'SELECT status FROM connector_file_watches WHERE tenant_id = $1 AND rule_id = $2',
      [admin.tenantId, rule.id])).rows[0];
    assert.equal(watchRow.status, 'PAUSED');
    const ruleRow = (await client.query(
      'SELECT auth_paused_at FROM automation_rules WHERE tenant_id = $1 AND id = $2',
      [admin.tenantId, rule.id])).rows[0];
    assert.ok(ruleRow.auth_paused_at, 'the authorization latch is set, matching other grant-loss paths');
    const runCount = await client.query(
      'SELECT count(*)::int AS n FROM automation_runs WHERE tenant_id = $1 AND rule_id = $2',
      [admin.tenantId, rule.id]);
    assert.equal(runCount.rows[0].n, 0);
  } finally { await client.end(); }
});

test('J53-10 F3: download itemPath traversal segments are refused at the validation layer', async () => {
  configureRuntime();
  await stubReset();
  // The deployment monthly step cap is 3 per tenant and every
  // connector action attempt spends a step, so the spellings are
  // spread over two tenants to keep the cap out of this test.
  const scenario = async (appCode) => {
    const admin = await provision({ isAdmin: true });
    const token = await login(admin);
    await setGate(token, 'available');
    const drive = await makeConnection(token, 'onedrive');
    await authorize(token, drive.id);
    const app = await createApp(token, appCode);
    const base = `/apps/${app.id}`;
    const write = writer(token, base);
    const attach = await addField(token, app.id, 'j53_pattach', 'attachment');
    await publish(token, app.id);
    const record = await write('/records', { data: {} });
    const downloadRule = async (name, connector) => makeRule(write, name, ruleConfig([
      { actionId: randomUUID(), type: 'CONNECTOR_ONEDRIVE_DOWNLOAD', connector },
    ]), {
      sourceAppId: app.id, readableFieldIds: [], targetAppIds: [], writableFieldIds: [attach.fieldId],
      allowedOperations: ['CONNECTOR_ONEDRIVE_DOWNLOAD'],
    });
    return { token, base, attach, record, drive, downloadRule };
  };
  const expectRefused = async (ctx, itemPath, key) => {
    const rule = await ctx.downloadRule(`J53 path ${key}`, {
      connectionId: ctx.drive.id, itemPath, targetFieldId: ctx.attach.fieldId });
    const before = (await stubRequests()).length;
    const run = await manualRun(ctx.base, ctx.token, rule.id, ctx.record.id, `j53-path-${key}`);
    assert.equal(run.run.status, 'FAILED', `${itemPath}: ${JSON.stringify(run)}`);
    assert.equal(run.actions[0].errorCode, 'CONNECTOR_CONFIGURATION_ERROR', itemPath);
    const after = (await stubRequests()).slice(before);
    assert.ok(!after.some((entry) => entry.path.startsWith('/v1.0/me/drive')
      || entry.path === '/v1.0/me/me'),
    `${itemPath}: no drive request may leave for a traversal path: ${JSON.stringify(after)}`);
  };

  // Raw, percent-encoded, and separator-smuggled traversal spellings:
  // each must fail as a configuration error BEFORE any Graph request
  // for the item is made (the pre-fix shape relied on URL
  // normalization, which resolved '..' outside the drive prefix).
  const first = await scenario('j53-paths-a');
  await expectRefused(first, '../../me', 'raw');
  await expectRefused(first, '%2e%2e/%2e%2e/me', 'encoded');
  const second = await scenario('j53-paths-b');
  await expectRefused(second, '..%2fsecret.txt', 'smuggled');
  await expectRefused(second, 'Inbox/../../me', 'nested');

  // A plain root-relative path still downloads (no false positive).
  const good = await first.downloadRule('J53 path good', {
    connectionId: first.drive.id, itemPath: 'alpha.txt', targetFieldId: first.attach.fieldId });
  const goodRun = await manualRun(first.base, first.token, good.id, first.record.id, 'j53-path-good');
  assert.equal(goodRun.run.status, 'SUCCEEDED', JSON.stringify(goodRun));
  assert.equal(goodRun.actions[0].resultRef, 'onedrive-download:file-a');
  const list = await expectRequest(200, `${first.base}/records`, { token: first.token });
  const afterRecord = (list.items ?? list).find((entry) => entry.id === first.record.id);
  const attachedIds = JSON.parse(afterRecord.data[first.attach.fieldId]);
  assert.equal(attachedIds.length, 1);
  assert.equal(await downloadFile(first.base, first.token, attachedIds[0]), 'alpha-body');
});

test('J53-9 F2 regression: a delta window beyond the 200 cap drains over later passes, nothing starved', async () => {
  const { admin, rule } = await watchRuleSetup();
  const engine = buildEngine();
  const context = maintenanceContext(admin.tenantId);
  const client = await dbClient();
  const t0 = Date.now();
  const watchRow = async () => (await client.query(
    'SELECT delta_cursor FROM connector_file_watches WHERE tenant_id = $1 AND rule_id = $2',
    [admin.tenantId, rule.id])).rows[0];
  const ledgerCount = async () => (await client.query(
    'SELECT count(*)::int AS n FROM connector_file_events WHERE tenant_id = $1',
    [admin.tenantId])).rows[0].n;
  const runCount = async () => (await client.query(
    'SELECT count(*)::int AS n FROM automation_runs WHERE tenant_id = $1 AND rule_id = $2',
    [admin.tenantId, rule.id])).rows[0].n;
  try {
    const first = await engine.processConnectorFileWatches(context, { now: new Date(t0) });
    assert.equal(first.fired, 0, 'baseline only');
    const baselineCursor = (await watchRow()).delta_cursor;
    assert.ok(baselineCursor);
    assert.equal(await ledgerCount(), 2, 'the two seeded items are baselined');

    // 205 new items in one delta window: five beyond the per-pass cap.
    for (let i = 1; i <= 205; i += 1) {
      const tag = String(i).padStart(3, '0');
      await drivePut({ id: `bulk-${tag}`, name: `bulk-${tag}.txt`, content: `bulk-body-${tag}` });
    }
    const second = await engine.processConnectorFileWatches(context, { now: new Date(t0 + 901_000) });
    assert.equal(second.fired, 200, 'the cap spends one pass on 200 NEW entries');
    assert.equal(await runCount(), 200);
    assert.equal(await ledgerCount(), 202, 'processed entries are ledgered');
    assert.equal((await watchRow()).delta_cursor, baselineCursor,
      'the cursor must NOT advance while new entries remain beyond the cap');

    // The decisive regression assertion (J53-F2): the next pass skips
    // the 200 ledgered entries WITHOUT spending budget on them, so
    // items 201-205 are finally processed -- under the pre-fix shape
    // (slice the raw window, then dedup) they starved forever and
    // never even reached the ledger.
    const third = await engine.processConnectorFileWatches(context, { now: new Date(t0 + 1_802_000) });
    assert.equal(third.fired, 5, 'the remaining five entries fire on the next pass');
    assert.equal(await runCount(), 205, 'every window entry fired exactly once');
    assert.equal(await ledgerCount(), 207, 'every window entry is ledgered');
    assert.notEqual((await watchRow()).delta_cursor, baselineCursor,
      'once the window is drained the cursor advances');

    const fourth = await engine.processConnectorFileWatches(context, { now: new Date(t0 + 2_703_000) });
    assert.equal(fourth.fired, 0, 'a drained window never refires');
    assert.equal(await runCount(), 205);
  } finally { await client.end(); }
});

test('J53-8 detection and action configuration is validated at save and publish time', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');
  const drive = await makeConnection(token, 'onedrive');
  await authorize(token, drive.id);
  const teams = await makeConnection(token, 'teams');
  await authorize(token, teams.id);
  const app = await createApp(token, 'j53-validate');
  const base = `/apps/${app.id}`;
  const write = writer(token, base);
  const name = await addField(token, app.id, 'j53_vname', 'text');
  const attach = await addField(token, app.id, 'j53_vattach', 'attachment');
  await publish(token, app.id);
  const conditions = { eventSnapshot: emptyGroup, currentState: emptyGroup };

  const noWatch = await request(`${base}/automation/rules`, { token, method: 'POST', body: {
    name: 'no watch', config: { schemaVersion: 1, conditions,
      trigger: { eventType: 'connector.fileChanged' }, actions: [] } } });
  assert.equal(noWatch.status, 400, 'fileChanged without a watch definition is refused');

  const badKey = await request(`${base}/automation/rules`, { token, method: 'POST', body: {
    name: 'bad key', config: { schemaVersion: 1, conditions, actions: [],
      trigger: { eventType: 'connector.fileChanged', connectorFileWatch: {
        connectionId: drive.id, kinds: ['added'], fileMappings: [
          { targetFieldId: name.fieldId, mode: 'source', sourceFieldId: 'bogus' }] } } } } });
  assert.equal(badKey.status, 400, 'unknown reserved source keys are refused');

  const bothPaths = await request(`${base}/automation/rules`, { token, method: 'POST', body: {
    name: 'both paths', config: ruleConfig([
      { actionId: randomUUID(), type: 'CONNECTOR_ONEDRIVE_DOWNLOAD', connector: {
        connectionId: drive.id, itemId: 'file-a', itemPath: 'x.txt', targetFieldId: attach.fieldId } }]) } });
  assert.equal(bothPaths.status, 400, 'download takes exactly one of itemId/itemPath');

  const noSource = await request(`${base}/automation/rules`, { token, method: 'POST', body: {
    name: 'no source', config: ruleConfig([
      { actionId: randomUUID(), type: 'CONNECTOR_ONEDRIVE_UPLOAD', connector: { connectionId: drive.id } }]) } });
  assert.equal(noSource.status, 400, 'upload requires its source attachment field');

  // Publish-time binding: a watch over a Teams connection is blocked
  // by preflight with its own code.
  const saved = await write('/automation/rules', { name: 'wrong service watch', config: {
    schemaVersion: 1, conditions, actions: [],
    trigger: { eventType: 'connector.fileChanged', connectorFileWatch: {
      connectionId: teams.id, kinds: ['added'], fileMappings: [
        { targetFieldId: name.fieldId, mode: 'source', sourceFieldId: 'filename' }] } } } });
  const version = saved.version.version;
  await write(`/automation/rules/${saved.rule.id}/grants`, {
    version, sourceAppId: app.id, readableFieldIds: [], targetAppIds: [],
    writableFieldIds: [name.fieldId], allowedOperations: [],
  });
  const preflight = await write(`/automation/rules/${saved.rule.id}/preflight`, { version });
  assert.equal(preflight.publishable, false);
  assert.ok(preflight.findings.some((finding) => finding.code === 'CONNECTOR_WATCH_SERVICE_MISMATCH'),
    JSON.stringify(preflight.findings));
});
