const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const { sealPackage, countPayload, verifyPackage } = require('../../../apps/api/dist/export-package.js');
const { unzipSync, strFromU8 } = require('../../../apps/api/node_modules/fflate');
const { configureRuntime, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

configureRuntime();
const origin = process.env.TEST_API_URL ?? 'http://api:3000';

// Batch 1 segment A (W1/W2): application packages carry chartConfiguration
// and actions (format 1.1). Closing criteria:
//  (1) nine chart types + a cross-application action round-trip through
//      export -> import into a different tenant, item-by-item equal
//      (type / grouping / measures / conditions / schedule; target app /
//      prefill mappings), with the remapped ids;
//  (2) a format 1.0 package names both components ABSENT in the run
//      report and leaves zero charts / zero actions (read back);
// plus the brief's exceptions: missing component in a 1.1 package fails
// validation, an unresolvable action target fails preflight by name, a
// chart over a deleted field / subtable column is refused with 409 and
// the job does not move, and a second run of the same job is idempotent.

async function raw(token, path, { method = 'GET', body, contentType } = {}) {
  const response = await fetch(new URL(path, origin), {
    method,
    headers: {
      ...(token && { Authorization: 'Bearer ' + token }),
      ...(contentType && { 'Content-Type': contentType }),
      ...(body && !contentType && { 'Content-Type': 'application/json' }),
    },
    body: body ? (contentType ? body : JSON.stringify(body)) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* binary */ }
  return { status: response.status, body: parsed, raw: text };
}

async function db(sqlText, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(sqlText, params)).rows; } finally { await client.end(); }
}

async function exportPackage(token, appId) {
  const base = '/apps/' + appId;
  const job = await expectRequest(201, base + '/exports', { token, method: 'POST' });
  const run = await expectRequest(201, base + '/exports/' + job.id + '/run', { token, method: 'POST' });
  assert.equal(run.status, 'sealed', JSON.stringify(run));
  const response = await fetch(new URL(base + '/exports/' + job.id + '/package', origin), {
    headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(30000),
  });
  assert.equal(response.status, 200);
  return Buffer.from(await response.arrayBuffer());
}

async function upload(token, archive) {
  const uploaded = await raw(token, '/imports/upload', {
    method: 'POST', body: archive, contentType: 'application/octet-stream',
  });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  return uploaded.body;
}

/** upload -> mappings -> validate -> migration-token -> run (-> activate). */
async function importPackage(token, archive, { users = {}, activate = true } = {}) {
  const job = await upload(token, archive);
  if (Object.keys(users).length) {
    await expectRequest(200, `/imports/${job.id}/mappings`, { token, method: 'PUT', body: { users } });
  }
  const validated = await expectRequest(201, `/imports/${job.id}/validate`, { token, method: 'POST' });
  assert.equal(validated.status, 'staging', JSON.stringify(validated.errorReport ?? validated));
  const issued = await expectRequest(201, `/imports/${job.id}/migration-token`, { token, method: 'POST' });
  const ran = await expectRequest(201, `/imports/${job.id}/run`, { token: issued.token, method: 'POST' });
  assert.equal(ran.status, 'ready', JSON.stringify(ran.error ?? ran));
  let activated = null;
  if (activate) activated = await expectRequest(201, `/imports/${job.id}/activate`, { token, method: 'POST' });
  const detail = await expectRequest(200, `/imports/${job.id}`, { token });
  return { job, validated, ran, activated, detail, migrationToken: issued.token };
}

async function publishedRow(tenantId, appId) {
  const [row] = await db(`SELECT v.chart_configuration AS charts, v.actions, v.version
    FROM app_versions v JOIN apps a ON a.tenant_id = v.tenant_id AND a.id = v.app_id
     AND a.published_schema_version = v.version
    WHERE v.tenant_id = $1 AND v.app_id = $2`, [tenantId, appId]);
  return row;
}

/** Rebuild a sealed package from an existing archive with edited data/manifest. */
function reseal(archive, { editSchema, editManifest } = {}) {
  const entries = unzipSync(new Uint8Array(archive));
  const manifest = JSON.parse(strFromU8(entries['manifest.json']));
  const files = {};
  const attachmentBodies = {};
  for (const [path, body] of Object.entries(entries)) {
    if (path.startsWith('data/')) files[path] = strFromU8(body);
    else if (path.startsWith('attachments/')) attachmentBodies[path] = Buffer.from(body);
  }
  if (editSchema) {
    const schema = JSON.parse(files['data/schema.json']);
    editSchema(schema);
    files['data/schema.json'] = JSON.stringify(schema);
  }
  const { state, counts, files: _files, ...rest } = manifest;
  const manifestBase = { ...rest, exportId: randomUUID(), counts: { expected: {} } };
  if (editManifest) editManifest(manifestBase);
  manifestBase.counts.expected = countPayload({ manifestBase, files, attachmentBodies });
  return sealPackage({ manifestBase, files, attachmentBodies }).archive;
}

/** Source tenant: app B (action target) and app A with nine chart types,
 * a subtable-column chart, conditions, a schedule, a cross-app action to
 * B and a self-targeted action. */
async function buildSource() {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const appB = await createApp(token, 'b1a-target');
  const bReq = (status, method, path, body) => expectRequest(status, '/apps/' + appB.id + path, { method, token, body });
  const bName = await bReq(201, 'POST', '/fields', { code: 'name', name: 'Name', type: 'text' });
  const bKind = await bReq(201, 'POST', '/fields', { code: 'kind', name: 'Kind', type: 'text' });
  await publish(token, appB.id);

  const appA = await createApp(token, 'b1a-source');
  const aReq = (status, method, path, body) => expectRequest(status, '/apps/' + appA.id + path, { method, token, body });
  const title = await aReq(201, 'POST', '/fields', { code: 'title', name: 'Title', type: 'text' });
  const status = await aReq(201, 'POST', '/fields', { code: 'status', name: 'Status', type: 'text' });
  const amount = await aReq(201, 'POST', '/fields', { code: 'amount', name: 'Amount', type: 'number' });
  const ordered = await aReq(201, 'POST', '/fields', { code: 'ordered', name: 'Ordered', type: 'date' });
  const qtyId = randomUUID();
  const lines = await aReq(201, 'POST', '/fields', {
    code: 'lines', name: 'Lines', type: 'table',
    table: { fields: [
      { fieldId: qtyId, code: 'qty', name: 'Qty', type: 'number', required: false, uniqueValue: false, options: [] },
    ], minRows: 0, maxRows: 10, addRows: true, deleteRows: true, reorderRows: true },
  });
  await publish(token, appA.id);

  const chartInputs = [
    { name: 'Bar', type: 'bar', style: 'stacked', groupBy: [{ fieldId: status.fieldId }], measures: [{ kind: 'sum', fieldId: amount.fieldId }] },
    { name: 'Column', type: 'column', groupBy: [{ fieldId: ordered.fieldId, bucket: 'month' }], measures: [{ kind: 'count' }],
      conditions: [{ fieldId: status.fieldId, operator: 'eq', value: 'open' }] },
    { name: 'Line', type: 'line', groupBy: [{ fieldId: ordered.fieldId, bucket: 'quarter' }], measures: [{ kind: 'avg', fieldId: amount.fieldId }],
      sort: { by: 'groupKey', direction: 'asc' } },
    { name: 'Spline', type: 'spline', groupBy: [{ fieldId: ordered.fieldId, bucket: 'year' }], measures: [{ kind: 'max', fieldId: amount.fieldId }] },
    { name: 'Area', type: 'area', style: 'percent-stacked', groupBy: [{ fieldId: status.fieldId }], measures: [{ kind: 'min', fieldId: amount.fieldId }] },
    { name: 'Surface', type: 'surface', groupBy: [{ fieldId: status.fieldId }], measures: [{ kind: 'count' }, { kind: 'sum', fieldId: amount.fieldId }] },
    { name: 'Pie', type: 'pie', groupBy: [{ fieldId: status.fieldId }], measures: [{ kind: 'count' }],
      schedule: { cadence: 'daily', time: '08:30', enabled: true } },
    { name: 'Table', type: 'table', groupBy: [{ fieldId: status.fieldId }], measures: [{ kind: 'sum', fieldId: qtyId }] },
    { name: 'Crosstab', type: 'crosstab', groupBy: [{ fieldId: status.fieldId }, { fieldId: ordered.fieldId, bucket: 'month' }],
      measures: [{ kind: 'sum', fieldId: amount.fieldId }],
      schedule: { cadence: 'weekly', time: '07:00', enabled: false } },
  ];
  for (const input of chartInputs) await aReq(201, 'POST', '/draft/charts', input);
  await aReq(200, 'PUT', '/draft/actions', {
    actions: [
      { name: 'Follow-up in B', targetAppId: appB.id, mappings: [
        { targetFieldId: bName.fieldId, source: { kind: 'field', fieldId: title.fieldId } },
        { targetFieldId: bKind.fieldId, source: { kind: 'constant', value: 'follow-up' } },
      ] },
      { name: 'Copy within A', targetAppId: appA.id, mappings: [
        { targetFieldId: title.fieldId, source: { kind: 'field', fieldId: status.fieldId } },
      ] },
    ],
  });
  await publish(token, appA.id);
  await aReq(201, 'POST', '/records', { data: { [title.fieldId]: 'R1', [status.fieldId]: 'open', [amount.fieldId]: '10' } });
  return { owner, token, appA, appB, fields: { title, status, amount, ordered, lines, qtyId } };
}

/** source field id -> target field id, by field code (top-level + subtable columns). */
async function fieldMapping(sourceToken, sourceAppId, targetToken, targetAppId) {
  const source = await expectRequest(200, '/apps/' + sourceAppId, { token: sourceToken });
  const target = await expectRequest(200, '/apps/' + targetAppId, { token: targetToken });
  const map = new Map();
  for (const field of source.fields) {
    const mate = target.fields.find(({ code }) => code === field.code);
    assert.ok(mate, 'target lacks field ' + field.code);
    map.set(field.fieldId, mate.fieldId);
    for (const column of field.table?.fields ?? []) {
      const columnMate = mate.table.fields.find(({ code }) => code === column.code);
      map.set(column.fieldId, columnMate.fieldId);
    }
  }
  return map;
}

test('B1-A closing (1): 9 chart types + cross-app action round-trip to another tenant, item-by-item equal', async () => {
  const src = await buildSource();
  const archiveB = await exportPackage(src.token, src.appB.id);
  const archiveA = await exportPackage(src.token, src.appA.id);
  const verified = verifyPackage(archiveA);
  assert.deepEqual(verified.problems, []);
  assert.equal(verified.manifest.formatVersion, '1.1');
  for (const component of ['chartConfiguration', 'actions']) assert.ok(verified.manifest.components.includes(component));
  assert.equal(verified.manifest.counts.actual.charts > 0, true);
  assert.equal(verified.manifest.counts.actual.recordActions > 0, true);

  const target = await provision({ isAdmin: true });
  const targetToken = await login(target);
  const users = { [src.owner.userId]: target.userId };
  const importedB = await importPackage(targetToken, archiveB, { users });
  const targetB = importedB.detail.targetAppId;

  // Validation summary: chart count by type, action count by target app.
  const jobA = await upload(targetToken, archiveA);
  await expectRequest(200, `/imports/${jobA.id}/mappings`, { token: targetToken, method: 'PUT', body: { users } });
  const validated = await expectRequest(201, `/imports/${jobA.id}/validate`, { token: targetToken, method: 'POST' });
  assert.equal(validated.status, 'staging', JSON.stringify(validated.errorReport));
  const summary = validated.pending.preflight.components;
  assert.equal(summary.formatVersion, '1.1');
  assert.deepEqual(summary.absentComponents, []);
  assert.equal(summary.charts.state, 'carried');
  assert.equal(summary.charts.total, 9);
  assert.deepEqual(summary.charts.byType, {
    area: 1, bar: 1, column: 1, crosstab: 1, line: 1, pie: 1, spline: 1, surface: 1, table: 1,
  });
  assert.equal(summary.actions.total, 2);
  const lineB = summary.actions.byTargetApp.find((line) => line.sourceAppId === src.appB.id);
  assert.deepEqual(lineB, { sourceAppId: src.appB.id, resolution: 'imported', targetAppId: targetB, count: 1 });
  const lineSelf = summary.actions.byTargetApp.find((line) => line.sourceAppId === src.appA.id);
  assert.deepEqual(lineSelf, { sourceAppId: src.appA.id, resolution: 'self', targetAppId: null, count: 1 });

  const issued = await expectRequest(201, `/imports/${jobA.id}/migration-token`, { token: targetToken, method: 'POST' });
  const ran = await expectRequest(201, `/imports/${jobA.id}/run`, { token: issued.token, method: 'POST' });
  assert.equal(ran.status, 'ready', JSON.stringify(ran.error));
  const targetA = ran.targetAppId;

  // Run-stage migration report: per-component tri-state, confirmation lines.
  const report = ran.report.migrationReport;
  assert.equal(report.formatVersion, '1.1');
  assert.equal(report.components.chartConfiguration.state, 'remapped');
  assert.equal(report.components.actions.state, 'remapped');
  for (const component of Object.keys(report.components)) {
    assert.ok(['carried', 'absent', 'remapped'].includes(report.components[component].state), component);
    assert.notEqual(report.components[component].state, 'absent', component);
  }
  assert.deepEqual(report.absentComponents, []);
  assert.deepEqual(report.confirmation.matches, { charts: true, actions: true });
  assert.deepEqual(report.confirmation.preflight, summary);
  assert.equal(report.confirmation.imported.charts.total, 9);
  assert.equal(ran.report.counts.matches.charts, true);
  assert.equal(ran.report.counts.matches.recordActions, true);

  // Idempotency (existing rule kept): a second run of the same job writes
  // nothing twice; a re-upload of the same package is flagged duplicate.
  const versionsBefore = await db('SELECT count(*)::int AS n FROM app_versions WHERE app_id = $1', [targetA]);
  const again = await expectRequest(201, `/imports/${jobA.id}/run`, { token: issued.token, method: 'POST' });
  assert.equal(again.status, 'ready');
  const versionsAfter = await db('SELECT count(*)::int AS n FROM app_versions WHERE app_id = $1', [targetA]);
  assert.equal(versionsAfter[0].n, versionsBefore[0].n);
  const duplicate = await upload(targetToken, archiveA);
  assert.equal(duplicate.duplicateOf, jobA.id);

  await expectRequest(201, `/imports/${jobA.id}/activate`, { token: targetToken, method: 'POST' });

  // Item-by-item reconciliation against the stored published rows.
  const fieldMap = await fieldMapping(src.token, src.appA.id, targetToken, targetA);
  const bFieldMap = await fieldMapping(src.token, src.appB.id, targetToken, targetB);
  const sourceRow = await publishedRow(src.owner.tenantId, src.appA.id);
  const targetRow = await publishedRow(target.tenantId, targetA);
  assert.equal(targetRow.charts.charts.length, 9);
  assert.equal(new Set(targetRow.charts.charts.map(({ type }) => type)).size, 9);
  const mapField = (id) => { assert.ok(fieldMap.has(id), 'unmapped ' + id); return fieldMap.get(id); };
  for (const chart of sourceRow.charts.charts) {
    const imported = targetRow.charts.charts.find(({ id }) => id === chart.id);
    assert.ok(imported, 'chart missing after import: ' + chart.name);
    const expected = {
      ...chart,
      groupBy: chart.groupBy.map((key) => ({ ...key, fieldId: mapField(key.fieldId) })),
      measures: chart.measures.map((measure) => measure.kind === 'count' ? measure
        : { ...measure, fieldId: mapField(measure.fieldId) }),
      ...(chart.conditions && { conditions: chart.conditions.map((condition) => ({
        ...condition, fieldId: mapField(condition.fieldId) })) }),
      createdBy: target.userId,
    };
    assert.deepEqual(imported, expected, chart.name);
  }
  const scheduled = targetRow.charts.charts.find(({ name }) => name === 'Pie');
  assert.deepEqual(scheduled.schedule, { cadence: 'daily', time: '08:30', enabled: true });

  assert.equal(targetRow.actions.length, 2);
  for (const action of sourceRow.actions) {
    const imported = targetRow.actions.find(({ id }) => id === action.id);
    assert.ok(imported, 'action missing after import: ' + action.name);
    const crossApp = action.targetAppId === src.appB.id;
    assert.equal(imported.targetAppId, crossApp ? targetB : targetA);
    assert.equal(imported.name, action.name);
    assert.deepEqual(imported.mappings, action.mappings.map((mapping) => ({
      targetFieldId: (crossApp ? bFieldMap : fieldMap).get(mapping.targetFieldId),
      source: mapping.source.kind === 'field'
        ? { kind: 'field', fieldId: fieldMap.get(mapping.source.fieldId) } : mapping.source,
    })));
  }

  // Unified write channel: the published row was born with an import
  // birth event in this tenant declaring no absent component.
  const births = await db(`SELECT details FROM space_audit_events
    WHERE tenant_id = $1 AND app_id = $2 AND action = 'app-version.imported'`, [target.tenantId, targetA]);
  assert.ok(births.length >= 1);
  for (const { details } of births) assert.equal(details.absentComponents, undefined);
});

test('B1-A closing (2): a format 1.0 package names both components ABSENT, zero charts/actions read back', async () => {
  const src = await buildSource();
  const current = await exportPackage(src.token, src.appA.id);
  const legacy = reseal(current, {
    editSchema: (schema) => {
      for (const version of schema.versions) { delete version.chartConfiguration; delete version.actions; }
    },
    editManifest: (manifest) => { manifest.formatVersion = '1.0'; delete manifest.components; },
  });
  assert.deepEqual(verifyPackage(legacy).problems, []);

  const target = await provision({ isAdmin: true });
  const targetToken = await login(target);
  const imported = await importPackage(targetToken, legacy, { users: { [src.owner.userId]: target.userId } });
  const summary = imported.validated.pending.preflight.components;
  assert.equal(summary.formatVersion, '1.0');
  assert.deepEqual(summary.absentComponents, ['chartConfiguration', 'actions']);
  assert.equal(summary.charts.state, 'absent');
  assert.equal(summary.actions.state, 'absent');

  const report = imported.ran.report.migrationReport;
  assert.equal(report.components.chartConfiguration.state, 'absent');
  assert.equal(report.components.actions.state, 'absent');
  assert.deepEqual(report.absentComponents, ['chartConfiguration', 'actions']);
  for (const fact of report.absentFactCheck) {
    assert.equal(fact.targetItems, 0, fact.component);
    assert.equal(fact.confirmedZero, true, fact.component);
  }
  const named = imported.ran.report.difference.notInherited.map(({ item }) => item);
  assert.ok(named.includes('chartConfiguration'), JSON.stringify(named));
  assert.ok(named.includes('actions'), JSON.stringify(named));

  const targetAppId = imported.detail.targetAppId;
  const rows = await db('SELECT chart_configuration AS charts, actions FROM app_versions WHERE app_id = $1', [targetAppId]);
  assert.ok(rows.length >= 1);
  for (const row of rows) {
    assert.equal(row.charts.charts.length, 0);
    assert.equal(row.actions.length, 0);
  }
  const births = await db(`SELECT details FROM space_audit_events
    WHERE tenant_id = $1 AND app_id = $2 AND action = 'app-version.imported'`, [target.tenantId, targetAppId]);
  assert.equal(births.length, rows.length);
  for (const { details } of births) {
    assert.ok(details.absentComponents.includes('chartConfiguration'));
    assert.ok(details.absentComponents.includes('actions'));
  }
});

test('B1-A: a format 1.1 package missing either component fails validation by name', async () => {
  const src = await buildSource();
  const current = await exportPackage(src.token, src.appA.id);
  const target = await provision({ isAdmin: true });
  const targetToken = await login(target);

  const noActions = reseal(current, { editSchema: (schema) => { delete schema.versions[0].actions; } });
  const jobActions = await upload(targetToken, noActions);
  const failedActions = await expectRequest(201, `/imports/${jobActions.id}/validate`, { token: targetToken, method: 'POST' });
  assert.equal(failedActions.status, 'failed');
  assert.ok(failedActions.errorReport.errors.some((error) => error.object === 'component' && error.missingTarget === 'actions'),
    JSON.stringify(failedActions.errorReport));
  assert.equal(failedActions.targetAppId, null);

  const noChartsListed = reseal(current, {
    editManifest: (manifest) => { manifest.components = manifest.components.filter((name) => name !== 'chartConfiguration'); },
  });
  const jobCharts = await upload(targetToken, noChartsListed);
  const failedCharts = await expectRequest(201, `/imports/${jobCharts.id}/validate`, { token: targetToken, method: 'POST' });
  assert.equal(failedCharts.status, 'failed');
  assert.ok(failedCharts.errorReport.errors.some((error) => error.object === 'component' && error.missingTarget === 'chartConfiguration'),
    JSON.stringify(failedCharts.errorReport));
});

test('B1-A: an action whose target app is neither in the package nor in the instance fails preflight by name', async () => {
  const src = await buildSource();
  const archiveA = await exportPackage(src.token, src.appA.id);
  const target = await provision({ isAdmin: true });
  const targetToken = await login(target);
  const job = await upload(targetToken, archiveA);
  const failed = await expectRequest(201, `/imports/${job.id}/validate`, { token: targetToken, method: 'POST' });
  assert.equal(failed.status, 'failed');
  const named = failed.errorReport.errors.filter((error) => error.object === 'record-action');
  assert.equal(named.length, 1, JSON.stringify(failed.errorReport));
  assert.equal(named[0].missingTarget, src.appB.id);
  assert.match(named[0].referrer, /Follow-up in B/);
  // No dangling action, no staged application.
  assert.equal(failed.targetAppId, null);
  const apps = await db('SELECT count(*)::int AS n FROM apps WHERE tenant_id = $1', [target.tenantId]);
  assert.equal(apps[0].n, 0);
});

test('B1-A: charts over a deleted field / subtable column are refused with 409 (M-04), job does not move', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'b1a-m04');
  const req = (status, method, path, body) => expectRequest(status, '/apps/' + app.id + path, { method, token, body });
  const status = await req(201, 'POST', '/fields', { code: 'status', name: 'Status', type: 'text' });
  const amount = await req(201, 'POST', '/fields', { code: 'amount', name: 'Amount', type: 'number' });
  const qtyId = randomUUID();
  await req(201, 'POST', '/fields', {
    code: 'lines', name: 'Lines', type: 'table',
    table: { fields: [
      { fieldId: qtyId, code: 'qty', name: 'Qty', type: 'number', required: false, uniqueValue: false, options: [] },
    ], minRows: 0, maxRows: 10, addRows: true, deleteRows: true, reorderRows: true },
  });
  await publish(token, app.id);
  await req(201, 'POST', '/draft/charts', { name: 'Field', type: 'bar', groupBy: [{ fieldId: status.fieldId }],
    measures: [{ kind: 'sum', fieldId: amount.fieldId }] });
  await req(201, 'POST', '/draft/charts', { name: 'Column', type: 'table', groupBy: [{ fieldId: status.fieldId }],
    measures: [{ kind: 'sum', fieldId: qtyId }] });
  await publish(token, app.id);
  const archive = await exportPackage(token, app.id);

  // The published version's field set loses the measured field and the
  // measured subtable column while its charts still reference them.
  const broken = reseal(archive, {
    editSchema: (schema) => {
      const published = schema.versions[schema.versions.length - 1];
      published.fields = published.fields
        .filter(({ fieldId }) => fieldId !== amount.fieldId)
        .map((field) => field.table
          ? { ...field, table: { ...field.table, fields: field.table.fields.filter(({ fieldId }) => fieldId !== qtyId) } }
          : field);
    },
  });
  const target = await provision({ isAdmin: true });
  const targetToken = await login(target);
  const job = await upload(targetToken, broken);
  const refused = await raw(targetToken, `/imports/${job.id}/validate`, { method: 'POST' });
  assert.equal(refused.status, 409, refused.raw);
  const missing = refused.body.problems.map(({ fieldId }) => fieldId);
  assert.ok(missing.includes(amount.fieldId), refused.raw);
  assert.ok(missing.includes(qtyId), refused.raw);
  const after = await expectRequest(200, `/imports/${job.id}`, { token: targetToken });
  assert.equal(after.status, 'uploaded');
  assert.equal(after.stage, job.stage);
  assert.equal(after.targetAppId, null);
});

// Ledger F-1 (P3): a chart whose creator has NO user mapping in the target
// instance is still imported, its createdBy is stripped, and its enabled
// schedule is carried disabled and named in
// migrationReport.chartSchedulesDisabled. (Closing (1) above only covers
// the mapped-creator path.)
test('F-1: unmapped chart creator -> chart imported, schedule disabled and named in chartSchedulesDisabled, createdBy cleared', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'f1-unmapped-chart');
  const req = (status, method, path, body) => expectRequest(status, '/apps/' + app.id + path, { method, token, body });
  const status = await req(201, 'POST', '/fields', { code: 'status', name: 'Status', type: 'text' });
  await publish(token, app.id);
  await req(201, 'POST', '/draft/charts', { name: 'Scheduled', type: 'pie',
    groupBy: [{ fieldId: status.fieldId }], measures: [{ kind: 'count' }],
    schedule: { cadence: 'daily', time: '08:30', enabled: true } });
  await req(201, 'POST', '/draft/charts', { name: 'Idle', type: 'bar',
    groupBy: [{ fieldId: status.fieldId }], measures: [{ kind: 'count' }],
    schedule: { cadence: 'weekly', time: '07:00', enabled: false } });
  await publish(token, app.id);

  // Preconditions on the source: both charts carry the owner as creator,
  // the scheduled one is enabled.
  const sourceRow = await publishedRow(owner.tenantId, app.id);
  const sourceScheduled = sourceRow.charts.charts.find(({ name }) => name === 'Scheduled');
  const sourceIdle = sourceRow.charts.charts.find(({ name }) => name === 'Idle');
  assert.equal(sourceScheduled.createdBy, owner.userId);
  assert.equal(sourceScheduled.schedule.enabled, true);
  assert.equal(sourceIdle.createdBy, owner.userId);
  const archive = await exportPackage(token, app.id);

  // Target: no user mapping at all -- the chart creator is unmapped.
  const target = await provision({ isAdmin: true });
  const targetToken = await login(target);
  const imported = await importPackage(targetToken, archive);
  const targetAppId = imported.detail.targetAppId;

  // (2) the run report names the scheduled chart, and only it.
  const report = imported.ran.report.migrationReport;
  const named = report.chartSchedulesDisabled;
  assert.ok(named.length >= 1, JSON.stringify(report));
  for (const entry of named) {
    assert.equal(entry.chartId, sourceScheduled.id, JSON.stringify(named));
    assert.equal(entry.name, 'Scheduled');
    assert.equal(entry.sourceCreatedBy, owner.userId);
  }
  assert.ok(named.some(({ version }) => version === sourceRow.version), JSON.stringify(named));
  const notInherited = imported.ran.report.difference.notInherited
    .filter(({ item }) => item === 'chart schedule');
  assert.equal(notInherited.length, named.length);
  assert.match(notInherited[0].reason, /"Scheduled"/);

  // (1) + (3) stored rows: chart body imported, schedule disabled, createdBy gone.
  const targetRow = await publishedRow(target.tenantId, targetAppId);
  assert.equal(targetRow.charts.charts.length, 2);
  const scheduled = targetRow.charts.charts.find(({ id }) => id === sourceScheduled.id);
  assert.ok(scheduled, 'chart body missing after import');
  assert.equal(scheduled.name, 'Scheduled');
  assert.equal(scheduled.type, 'pie');
  assert.deepEqual(scheduled.schedule, { cadence: 'daily', time: '08:30', enabled: false });
  assert.equal(scheduled.createdBy ?? null, null);
  assert.notEqual(scheduled.createdBy, owner.userId);
  const idle = targetRow.charts.charts.find(({ id }) => id === sourceIdle.id);
  assert.deepEqual(idle.schedule, { cadence: 'weekly', time: '07:00', enabled: false });
  assert.equal(idle.createdBy ?? null, null);
  // Every imported version row agrees: no enabled schedule, no creator.
  const rows = await db('SELECT chart_configuration AS charts FROM app_versions WHERE tenant_id = $1 AND app_id = $2',
    [target.tenantId, targetAppId]);
  for (const row of rows) {
    for (const chart of row.charts.charts) {
      assert.equal(chart.schedule?.enabled ?? false, false, chart.name);
      assert.equal(chart.createdBy ?? null, null, chart.name);
    }
  }
});

test('B1-A: app_versions is inserted only inside the version-row channel', () => {
  const sourceDir = join(__dirname, '../../../apps/api/src');
  const offenders = [];
  for (const name of readdirSync(sourceDir)) {
    if (!name.endsWith('.ts') || name === 'version-row.ts') continue;
    if (/insert\(appVersions\)/.test(readFileSync(join(sourceDir, name), 'utf8'))) offenders.push(name);
  }
  assert.deepEqual(offenders, []);
});
