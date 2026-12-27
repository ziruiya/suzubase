const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, configureRuntime, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

// J5-5: the Excel connector surface (a separate excel connection
// service riding the OneDrive delegated identity), the three workbook
// actions (append row / update row / set cell) under the frozen
// key-identity semantics, the polling new-row detection trigger
// (connector.excelRowAdded), and the J53-FIX-F1 closure (the OneDrive
// upload drivePath passes the same F3 traversal-segment validation
// as every other drive-addressing surface). Everything is proven
// against the Graph stand-in on 127.0.0.1:18781; real Microsoft 365
// live verification remains deferred (Entra registration and tenant
// source undecided) and nothing here claims a live connection.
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
async function workbookSeed(seed) {
  const response = await fetch(`${STUB}/__workbook/seed`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(seed),
  });
  assert.equal(response.status, 200);
}
async function workbookGet(itemId) {
  const response = await fetch(`${STUB}/__workbook/get`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ itemId }),
  });
  assert.equal(response.status, 200);
  return response.json();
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

/** A tenant with an authorized excel connection and an app carrying
 * code / label text fields. Each scenario gets its own tenant (the
 * stub step cap is per tenant). */
async function excelSetup(appName) {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');
  const connection = await makeConnection(token, 'excel');
  await authorize(token, connection.id);
  const app = await createApp(token, appName);
  const base = `/apps/${app.id}`;
  const write = writer(token, base);
  const code = await addField(token, app.id, `${appName}_code`, 'text');
  const label = await addField(token, app.id, `${appName}_label`, 'text');
  await publish(token, app.id);
  return { admin, token, connection, app, base, write, code, label };
}

test('J55-1 Excel connection surface: scopes, drives, workbook enumeration, fail-closed binding', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');

  const excel = await makeConnection(token, 'excel');
  assert.equal(excel.status, 'pending_auth');
  const start = await expectRequest(201, `/tenant/connector-connections/${excel.id}/authorize-start`, {
    token, method: 'POST', body: {},
  });
  const scope = new URL(start.authorizeUrl).searchParams.get('scope') ?? '';
  assert.ok(scope.includes('Files.ReadWrite'), `excel scope must include Files.ReadWrite: ${scope}`);
  const completed = await authorize(token, excel.id);
  assert.equal(completed.status, 'active');
  assert.equal(completed.service, 'excel');

  // Workbooks are located through the drive: an excel connection may
  // enumerate drives just like a onedrive connection.
  const drives = await expectRequest(200, `/tenant/connector-connections/${excel.id}/drives`, { token });
  assert.deepEqual(drives.drives, [{ id: 'drive-1', displayName: 'OneDrive' }]);

  await workbookSeed({
    itemId: 'wb-1', name: 'ledger.xlsx',
    tables: { Items: { headers: ['code', 'label'], rows: [['A-1', 'first']] } },
    sheets: { Sheet1: { cells: { A1: 'title' } } },
  });
  const tables = await expectRequest(200, `/tenant/connector-connections/${excel.id}/workbook-items/wb-1/tables`, { token });
  assert.deepEqual(tables.tables, [{ id: 'tbl:Items', displayName: 'Items' }]);
  const sheets = await expectRequest(200, `/tenant/connector-connections/${excel.id}/workbook-items/wb-1/worksheets`, { token });
  assert.deepEqual(sheets.worksheets, [{ id: 'ws:Sheet1', displayName: 'Sheet1' }]);

  // The workbook pickers refuse a non-excel connection, and the
  // connection list carries the excel service like any other.
  const drive = await makeConnection(token, 'onedrive');
  await authorize(token, drive.id);
  const refused = await request(`/tenant/connector-connections/${drive.id}/workbook-items/wb-1/tables`, { token });
  assert.equal(refused.status, 400, 'workbook enumeration on a non-excel connection must be refused');
  const list = await expectRequest(200, '/tenant/connector-connections', { token });
  assert.ok(list.connections.some((entry) => entry.id === excel.id && entry.service === 'excel'));
});

test('J55-2 append row action writes the record values into the table in header order', async () => {
  const { token, connection, app, base, write, code, label } = await excelSetup('j55-append');
  await workbookSeed({
    itemId: 'wb-1', name: 'ledger.xlsx',
    tables: { Items: { headers: ['code', 'label', 'note'], rows: [['A-1', 'first', 'keep']] } },
    sheets: {},
  });
  const rule = await makeRule(write, 'J55 append', ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_EXCEL_APPEND_ROW', connector: {
      connectionId: connection.id, itemId: 'wb-1', tableName: 'Items', keyColumn: 'code',
      excelColumns: [
        { column: 'code', mode: 'source', sourceFieldId: code.fieldId },
        { column: 'label', mode: 'source', sourceFieldId: label.fieldId },
      ] } },
  ]), {
    sourceAppId: app.id, readableFieldIds: [code.fieldId, label.fieldId], targetAppIds: [], writableFieldIds: [],
    allowedOperations: ['CONNECTOR_EXCEL_APPEND_ROW'],
  });
  const record = await write('/records', { data: { [code.fieldId]: 'A-2', [label.fieldId]: 'second' } });
  const run = await manualRun(base, token, rule.id, record.id, 'j55-append-1');
  assert.equal(run.run.status, 'SUCCEEDED', JSON.stringify(run));
  assert.match(run.actions[0].resultRef, /^excel-append:wb-1:Items:1$/);
  const state = await workbookGet('wb-1');
  assert.deepEqual(state.tables.Items.rows, [['A-1', 'first', 'keep'], ['A-2', 'second', '']],
    'the appended row carries the record values; unmapped columns stay empty');
});

test('J55-3 key identity negatives: append conflict, update not-found, update duplicate keys', async () => {
  // (a) APPEND over an existing key: CONNECTOR_EXCEL_KEY_CONFLICT.
  {
    const { token, connection, app, base, write, code, label } = await excelSetup('j55-conflict');
    await workbookSeed({
      itemId: 'wb-1', tables: { Items: { headers: ['code', 'label'], rows: [['A-1', 'first']] } }, sheets: {},
    });
    const rule = await makeRule(write, 'J55 append conflict', ruleConfig([
      { actionId: randomUUID(), type: 'CONNECTOR_EXCEL_APPEND_ROW', connector: {
        connectionId: connection.id, itemId: 'wb-1', tableName: 'Items', keyColumn: 'code',
        excelColumns: [{ column: 'code', mode: 'source', sourceFieldId: code.fieldId }] } },
    ]), {
      sourceAppId: app.id, readableFieldIds: [code.fieldId], targetAppIds: [], writableFieldIds: [],
      allowedOperations: ['CONNECTOR_EXCEL_APPEND_ROW'],
    });
    const record = await write('/records', { data: { [code.fieldId]: 'A-1', [label.fieldId]: 'dupe' } });
    const run = await manualRun(base, token, rule.id, record.id, 'j55-conflict-1');
    assert.equal(run.run.status, 'FAILED');
    assert.equal(run.actions[0].errorCode, 'CONNECTOR_EXCEL_KEY_CONFLICT');
    const state = await workbookGet('wb-1');
    assert.equal(state.tables.Items.rows.length, 1, 'a conflicting append must not write');
  }
  // (b) UPDATE with a key no row carries: CONNECTOR_EXCEL_KEY_NOT_FOUND.
  {
    const { token, connection, app, base, write, code, label } = await excelSetup('j55-notfound');
    await workbookSeed({
      itemId: 'wb-1', tables: { Items: { headers: ['code', 'label'], rows: [['A-1', 'first']] } }, sheets: {},
    });
    const rule = await makeRule(write, 'J55 update missing', ruleConfig([
      { actionId: randomUUID(), type: 'CONNECTOR_EXCEL_UPDATE_ROW', connector: {
        connectionId: connection.id, itemId: 'wb-1', tableName: 'Items', keyColumn: 'code',
        excelColumns: [
          { column: 'code', mode: 'source', sourceFieldId: code.fieldId },
          { column: 'label', mode: 'source', sourceFieldId: label.fieldId },
        ] } },
    ]), {
      sourceAppId: app.id, readableFieldIds: [code.fieldId, label.fieldId], targetAppIds: [], writableFieldIds: [],
      allowedOperations: ['CONNECTOR_EXCEL_UPDATE_ROW'],
    });
    const record = await write('/records', { data: { [code.fieldId]: 'A-9', [label.fieldId]: 'nope' } });
    const run = await manualRun(base, token, rule.id, record.id, 'j55-notfound-1');
    assert.equal(run.run.status, 'FAILED');
    assert.equal(run.actions[0].errorCode, 'CONNECTOR_EXCEL_KEY_NOT_FOUND');
  }
  // (c) UPDATE over a table whose key is duplicated: the key does not
  // identify one row, CONNECTOR_EXCEL_KEY_CONFLICT.
  {
    const { token, connection, app, base, write, code, label } = await excelSetup('j55-dupkey');
    await workbookSeed({
      itemId: 'wb-1', tables: { Items: { headers: ['code', 'label'], rows: [['A-1', 'first'], ['A-1', 'twin']] } }, sheets: {},
    });
    const rule = await makeRule(write, 'J55 update duplicate', ruleConfig([
      { actionId: randomUUID(), type: 'CONNECTOR_EXCEL_UPDATE_ROW', connector: {
        connectionId: connection.id, itemId: 'wb-1', tableName: 'Items', keyColumn: 'code',
        excelColumns: [
          { column: 'code', mode: 'source', sourceFieldId: code.fieldId },
          { column: 'label', mode: 'source', sourceFieldId: label.fieldId },
        ] } },
    ]), {
      sourceAppId: app.id, readableFieldIds: [code.fieldId, label.fieldId], targetAppIds: [], writableFieldIds: [],
      allowedOperations: ['CONNECTOR_EXCEL_UPDATE_ROW'],
    });
    const record = await write('/records', { data: { [code.fieldId]: 'A-1', [label.fieldId]: 'changed' } });
    const run = await manualRun(base, token, rule.id, record.id, 'j55-dupkey-1');
    assert.equal(run.run.status, 'FAILED');
    assert.equal(run.actions[0].errorCode, 'CONNECTOR_EXCEL_KEY_CONFLICT');
    const state = await workbookGet('wb-1');
    assert.deepEqual(state.tables.Items.rows, [['A-1', 'first'], ['A-1', 'twin']],
      'an ambiguous update must not write either row');
  }
  // (d) APPEND without a key value: CONNECTOR_EXCEL_KEY_REQUIRED.
  {
    const { token, connection, app, base, write, code } = await excelSetup('j55-nokey');
    await workbookSeed({
      itemId: 'wb-1', tables: { Items: { headers: ['code', 'label'], rows: [] } }, sheets: {},
    });
    const rule = await makeRule(write, 'J55 append no key', ruleConfig([
      { actionId: randomUUID(), type: 'CONNECTOR_EXCEL_APPEND_ROW', connector: {
        connectionId: connection.id, itemId: 'wb-1', tableName: 'Items', keyColumn: 'code',
        excelColumns: [{ column: 'code', mode: 'source', sourceFieldId: code.fieldId }] } },
    ]), {
      sourceAppId: app.id, readableFieldIds: [code.fieldId], targetAppIds: [], writableFieldIds: [],
      allowedOperations: ['CONNECTOR_EXCEL_APPEND_ROW'],
    });
    const record = await write('/records', { data: {} });
    const run = await manualRun(base, token, rule.id, record.id, 'j55-nokey-1');
    assert.equal(run.run.status, 'FAILED');
    assert.equal(run.actions[0].errorCode, 'CONNECTOR_EXCEL_KEY_REQUIRED');
  }
});

test('J55-4 update row preserves unmapped columns; set cell writes one addressed cell', async () => {
  const { token, connection, app, base, write, code, label } = await excelSetup('j55-update');
  await workbookSeed({
    itemId: 'wb-1', name: 'ledger.xlsx',
    tables: { Items: { headers: ['code', 'label', 'note'], rows: [['A-1', 'first', 'keep-me']] } },
    sheets: { Sheet1: { cells: { A1: 'old' } } },
  });
  const updateRule = await makeRule(write, 'J55 update', ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_EXCEL_UPDATE_ROW', connector: {
      connectionId: connection.id, itemPath: 'ledger.xlsx', tableName: 'Items', keyColumn: 'code',
      excelColumns: [
        { column: 'code', mode: 'source', sourceFieldId: code.fieldId },
        { column: 'label', mode: 'source', sourceFieldId: label.fieldId },
      ] } },
  ]), {
    sourceAppId: app.id, readableFieldIds: [code.fieldId, label.fieldId], targetAppIds: [], writableFieldIds: [],
    allowedOperations: ['CONNECTOR_EXCEL_UPDATE_ROW'],
  });
  const record = await write('/records', { data: { [code.fieldId]: 'A-1', [label.fieldId]: 'renamed' } });
  const run = await manualRun(base, token, updateRule.id, record.id, 'j55-update-1');
  assert.equal(run.run.status, 'SUCCEEDED', JSON.stringify(run));
  assert.match(run.actions[0].resultRef, /^excel-update:wb-1:Items:0$/);
  let state = await workbookGet('wb-1');
  assert.deepEqual(state.tables.Items.rows, [['A-1', 'renamed', 'keep-me']],
    'the mapped columns are replaced and the unmapped note column is preserved');

  const cellRule = await makeRule(write, 'J55 set cell', ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_EXCEL_SET_CELL', connector: {
      connectionId: connection.id, itemId: 'wb-1', worksheet: 'Sheet1', cellAddress: 'B2',
      cellValue: 'done {{' + label.fieldId + '}}' } },
  ]), {
    sourceAppId: app.id, readableFieldIds: [label.fieldId], targetAppIds: [], writableFieldIds: [],
    allowedOperations: ['CONNECTOR_EXCEL_SET_CELL'],
  });
  const cellRun = await manualRun(base, token, cellRule.id, record.id, 'j55-cell-1');
  assert.equal(cellRun.run.status, 'SUCCEEDED', JSON.stringify(cellRun));
  assert.equal(cellRun.actions[0].resultRef, 'excel-cell:wb-1:Sheet1!B2');
  state = await workbookGet('wb-1');
  assert.equal(state.sheets.Sheet1.cells.B2, 'done renamed',
    'the cell value renders under the same template masking as every other connector text');
  assert.equal(state.sheets.Sheet1.cells.A1, 'old', 'other cells are untouched');
});

test('J55-5 row detection: baseline first, a new key fires exactly once, duplicates never fire', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');
  const connection = await makeConnection(token, 'excel');
  await authorize(token, connection.id);
  const app = await createApp(token, 'j55-watch');
  const base = `/apps/${app.id}`;
  const write = writer(token, base);
  const code = await addField(token, app.id, 'j55w_code', 'text');
  const label = await addField(token, app.id, 'j55w_label', 'text');
  const seq = await addField(token, app.id, 'j55w_seq', 'text');
  const flag = await addField(token, app.id, 'j55w_flag', 'text');
  await publish(token, app.id);

  await workbookSeed({
    itemId: 'wb-1', name: 'ledger.xlsx',
    tables: { Items: { headers: ['code', 'label'], rows: [['K-1', 'one'], ['K-2', 'two']] } },
    sheets: {},
  });
  const config = {
    schemaVersion: 1,
    trigger: {
      eventType: 'connector.excelRowAdded',
      connectorExcelWatch: {
        connectionId: connection.id, itemId: 'wb-1', tableName: 'Items', keyColumn: 'code',
        rowMappings: [
          { targetFieldId: code.fieldId, mode: 'source', sourceFieldId: 'code' },
          { targetFieldId: label.fieldId, mode: 'source', sourceFieldId: 'label' },
          { targetFieldId: seq.fieldId, mode: 'source', sourceFieldId: 'rownumber' },
        ],
      },
    },
    conditions: { eventSnapshot: emptyGroup, currentState: emptyGroup },
    actions: [
      { actionId: randomUUID(), type: 'NOTIFY', notify: {
        title: 'Row {{' + code.fieldId + '}}', recipientUserIds: [admin.userId] } },
    ],
  };
  const rule = await makeRule(write, 'J55 watch', config, {
    sourceAppId: app.id, readableFieldIds: [code.fieldId], targetAppIds: [],
    writableFieldIds: [code.fieldId, label.fieldId, seq.fieldId],
    allowedOperations: ['NOTIFY'],
  });

  const engine = buildEngine();
  const context = maintenanceContext(admin.tenantId);
  const t0 = Date.now();
  const client = await dbClient();
  const materialized = async () => (await client.query(
    'SELECT data FROM records WHERE tenant_id = $1 AND app_id = $2 ORDER BY created_at',
    [admin.tenantId, app.id])).rows;
  try {
    const baseline = await engine.processConnectorExcelWatches(context, { now: new Date(t0) });
    assert.deepEqual(baseline, { watches: 1, fired: 0 }, 'the first poll only establishes the baseline');
    assert.equal((await materialized()).length, 0);

    await workbookSeed({
      itemId: 'wb-1', name: 'ledger.xlsx',
      tables: { Items: { headers: ['code', 'label'], rows: [['K-1', 'one'], ['K-2', 'two'], ['K-3', 'three']] } },
      sheets: {},
    });
    const second = await engine.processConnectorExcelWatches(context, { now: new Date(t0 + 901_000) });
    assert.deepEqual(second, { watches: 1, fired: 1 }, 'exactly the one new key fires');
    const rows = await materialized();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].data[code.fieldId], 'K-3');
    assert.equal(rows[0].data[label.fieldId], 'three');
    assert.equal(rows[0].data[seq.fieldId], '3', 'rownumber is the 1-based data-body position');
    const notices = await client.query(
      'SELECT title FROM notifications WHERE tenant_id = $1', [admin.tenantId]);
    assert.equal(notices.rowCount, 1, 'the rule actions ran on the materialized record');
    assert.equal(notices.rows[0].title, 'Row K-3');

    const third = await engine.processConnectorExcelWatches(context, { now: new Date(t0 + 1_802_000) });
    assert.deepEqual(third, { watches: 1, fired: 0 }, 'a re-poll of the same table fires nothing twice');
    assert.equal((await materialized()).length, 1);

    // A second row carrying an already-known key is not a new row.
    await workbookSeed({
      itemId: 'wb-1', name: 'ledger.xlsx',
      tables: { Items: { headers: ['code', 'label'], rows: [['K-1', 'one'], ['K-2', 'two'], ['K-3', 'three'], ['K-3', 'twin']] } },
      sheets: {},
    });
    const fourth = await engine.processConnectorExcelWatches(context, { now: new Date(t0 + 2_703_000) });
    assert.deepEqual(fourth, { watches: 1, fired: 0 });
    assert.equal((await materialized()).length, 1);

    // Another tenant's pass sees none of this watch.
    const other = await provision({ isAdmin: true });
    const otherPass = await engine.processConnectorExcelWatches(maintenanceContext(other.tenantId), { now: new Date(t0 + 3_604_000) });
    assert.deepEqual(otherPass, { watches: 0, fired: 0 });
    void rule;
  } finally {
    await client.end();
  }
});

test('J55-6 the documented pattern end to end: schedule trigger, record list, bulk Excel update', async () => {
  // The official head use case (scope verdict section 4): on a
  // schedule, take the record list and write it into Excel in bulk.
  // The rule carries the real schedule.fixed trigger shape; the
  // timer firing is stood in for by manual runs (allowManual), one
  // per record of the list, exactly as the timer run would execute
  // the same version against each record.
  const { token, connection, app, base, write, code, label } = await excelSetup('j55-chain');
  await workbookSeed({
    itemId: 'wb-1', name: 'ledger.xlsx',
    tables: { Items: { headers: ['code', 'label'], rows: [] } },
    sheets: {},
  });
  const config = {
    schemaVersion: 1,
    trigger: {
      eventType: 'schedule.fixed', allowManual: true,
      schedule: { cadence: 'daily', localTime: '09:00', timezone: 'Asia/Tokyo' },
    },
    conditions: { eventSnapshot: emptyGroup, currentState: emptyGroup },
    actions: [
      { actionId: randomUUID(), type: 'CONNECTOR_EXCEL_APPEND_ROW', connector: {
        connectionId: connection.id, itemId: 'wb-1', tableName: 'Items', keyColumn: 'code',
        excelColumns: [
          { column: 'code', mode: 'source', sourceFieldId: code.fieldId },
          { column: 'label', mode: 'source', sourceFieldId: label.fieldId },
        ] } },
    ],
  };
  const rule = await makeRule(write, 'J55 scheduled bulk append', config, {
    sourceAppId: app.id, readableFieldIds: [code.fieldId, label.fieldId], targetAppIds: [], writableFieldIds: [],
    allowedOperations: ['CONNECTOR_EXCEL_APPEND_ROW'],
  });
  const records = [];
  for (const [value, text] of [['C-1', 'alpha'], ['C-2', 'beta'], ['C-3', 'gamma']]) {
    records.push(await write('/records', { data: { [code.fieldId]: value, [label.fieldId]: text } }));
  }
  for (const [index, record] of records.entries()) {
    const run = await manualRun(base, token, rule.id, record.id, `j55-chain-${index}`);
    assert.equal(run.run.status, 'SUCCEEDED', JSON.stringify(run));
  }
  const state = await workbookGet('wb-1');
  assert.deepEqual(state.tables.Items.rows, [['C-1', 'alpha'], ['C-2', 'beta'], ['C-3', 'gamma']],
    'the whole record list landed in the table, one row per record');
});

test('J55-7 J53-FIX-F1: the OneDrive upload drivePath passes the shared traversal validation', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');
  const drive = await makeConnection(token, 'onedrive');
  await authorize(token, drive.id);
  const app = await createApp(token, 'j55-f1');
  const base = `/apps/${app.id}`;
  const write = writer(token, base);
  const attach = await addField(token, app.id, 'j55f1_attach', 'attachment');
  await publish(token, app.id);
  const pdfBody = Buffer.from('%PDF-1.4\nupload-body-55\n%%EOF\n');
  const uploaded = await uploadFile(base, token, 'report.pdf', pdfBody, 'application/pdf');
  const record = await write('/records', { data: { [attach.fieldId]: JSON.stringify([uploaded.id]) } });

  for (const [index, folderPath] of ['../escape', 'Inbox/../../escape', '%2e%2e/escape'].entries()) {
    const rule = await makeRule(write, `J55 F1 traversal ${index}`, ruleConfig([
      { actionId: randomUUID(), type: 'CONNECTOR_ONEDRIVE_UPLOAD', connector: {
        connectionId: drive.id, sourceFieldId: attach.fieldId, folderPath } },
    ]), {
      sourceAppId: app.id, readableFieldIds: [attach.fieldId], targetAppIds: [], writableFieldIds: [],
      allowedOperations: ['CONNECTOR_ONEDRIVE_UPLOAD'],
    });
    const run = await manualRun(base, token, rule.id, record.id, `j55-f1-${index}`);
    assert.equal(run.run.status, 'FAILED', `folderPath ${folderPath} must fail`);
    assert.equal(run.actions[0].errorCode, 'CONNECTOR_CONFIGURATION_ERROR');
  }
  const puts = (await stubRequests()).filter((entry) => entry.method === 'PUT');
  assert.equal(puts.length, 0, 'no upload request may leave for a traversal path');
});

test('J55-8 Excel configuration is validated at save and preflight time', async () => {
  const { token, connection, app, base, write, code } = await excelSetup('j55-config');
  const drive = await makeConnection(token, 'onedrive');
  await authorize(token, drive.id);
  const bad = (config) => request(`${base}/automation/rules`, { token, method: 'POST', body: { name: 'bad', config } });

  // A row-added trigger without its watch configuration.
  let result = await bad({
    schemaVersion: 1, trigger: { eventType: 'connector.excelRowAdded' },
    conditions: { eventSnapshot: emptyGroup, currentState: emptyGroup }, actions: [],
  });
  assert.equal(result.status, 400);
  // A watch configuration on a record trigger.
  result = await bad({
    schemaVersion: 1,
    trigger: { eventType: 'record.created', connectorExcelWatch: {
      connectionId: connection.id, itemId: 'wb-1', tableName: 'Items', keyColumn: 'code',
      rowMappings: [{ targetFieldId: code.fieldId, mode: 'source', sourceFieldId: 'code' }] } },
    conditions: { eventSnapshot: emptyGroup, currentState: emptyGroup }, actions: [],
  });
  assert.equal(result.status, 400);
  // Both itemId and itemPath on the watch.
  result = await bad({
    schemaVersion: 1,
    trigger: { eventType: 'connector.excelRowAdded', connectorExcelWatch: {
      connectionId: connection.id, itemId: 'wb-1', itemPath: 'ledger.xlsx', tableName: 'Items', keyColumn: 'code',
      rowMappings: [{ targetFieldId: code.fieldId, mode: 'source', sourceFieldId: 'code' }] } },
    conditions: { eventSnapshot: emptyGroup, currentState: emptyGroup }, actions: [],
  });
  assert.equal(result.status, 400);
  // An append action whose column values omit the key column.
  result = await bad(ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_EXCEL_APPEND_ROW', connector: {
      connectionId: connection.id, itemId: 'wb-1', tableName: 'Items', keyColumn: 'code',
      excelColumns: [{ column: 'label', mode: 'constant', value: 'x' }] } },
  ]));
  assert.equal(result.status, 400);
  // A set-cell action with a non-A1 address.
  result = await bad(ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_EXCEL_SET_CELL', connector: {
      connectionId: connection.id, itemId: 'wb-1', worksheet: 'Sheet1', cellAddress: '1A', cellValue: 'x' } },
  ]));
  assert.equal(result.status, 400);

  // Preflight: a watch bound to a OneDrive connection is a service
  // mismatch under the watch's own finding code.
  const saved = await write('/automation/rules', {
    name: 'J55 watch wrong service',
    config: {
      schemaVersion: 1,
      trigger: { eventType: 'connector.excelRowAdded', connectorExcelWatch: {
        connectionId: drive.id, itemId: 'wb-1', tableName: 'Items', keyColumn: 'code',
        rowMappings: [{ targetFieldId: code.fieldId, mode: 'source', sourceFieldId: 'code' }] } },
      conditions: { eventSnapshot: emptyGroup, currentState: emptyGroup }, actions: [],
    },
  });
  await write(`/automation/rules/${saved.rule.id}/grants`, {
    version: saved.version.version, sourceAppId: app.id, readableFieldIds: [], targetAppIds: [],
    writableFieldIds: [code.fieldId], allowedOperations: [],
  });
  const preflight = await write(`/automation/rules/${saved.rule.id}/preflight`, { version: saved.version.version });
  assert.equal(preflight.publishable, false);
  assert.ok(preflight.findings.some((finding) => finding.code === 'CONNECTOR_EXCEL_WATCH_SERVICE_MISMATCH'),
    JSON.stringify(preflight.findings));
});
