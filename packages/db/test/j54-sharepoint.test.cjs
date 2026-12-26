const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, configureRuntime, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

// J5-4: SharePoint connector surface (sites / site drives / site lists
// enumeration bounded by the authorized account's own visibility),
// the four SharePoint actions (upload / download over a named site
// drive reusing the OneDrive executor body, folder creation, list
// item append), and the detection layer extended to SharePoint site
// drives with the J5-3-corrected drain semantics. Everything is
// proven against the Graph stand-in on 127.0.0.1:18781, whose world
// contains a second site (site-hidden) that the authorized account
// cannot see: it is never enumerated and direct access answers
// exactly like a site that does not exist. Real Microsoft 365 live
// verification remains deferred (Entra registration and the tenant
// source are undecided); nothing here claims a live connection.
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
async function spDrivePut(item) {
  const response = await fetch(`${STUB}/__spdrive/put`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(item),
  });
  assert.equal(response.status, 200);
}
async function stubListItems() {
  const response = await fetch(`${STUB}/__listitems`);
  assert.equal(response.status, 200);
  return (await response.json()).listItems;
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

test('J54-1 SharePoint service surface: scopes, visibility-bounded enumeration, no existence leak', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');

  const sp = await makeConnection(token, 'sharepoint');
  assert.equal(sp.status, 'pending_auth');
  const start = await expectRequest(201, `/tenant/connector-connections/${sp.id}/authorize-start`, {
    token, method: 'POST', body: {},
  });
  const scope = new URL(start.authorizeUrl).searchParams.get('scope') ?? '';
  assert.ok(scope.includes('Sites.ReadWrite.All'), `sharepoint scope must include Sites.ReadWrite.All: ${scope}`);
  assert.ok(scope.includes('offline_access'));
  const completed = await authorize(token, sp.id);
  assert.equal(completed.status, 'active');

  const sites = await expectRequest(200, `/tenant/connector-connections/${sp.id}/sites`, { token });
  assert.deepEqual(sites.sites, [{ id: 'site-1', displayName: 'Team Site' }]);
  assert.ok(!JSON.stringify(sites).includes('site-hidden'), 'enumeration must not leak the hidden site');

  const drives = await expectRequest(200, `/tenant/connector-connections/${sp.id}/sites/site-1/drives`, { token });
  assert.deepEqual(drives.drives, [{ id: 'sp-drive-1', displayName: 'Documents' }]);
  const lists = await expectRequest(200, `/tenant/connector-connections/${sp.id}/sites/site-1/lists`, { token });
  assert.deepEqual(lists.lists, [{ id: 'list-1', displayName: 'Tasks' }]);

  // A site outside the authorized account's visibility answers
  // exactly like a site that does not exist: an error, and the error
  // surface carries nothing about the hidden site.
  const hidden = await request(`/tenant/connector-connections/${sp.id}/sites/site-hidden/drives`, { token });
  assert.ok(hidden.status >= 400, `hidden site access must fail, got ${hidden.status}`);
  assert.ok(!JSON.stringify(hidden.body).includes('Hidden'), 'the error must not name the hidden site');
  const missing = await request(`/tenant/connector-connections/${sp.id}/sites/site-nope/lists`, { token });
  assert.equal(missing.status, hidden.status, 'hidden and nonexistent sites are indistinguishable');

  // The pickers are bound to the sharepoint service kind.
  const drive = await makeConnection(token, 'onedrive');
  await authorize(token, drive.id);
  const refused = await request(`/tenant/connector-connections/${drive.id}/sites`, { token });
  assert.equal(refused.status, 400, 'sites on a non-sharepoint connection must be refused');
});

async function filesScenario(appCode) {
  configureRuntime();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');
  const sp = await makeConnection(token, 'sharepoint');
  await authorize(token, sp.id);
  const app = await createApp(token, appCode);
  const base = `/apps/${app.id}`;
  const write = writer(token, base);
  const attach = await addField(token, app.id, 'j54_attach', 'attachment');
  const title = await addField(token, app.id, 'j54_title', 'text');
  await publish(token, app.id);
  return { admin, token, base, write, attach, title, sp, app };
}

test('J54-2a SharePoint upload moves bytes to the named drive; the binding check refuses foreign files', async () => {
  await stubReset();
  const { token, base, write, attach, sp, app } = await filesScenario('j54-files-a');
  const pdfBody = Buffer.from('%PDF-1.4\nupload-body-54\n%%EOF\n');
  const uploaded = await uploadFile(base, token, 'report.pdf', pdfBody, 'application/pdf');
  const record = await write('/records', { data: { [attach.fieldId]: JSON.stringify([uploaded.id]) } });

  const uploadRule = await makeRule(write, 'J54 SP upload', ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_SHAREPOINT_UPLOAD', connector: {
      connectionId: sp.id, driveId: 'sp-drive-1', sourceFieldId: attach.fieldId, folderPath: 'Inbox' } },
  ]), {
    sourceAppId: app.id, readableFieldIds: [attach.fieldId], targetAppIds: [], writableFieldIds: [],
    allowedOperations: ['CONNECTOR_SHAREPOINT_UPLOAD'],
  });
  const run = await manualRun(base, token, uploadRule.id, record.id, 'j54-upload-1');
  assert.equal(run.run.status, 'SUCCEEDED', JSON.stringify(run));
  assert.match(run.actions[0].resultRef, /^sharepoint-upload:/);
  const put = (await stubRequests()).find((entry) => entry.method === 'PUT'
    && entry.path === '/v1.0/drives/sp-drive-1/root:/Inbox/report.pdf:/content');
  assert.ok(put, 'the stub must see the simple-upload PUT on the named drive');
  assert.equal(Buffer.from(put.body.base64, 'base64').toString('utf8'), pdfBody.toString('utf8'));

  // Binding negative: a second record whose attachment field carries
  // the same file id WITHOUT a file_references binding to it (field
  // value planted directly, bypassing the write funnel) must fail
  // with the configuration code before any Graph request leaves.
  const other = await write('/records', { data: {} });
  const client = await dbClient();
  try {
    await client.query('UPDATE records SET data = $1::jsonb WHERE id = $2',
      [JSON.stringify({ [attach.fieldId]: JSON.stringify([uploaded.id]) }), other.id]);
  } finally { await client.end(); }
  const before = (await stubRequests()).length;
  const refused = await manualRun(base, token, uploadRule.id, other.id, 'j54-upload-2');
  assert.equal(refused.run.status, 'FAILED');
  assert.equal(refused.actions[0].errorCode, 'CONNECTOR_CONFIGURATION_ERROR');
  const after = (await stubRequests()).slice(before);
  assert.ok(!after.some((entry) => entry.method === 'PUT'),
    `no upload may leave for an unbound file: ${JSON.stringify(after)}`);
});

test('J54-2b SharePoint download by id and by path; traversal refused before any drive request', async () => {
  await stubReset();
  const { token, base, write, attach, sp, app } = await filesScenario('j54-files-b');
  const downloadById = await makeRule(write, 'J54 SP download id', ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_SHAREPOINT_DOWNLOAD', connector: {
      connectionId: sp.id, driveId: 'sp-drive-1', itemId: 'sp-file-a', targetFieldId: attach.fieldId } },
  ]), {
    sourceAppId: app.id, readableFieldIds: [], targetAppIds: [], writableFieldIds: [attach.fieldId],
    allowedOperations: ['CONNECTOR_SHAREPOINT_DOWNLOAD'],
  });
  const target = await write('/records', { data: {} });
  const run = await manualRun(base, token, downloadById.id, target.id, 'j54-download-1');
  assert.equal(run.run.status, 'SUCCEEDED', JSON.stringify(run));
  assert.equal(run.actions[0].resultRef, 'sharepoint-download:sp-file-a');
  const list = await expectRequest(200, `${base}/records`, { token });
  const after = (list.items ?? list).find((entry) => entry.id === target.id);
  const attachedIds = JSON.parse(after.data[attach.fieldId]);
  assert.equal(attachedIds.length, 1);
  assert.equal(await downloadFile(base, token, attachedIds[0]), 'sp-alpha-body');

  const downloadByPath = await makeRule(write, 'J54 SP download path', ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_SHAREPOINT_DOWNLOAD', connector: {
      connectionId: sp.id, driveId: 'sp-drive-1', itemPath: 'beta.txt', targetFieldId: attach.fieldId } },
  ]), {
    sourceAppId: app.id, readableFieldIds: [], targetAppIds: [], writableFieldIds: [attach.fieldId],
    allowedOperations: ['CONNECTOR_SHAREPOINT_DOWNLOAD'],
  });
  const target2 = await write('/records', { data: {} });
  const run2 = await manualRun(base, token, downloadByPath.id, target2.id, 'j54-download-2');
  assert.equal(run2.run.status, 'SUCCEEDED', JSON.stringify(run2));
  assert.equal(run2.actions[0].resultRef, 'sharepoint-download:sp-file-b');

  const traversal = await makeRule(write, 'J54 SP download traversal', ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_SHAREPOINT_DOWNLOAD', connector: {
      connectionId: sp.id, driveId: 'sp-drive-1', itemPath: '../../me', targetFieldId: attach.fieldId } },
  ]), {
    sourceAppId: app.id, readableFieldIds: [], targetAppIds: [], writableFieldIds: [attach.fieldId],
    allowedOperations: ['CONNECTOR_SHAREPOINT_DOWNLOAD'],
  });
  const before = (await stubRequests()).length;
  const refused = await manualRun(base, token, traversal.id, target2.id, 'j54-download-3');
  assert.equal(refused.run.status, 'FAILED');
  assert.equal(refused.actions[0].errorCode, 'CONNECTOR_CONFIGURATION_ERROR');
  const afterRequests = (await stubRequests()).slice(before);
  assert.ok(!afterRequests.some((entry) => entry.path.startsWith('/v1.0/drives')),
    `no drive request may leave for a traversal path: ${JSON.stringify(afterRequests)}`);
});

test('J54-2c SharePoint folder creation and list item append reach the stub with the record values', async () => {
  await stubReset();
  const { token, base, write, title, sp, app } = await filesScenario('j54-files-c');
  const folderRule = await makeRule(write, 'J54 SP folder', ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_SHAREPOINT_CREATE_FOLDER', connector: {
      connectionId: sp.id, driveId: 'sp-drive-1', folderName: 'Invoices {{' + title.fieldId + '}}' } },
  ]), {
    sourceAppId: app.id, readableFieldIds: [title.fieldId], targetAppIds: [], writableFieldIds: [],
    allowedOperations: ['CONNECTOR_SHAREPOINT_CREATE_FOLDER'],
  });
  const record = await write('/records', { data: { [title.fieldId]: '2026' } });
  const folderRun = await manualRun(base, token, folderRule.id, record.id, 'j54-folder-1');
  assert.equal(folderRun.run.status, 'SUCCEEDED', JSON.stringify(folderRun));
  assert.match(folderRun.actions[0].resultRef, /^sharepoint-folder:folder-/);
  const children = (await stubRequests()).find((entry) => entry.method === 'POST'
    && entry.path === '/v1.0/drives/sp-drive-1/items/root/children');
  assert.ok(children, 'the stub must see the folder creation POST');
  assert.equal(children.body.name, 'Invoices 2026', 'the folder name is template-rendered from the record');
  assert.equal(children.body['@microsoft.graph.conflictBehavior'], 'fail');

  const appendRule = await makeRule(write, 'J54 SP append', ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_SHAREPOINT_APPEND_ITEM', connector: {
      connectionId: sp.id, siteId: 'site-1', listId: 'list-1', itemFields: [
        { name: 'Title', mode: 'source', sourceFieldId: title.fieldId },
        { name: 'Status', mode: 'constant', value: 'Open' },
      ] } },
  ]), {
    sourceAppId: app.id, readableFieldIds: [title.fieldId], targetAppIds: [], writableFieldIds: [],
    allowedOperations: ['CONNECTOR_SHAREPOINT_APPEND_ITEM'],
  });
  const appendRun = await manualRun(base, token, appendRule.id, record.id, 'j54-append-1');
  assert.equal(appendRun.run.status, 'SUCCEEDED', JSON.stringify(appendRun));
  assert.match(appendRun.actions[0].resultRef, /^sharepoint-item:spitem-/);
  const items = await stubListItems();
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].fields, { Title: '2026', Status: 'Open' });
});

test('J54-3 SharePoint drive detection: baseline, added fires once, dedup, changed fires again', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');
  const sp = await makeConnection(token, 'sharepoint');
  await authorize(token, sp.id);
  const app = await createApp(token, 'j54-watch');
  const base = `/apps/${app.id}`;
  const write = writer(token, base);
  const name = await addField(token, app.id, 'j54_name', 'text');
  const attach = await addField(token, app.id, 'j54_file', 'attachment');
  const kind = await addField(token, app.id, 'j54_kind', 'text');
  await publish(token, app.id);
  const config = {
    schemaVersion: 1,
    trigger: { eventType: 'connector.fileChanged', connectorFileWatch: {
      connectionId: sp.id, driveId: 'sp-drive-1', kinds: ['added', 'changed'], fileMappings: [
        { targetFieldId: name.fieldId, mode: 'source', sourceFieldId: 'filename' },
        { targetFieldId: attach.fieldId, mode: 'source', sourceFieldId: 'file' },
        { targetFieldId: kind.fieldId, mode: 'source', sourceFieldId: 'changekind' },
      ] } },
    conditions: { eventSnapshot: emptyGroup, currentState: emptyGroup },
    actions: [{ actionId: randomUUID(), type: 'NOTIFY', notify: {
      title: 'File {{' + name.fieldId + '}}', recipientUserIds: [admin.userId] } }],
  };
  const rule = await makeRule(write, 'J54 SP watch', config, {
    sourceAppId: app.id, readableFieldIds: [name.fieldId], targetAppIds: [],
    writableFieldIds: [name.fieldId, attach.fieldId, kind.fieldId],
    allowedOperations: ['NOTIFY'],
  });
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
    const baselineEvents = await client.query(
      "SELECT change_kind, count(*)::int AS n FROM connector_file_events WHERE tenant_id = $1 GROUP BY change_kind",
      [admin.tenantId]);
    assert.deepEqual(baselineEvents.rows, [{ change_kind: 'baseline', n: 2 }]);

    await spDrivePut({ id: 'sp-file-c', name: 'gamma.txt', content: 'sp-gamma-body' });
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
    assert.equal(await downloadFile(base, token, gammaFile), 'sp-gamma-body',
      'the materialized file bytes come down through the named SharePoint drive');

    const third = await engine.processConnectorFileWatches(context, { now: new Date(t0 + 1_802_000) });
    assert.equal(third.fired, 0, 'an unchanged delta never refires');
    assert.equal((await runs()).length, 1);

    await spDrivePut({ id: 'sp-file-c', name: 'gamma.txt', content: 'sp-gamma-v2' });
    const fourth = await engine.processConnectorFileWatches(context, { now: new Date(t0 + 2_703_000) });
    assert.equal(fourth.fired, 1);
    assert.equal((await runs()).length, 2);
    const after = await records();
    assert.equal(after.length, 2);
    assert.equal(after[1].data[kind.fieldId], 'changed');
  } finally { await client.end(); }
});

test('J54-4 configuration validation and preflight pairing for SharePoint shapes', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');
  const sp = await makeConnection(token, 'sharepoint');
  await authorize(token, sp.id);
  const drive = await makeConnection(token, 'onedrive');
  await authorize(token, drive.id);
  const app = await createApp(token, 'j54-validate');
  const base = `/apps/${app.id}`;
  const write = writer(token, base);
  const name = await addField(token, app.id, 'j54_vname', 'text');
  const attach = await addField(token, app.id, 'j54_vattach', 'attachment');
  await publish(token, app.id);
  const conditions = { eventSnapshot: emptyGroup, currentState: emptyGroup };

  const bothPaths = await request(`${base}/automation/rules`, { token, method: 'POST', body: {
    name: 'sp both paths', config: ruleConfig([
      { actionId: randomUUID(), type: 'CONNECTOR_SHAREPOINT_DOWNLOAD', connector: {
        connectionId: sp.id, driveId: 'sp-drive-1', itemId: 'sp-file-a', itemPath: 'x.txt',
        targetFieldId: attach.fieldId } }]) } });
  assert.equal(bothPaths.status, 400, 'SP download takes exactly one of itemId/itemPath');

  const noDrive = await request(`${base}/automation/rules`, { token, method: 'POST', body: {
    name: 'sp upload no drive', config: ruleConfig([
      { actionId: randomUUID(), type: 'CONNECTOR_SHAREPOINT_UPLOAD', connector: {
        connectionId: sp.id, sourceFieldId: attach.fieldId } }]) } });
  assert.equal(noDrive.status, 400, 'SP upload requires the drive id');

  const noFields = await request(`${base}/automation/rules`, { token, method: 'POST', body: {
    name: 'sp append no fields', config: ruleConfig([
      { actionId: randomUUID(), type: 'CONNECTOR_SHAREPOINT_APPEND_ITEM', connector: {
        connectionId: sp.id, siteId: 'site-1', listId: 'list-1' } }]) } });
  assert.equal(noFields.status, 400, 'SP append requires at least one list field value');

  const badFolder = await request(`${base}/automation/rules`, { token, method: 'POST', body: {
    name: 'sp folder slash', config: ruleConfig([
      { actionId: randomUUID(), type: 'CONNECTOR_SHAREPOINT_CREATE_FOLDER', connector: {
        connectionId: sp.id, driveId: 'sp-drive-1', folderName: 'a/b' } }]) } });
  assert.equal(badFolder.status, 400, 'a folder name may not smuggle a path separator past the schema');

  // Preflight pairing: a watch WITH a drive id over a OneDrive
  // connection, and a watch WITHOUT one over a SharePoint connection,
  // are both service mismatches.
  const watchPreflight = async (watchName, connectionId, withDrive) => {
    const saved = await write('/automation/rules', { name: watchName, config: {
      schemaVersion: 1, conditions, actions: [],
      trigger: { eventType: 'connector.fileChanged', connectorFileWatch: {
        connectionId, ...(withDrive ? { driveId: 'sp-drive-1' } : {}), kinds: ['added'], fileMappings: [
          { targetFieldId: name.fieldId, mode: 'source', sourceFieldId: 'filename' }] } } } });
    const version = saved.version.version;
    await write(`/automation/rules/${saved.rule.id}/grants`, {
      version, sourceAppId: app.id, readableFieldIds: [], targetAppIds: [],
      writableFieldIds: [name.fieldId], allowedOperations: [],
    });
    return write(`/automation/rules/${saved.rule.id}/preflight`, { version });
  };
  const driveOnOneDrive = await watchPreflight('drive id on onedrive', drive.id, true);
  assert.equal(driveOnOneDrive.publishable, false);
  assert.ok(driveOnOneDrive.findings.some((finding) => finding.code === 'CONNECTOR_WATCH_SERVICE_MISMATCH'),
    JSON.stringify(driveOnOneDrive.findings));
  const noDriveOnSp = await watchPreflight('no drive id on sharepoint', sp.id, false);
  assert.equal(noDriveOnSp.publishable, false);
  assert.ok(noDriveOnSp.findings.some((finding) => finding.code === 'CONNECTOR_WATCH_SERVICE_MISMATCH'),
    JSON.stringify(noDriveOnSp.findings));
});
