const assert = require('node:assert/strict');
const { Client } = require('pg');
const { test } = require('node:test');
const { expectRequest, login, provision, publish, request } = require('./support.cjs');

async function req(status, method, path, options = {}) {
  const result = await request(path, { ...options, method });
  assert.equal(result.status, status, JSON.stringify(result.body));
  return result.body;
}

async function withSql(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function setup() {
  const admin = await provision({ isAdmin: true });
  const member = await provision({ tenantId: admin.tenantId });
  const manager = await provision({ tenantId: admin.tenantId });
  return {
    admin, member, manager,
    adminToken: await login(admin), memberToken: await login(member),
    managerToken: await login(manager),
  };
}

async function makeApp(token, code) {
  return req(201, 'POST', '/apps', { token, body: { code, name: 'App ' + code } });
}

async function addField(token, appId, body) {
  return req(201, 'POST', '/apps/' + appId + '/fields', { token, body });
}

async function setSettings(token, appId, body, status = 200) {
  return req(status, 'PATCH', '/apps/' + appId + '/settings', { token, body });
}

async function grant(token, appId, userId, appActions, recordActions) {
  const app = appActions.map((action) => ({ action, subject: { kind: 'user', id: userId } }));
  const record = recordActions.map((action) => ({ action, subject: { kind: 'user', id: userId }, conditions: [] }));
  await req(200, 'PUT', '/apps/' + appId + '/draft/acl', { token, body: { app, record, field: [] } });
  await publish(token, appId);
}

test('B-01 N5: history recording toggle stops restorable versions, guards restores, audits', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'b-n5');
  const name = await addField(ctx.adminToken, app.id, { code: 'name', name: 'Name', type: 'text' });
  await publish(ctx.adminToken, app.id);
  const base = '/apps/' + app.id + '/records';
  const created = await req(201, 'POST', base, { token: ctx.adminToken, body: { data: { [name.fieldId]: 'one' } } });
  const second = await req(200, 'PUT', base + '/' + created.id, {
    token: ctx.adminToken, body: { revision: created.revision, data: { [name.fieldId]: 'two' } },
  });
  await setSettings(ctx.adminToken, app.id, { historyDisabled: true });
  const settings = await req(200, 'GET', '/apps/' + app.id + '/settings', { token: ctx.adminToken });
  assert.equal(settings.historyDisabled, true);
  const third = await req(200, 'PUT', base + '/' + created.id, {
    token: ctx.adminToken, body: { revision: second.revision, data: { [name.fieldId]: 'three' } },
  });
  const fourth = await req(200, 'PUT', base + '/' + created.id, {
    token: ctx.adminToken, body: { revision: third.revision, data: { [name.fieldId]: 'four' } },
  });

  const history = await req(200, 'GET', base + '/' + created.id + '/history', { token: ctx.adminToken });
  assert.equal(history.historyDisabled, true);
  const byRevision = new Map(history.events.map((event) => [event.recordRevision, event]));
  assert.equal(byRevision.get(1).recorded, true);
  assert.equal(byRevision.get(2).recorded, true);
  assert.equal(byRevision.get(3).recorded, false);
  assert.equal(byRevision.get(4).recorded, false);

  // The version data itself is absent for the disabled window (SQL truth).
  const snapshots = await withSql(async (client) => {
    const { rows } = await client.query(
      'SELECT record_revision, history_snapshot IS NULL AS missing FROM record_events WHERE tenant_id = $1 AND record_id = $2 ORDER BY record_revision',
      [ctx.admin.tenantId, created.id]);
    return rows;
  });
  assert.deepEqual(snapshots.map((row) => [row.record_revision, row.missing]),
    [[1, false], [2, false], [3, true], [4, true]]);

  // Restoring an unrecorded version is a clear 400.
  await req(400, 'POST', base + '/' + created.id + '/restore-revision', {
    token: ctx.adminToken, body: { revision: fourth.revision, targetRevision: 3 },
  });
  // Restoring a recorded version across unrecorded changes is refused (409):
  // it would silently overwrite changes that were never recorded.
  await req(409, 'POST', base + '/' + created.id + '/restore-revision', {
    token: ctx.adminToken, body: { revision: fourth.revision, targetRevision: 1 },
  });

  await setSettings(ctx.adminToken, app.id, { historyDisabled: false });
  const fifth = await req(200, 'PUT', base + '/' + created.id, {
    token: ctx.adminToken, body: { revision: fourth.revision, data: { [name.fieldId]: 'five' } },
  });
  const sixth = await req(200, 'PUT', base + '/' + created.id, {
    token: ctx.adminToken, body: { revision: fifth.revision, data: { [name.fieldId]: 'six' } },
  });
  // A version recorded after re-enabling restores normally...
  const restored = await req(201, 'POST', base + '/' + created.id + '/restore-revision', {
    token: ctx.adminToken, body: { revision: sixth.revision, targetRevision: 5 },
  });
  assert.equal(restored.data[name.fieldId], 'five');
  // ...but the pre-window version stays blocked by the unrecorded interval.
  await req(409, 'POST', base + '/' + created.id + '/restore-revision', {
    token: ctx.adminToken, body: { revision: restored.revision, targetRevision: 1 },
  });

  // Both toggle changes are in the tenant audit trail.
  const audits = await withSql(async (client) => {
    const { rows } = await client.query(
      "SELECT detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'app.history-recording.update' AND target_id = $2 ORDER BY created_at",
      [ctx.admin.tenantId, app.id]);
    return rows;
  });
  assert.deepEqual(audits.map((row) => row.detail.historyDisabled), [true, false]);
});

test('B-02 N5: restore across a disabled window with no intervening change still works', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'b-n5-quiet');
  const name = await addField(ctx.adminToken, app.id, { code: 'name', name: 'Name', type: 'text' });
  await publish(ctx.adminToken, app.id);
  const base = '/apps/' + app.id + '/records';
  const created = await req(201, 'POST', base, { token: ctx.adminToken, body: { data: { [name.fieldId]: 'one' } } });
  const second = await req(200, 'PUT', base + '/' + created.id, {
    token: ctx.adminToken, body: { revision: created.revision, data: { [name.fieldId]: 'two' } },
  });
  await setSettings(ctx.adminToken, app.id, { historyDisabled: true });
  const restored = await req(201, 'POST', base + '/' + created.id + '/restore-revision', {
    token: ctx.adminToken, body: { revision: second.revision, targetRevision: 1 },
  });
  assert.equal(restored.data[name.fieldId], 'one');
});

test('B-03 Q8 rounding: write-time rounding per mode, calculation snapshots share the rule', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'b-round');
  const floor = await addField(ctx.adminToken, app.id, {
    code: 'floor', name: 'Floor', type: 'number', attributes: { decimalPlaces: 2, roundingMode: 'floor' },
  });
  const ceil = await addField(ctx.adminToken, app.id, {
    code: 'ceil', name: 'Ceil', type: 'number', attributes: { decimalPlaces: 2, roundingMode: 'ceil' },
  });
  const half = await addField(ctx.adminToken, app.id, {
    code: 'half', name: 'Half', type: 'number', attributes: { decimalPlaces: 2 },
  });
  const raw = await addField(ctx.adminToken, app.id, { code: 'raw', name: 'Raw', type: 'number' });
  const calcFloor = await addField(ctx.adminToken, app.id, {
    code: 'calcf', name: 'CalcFloor', type: 'calculation',
    attributes: { decimalPlaces: 2, roundingMode: 'floor' },
    formula: [{ kind: 'field', fieldId: raw.fieldId }, { kind: 'number', value: '1' }, { kind: 'operator', operator: '+' }],
  });
  await publish(ctx.adminToken, app.id);
  const base = '/apps/' + app.id + '/records';
  const record = await req(201, 'POST', base, {
    token: ctx.adminToken,
    body: {
      data: {
        [floor.fieldId]: '1.239', [ceil.fieldId]: '1.231', [half.fieldId]: '1.235',
        [raw.fieldId]: '10.005',
      },
    },
  });
  assert.equal(record.data[floor.fieldId], '1.23');
  assert.equal(record.data[ceil.fieldId], '1.24');
  assert.equal(record.data[half.fieldId], '1.24');
  // No attributes: the value is stored verbatim (pre-cluster behavior).
  assert.equal(record.data[raw.fieldId], '10.005');
  // Calculation snapshot: 10.005 + 1 = 11.005, floored to 2 places.
  assert.equal(record.data[calcFloor.fieldId], '11');

  const negative = await req(201, 'POST', base, {
    token: ctx.adminToken, body: { data: { [floor.fieldId]: '-1.231', [ceil.fieldId]: '-1.239' } },
  });
  // floor goes toward -infinity, ceil toward +infinity.
  assert.equal(negative.data[floor.fieldId], '-1.24');
  assert.equal(negative.data[ceil.fieldId], '-1.23');

  // Aggregations read the stored (rounded) values: display and totals agree.
  const agg = await req(200, 'POST', '/apps/' + app.id + '/aggregates/query', {
    token: ctx.adminToken,
    body: { spec: { groupBy: [], measures: [{ kind: 'sum', fieldId: floor.fieldId }] } },
  });
  assert.equal(agg.result.rows[0].measures[0], '-0.01'); // 1.23 + (-1.24)
});

test('B-09 B-CODE-01: rounding holds at magnitude extremes, never silently unrounded', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'b-round-extremes');
  const big = await addField(ctx.adminToken, app.id, {
    code: 'big', name: 'Big', type: 'number', attributes: { decimalPlaces: 2 },
  });
  const tinyCeil = await addField(ctx.adminToken, app.id, {
    code: 'tinyceil', name: 'TinyCeil', type: 'number', attributes: { decimalPlaces: 8, roundingMode: 'ceil' },
  });
  const tinyFloor = await addField(ctx.adminToken, app.id, {
    code: 'tinyfloor', name: 'TinyFloor', type: 'number', attributes: { decimalPlaces: 8, roundingMode: 'floor' },
  });
  const raw = await addField(ctx.adminToken, app.id, { code: 'raw', name: 'Raw', type: 'number' });
  const bigCalc = await addField(ctx.adminToken, app.id, {
    code: 'bigcalc', name: 'BigCalc', type: 'calculation', attributes: { decimalPlaces: 2 },
    formula: [{ kind: 'field', fieldId: raw.fieldId }, { kind: 'number', value: '1' }, { kind: 'operator', operator: '*' }],
  });
  await publish(ctx.adminToken, app.id);
  const base = '/apps/' + app.id + '/records';
  const record = await req(201, 'POST', base, {
    token: ctx.adminToken,
    body: {
      data: {
        [big.fieldId]: '1000000000000000000000.125',
        [tinyCeil.fieldId]: '0.000000014',
        [tinyFloor.fieldId]: '-0.000000014',
        [raw.fieldId]: '1000000000000000000000.125',
      },
    },
  });
  // Exact string assertions throughout: no JavaScript Number round-trip.
  assert.equal(record.data[big.fieldId], '1000000000000000000000.13');
  assert.equal(record.data[tinyCeil.fieldId], '0.00000002');
  assert.equal(record.data[tinyFloor.fieldId], '-0.00000002');
  // The calculation snapshot rounds the same way at the same magnitude.
  assert.equal(record.data[bigCalc.fieldId], '1000000000000000000000.13');
  // Aggregation reads the stored (rounded) value verbatim.
  const agg = await req(200, 'POST', '/apps/' + app.id + '/aggregates/query', {
    token: ctx.adminToken,
    body: { spec: { groupBy: [], measures: [{ kind: 'sum', fieldId: big.fieldId }] } },
  });
  assert.equal(agg.result.rows[0].measures[0], '1000000000000000000000.13');
});

test('B-10 B-CODE-01-R1: an unrepresentable calculation result fails loudly, nothing is stored', async () => {
  const ctx = await setup();
  const big = '9'.repeat(110);
  const makeOverflowApp = async (code, withPlaces) => {
    const app = await makeApp(ctx.adminToken, code);
    const a = await addField(ctx.adminToken, app.id, { code: 'a', name: 'A', type: 'number' });
    const b = await addField(ctx.adminToken, app.id, { code: 'b', name: 'B', type: 'number' });
    const calc = await addField(ctx.adminToken, app.id, {
      code: 'calc', name: 'Calc', type: 'calculation',
      ...(withPlaces ? { attributes: { decimalPlaces: 2 } } : {}),
      formula: [
        { kind: 'field', fieldId: a.fieldId }, { kind: 'field', fieldId: b.fieldId },
        { kind: 'operator', operator: '*' },
      ],
    });
    await publish(ctx.adminToken, app.id);
    return { app, a, b, calc };
  };
  // With decimalPlaces set, a ~220-digit product cannot be represented in
  // the canonical storage form: the write must fail, not store it raw.
  const strict = await makeOverflowApp('b-overflow-strict', true);
  const failed = await request('/apps/' + strict.app.id + '/records', {
    method: 'POST', token: ctx.adminToken,
    body: { data: { [strict.a.fieldId]: big, [strict.b.fieldId]: big } },
  });
  assert.notEqual(failed.status, 201, JSON.stringify(failed.body));
  const after = await req(200, 'GET', '/apps/' + strict.app.id + '/records', { token: ctx.adminToken });
  assert.equal(after.items.length, 0);
  // Without decimalPlaces the same product keeps the pre-cluster behavior:
  // the full-precision result is stored verbatim.
  const raw = await makeOverflowApp('b-overflow-raw', false);
  const stored = await req(201, 'POST', '/apps/' + raw.app.id + '/records', {
    token: ctx.adminToken, body: { data: { [raw.a.fieldId]: big, [raw.b.fieldId]: big } },
  });
  assert.equal(stored.data[raw.calc.fieldId].length, 220);
});

test('B-04 Q8: roundingMode on a non-numeric field is rejected by the field schema gate', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'b-round-bad');
  await req(400, 'POST', '/apps/' + app.id + '/fields', {
    token: ctx.adminToken,
    body: { code: 'text', name: 'Text', type: 'text', attributes: { roundingMode: 'floor' } },
  });
});

test('B-05 Q8 fiscal year: aggregation bucket follows the app fiscal start month', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'b-fiscal');
  const day = await addField(ctx.adminToken, app.id, { code: 'day', name: 'Day', type: 'date' });
  await publish(ctx.adminToken, app.id);
  await setSettings(ctx.adminToken, app.id, { fiscalYearStartMonth: 4 });
  const base = '/apps/' + app.id + '/records';
  for (const value of ['2026-03-31', '2026-04-01', '2025-04-15']) {
    await req(201, 'POST', base, { token: ctx.adminToken, body: { data: { [day.fieldId]: value } } });
  }
  const fiscal = await req(200, 'POST', '/apps/' + app.id + '/aggregates/query', {
    token: ctx.adminToken,
    body: { spec: { groupBy: [{ fieldId: day.fieldId, bucket: 'fiscalYear' }], measures: [{ kind: 'count' }] } },
  });
  const fiscalRows = Object.fromEntries(fiscal.result.rows.map((row) => [row.keys[0], row.measures[0]]));
  assert.deepEqual(fiscalRows, { '2025': '2', '2026': '1' });
  const yearly = await req(200, 'POST', '/apps/' + app.id + '/aggregates/query', {
    token: ctx.adminToken,
    body: { spec: { groupBy: [{ fieldId: day.fieldId, bucket: 'year' }], measures: [{ kind: 'count' }] } },
  });
  const yearRows = Object.fromEntries(yearly.result.rows.map((row) => [row.keys[0], row.measures[0]]));
  assert.deepEqual(yearRows, { '2025': '1', '2026': '2' });

  // Default start month (January): fiscal year equals the calendar year.
  const plain = await makeApp(ctx.adminToken, 'b-fiscal-default');
  const day2 = await addField(ctx.adminToken, plain.id, { code: 'day', name: 'Day', type: 'date' });
  await publish(ctx.adminToken, plain.id);
  await req(201, 'POST', '/apps/' + plain.id + '/records', {
    token: ctx.adminToken, body: { data: { [day2.fieldId]: '2026-03-31' } },
  });
  const plainFiscal = await req(200, 'POST', '/apps/' + plain.id + '/aggregates/query', {
    token: ctx.adminToken,
    body: { spec: { groupBy: [{ fieldId: day2.fieldId, bucket: 'fiscalYear' }], measures: [{ kind: 'count' }] } },
  });
  assert.deepEqual(plainFiscal.result.rows.map((row) => row.keys[0]), ['2026']);
});

test('B-06 Q10 maintenance mode: non-managers are closed out, managers keep access', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'b-maint');
  const name = await addField(ctx.adminToken, app.id, {
    code: 'name', name: 'Name', type: 'text', searchMode: 'name',
  });
  await publish(ctx.adminToken, app.id);
  const base = '/apps/' + app.id;
  const marker = 'maintmarker' + Math.random().toString(36).slice(2, 8);
  await req(201, 'POST', base + '/records', { token: ctx.adminToken, body: { data: { [name.fieldId]: marker } } });
  await req(200, 'POST', '/search/admin/sync', { token: ctx.adminToken, body: {} });
  // One combined ACL publish: the draft ACL is replaced wholesale per PUT,
  // so both users' grants must land in a single draft.
  const memberSub = { kind: 'user', id: ctx.member.userId };
  const managerSub = { kind: 'user', id: ctx.manager.userId };
  await req(200, 'PUT', '/apps/' + app.id + '/draft/acl', {
    token: ctx.adminToken,
    body: {
      app: [
        { action: 'view', subject: memberSub }, { action: 'create', subject: memberSub },
        { action: 'view', subject: managerSub }, { action: 'manage', subject: managerSub },
      ],
      record: [
        { action: 'view', subject: memberSub, conditions: [] },
        { action: 'edit', subject: memberSub, conditions: [] },
        { action: 'delete', subject: memberSub, conditions: [] },
        { action: 'view', subject: managerSub, conditions: [] },
      ],
      field: [],
    },
  });
  await publish(ctx.adminToken, app.id);
  const found = await req(200, 'GET', '/search/global?q=' + marker + '&appId=' + app.id, { token: ctx.memberToken });
  assert.equal(found.count, '1');

  await setSettings(ctx.adminToken, app.id, { maintenanceMode: true });
  const blocked = await request(base, { method: 'GET', token: ctx.memberToken });
  assert.equal(blocked.status, 503, JSON.stringify(blocked.body));
  assert.equal(blocked.body.code, 'APP_UNDER_MAINTENANCE');
  const blockedList = await request(base + '/records', { method: 'GET', token: ctx.memberToken });
  assert.equal(blockedList.status, 503, JSON.stringify(blockedList.body));
  // Global search hides the application from the non-manager entirely.
  const hidden = await req(200, 'GET', '/search/global?q=' + marker + '&appId=' + app.id, { token: ctx.memberToken });
  assert.equal(hidden.count, '0');
  // The app manager and the tenant administrator still get in.
  await req(200, 'GET', base, { token: ctx.managerToken });
  await req(200, 'GET', base, { token: ctx.adminToken });
  // A manager can switch maintenance off again; access is restored.
  await setSettings(ctx.managerToken, app.id, { maintenanceMode: false });
  await req(200, 'GET', base, { token: ctx.memberToken });

  const audits = await withSql(async (client) => {
    const { rows } = await client.query(
      "SELECT detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'app.maintenance-mode.update' AND target_id = $2 ORDER BY created_at",
      [ctx.admin.tenantId, app.id]);
    return rows;
  });
  assert.deepEqual(audits.map((row) => row.detail.maintenanceMode), [true, false]);
});

test('B-07 Q10 referenced-by: lookup and related fields pointing at an app are listed', async () => {
  const ctx = await setup();
  const target = await makeApp(ctx.adminToken, 'b-ref-target');
  const key = await addField(ctx.adminToken, target.id, {
    code: 'key', name: 'Key', type: 'text', uniqueValue: true,
  });
  const amount = await addField(ctx.adminToken, target.id, { code: 'amount', name: 'Amount', type: 'number' });
  await publish(ctx.adminToken, target.id);

  const seeker = await makeApp(ctx.adminToken, 'b-ref-seeker');
  const localKey = await addField(ctx.adminToken, seeker.id, { code: 'lkey', name: 'LocalKey', type: 'text' });
  const copy = await addField(ctx.adminToken, seeker.id, { code: 'copy', name: 'Copy', type: 'number' });
  await addField(ctx.adminToken, seeker.id, {
    code: 'lk', name: 'LookupToTarget', type: 'lookup',
    lookup: {
      appId: target.id, keyFieldId: key.fieldId, localKeyFieldId: localKey.fieldId,
      copies: [{ sourceFieldId: amount.fieldId, targetFieldId: copy.fieldId }],
    },
  });
  await addField(ctx.adminToken, seeker.id, {
    code: 'rel', name: 'RelatedToTarget', type: 'related',
    related: {
      appId: target.id, localFieldId: localKey.fieldId, matchFieldId: key.fieldId,
      displayFieldIds: [amount.fieldId], pageSize: 10,
    },
  });
  await publish(ctx.adminToken, seeker.id);

  const body = await req(200, 'GET', '/apps/' + target.id + '/referenced-by', { token: ctx.adminToken });
  const kinds = Object.fromEntries(body.references.map((row) => [row.fieldName, row.kind]));
  assert.deepEqual(kinds, { LookupToTarget: 'lookup', RelatedToTarget: 'related' });
  assert.ok(body.references.every((row) => row.appId === seeker.id && row.appName === 'App b-ref-seeker'));
  const empty = await req(200, 'GET', '/apps/' + seeker.id + '/referenced-by', { token: ctx.adminToken });
  assert.deepEqual(empty.references, []);
  // Not an app manager -> the settings surface does not exist for them.
  await req(404, 'GET', '/apps/' + target.id + '/referenced-by', { token: ctx.memberToken });
});

test('B-08 Q8/Q10 settings validation: fiscal month range and settings readback', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'b-settings');
  await setSettings(ctx.adminToken, app.id, { fiscalYearStartMonth: 13 }, 400);
  await setSettings(ctx.adminToken, app.id, { fiscalYearStartMonth: 0 }, 400);
  await setSettings(ctx.adminToken, app.id, { fiscalYearStartMonth: 4 });
  const settings = await req(200, 'GET', '/apps/' + app.id + '/settings', { token: ctx.adminToken });
  assert.equal(settings.fiscalYearStartMonth, 4);
  assert.equal(settings.historyDisabled, false);
  assert.equal(settings.maintenanceMode, false);
});
