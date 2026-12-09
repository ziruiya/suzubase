const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createApp, expectRequest, login, provision } = require('./support.cjs');

test('G1-03 preflight blocks incompatible required fields and preserves old record versions', async (t) => {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token);
  const base = '/apps/' + app.id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const old = await request(201, 'POST', '/records', { data: {} });
  const field = await request(201, 'POST', '/fields', { name: 'Title', code: 'title', type: 'text', required: true });
  const blocked = await request(409, 'POST', '/publish');
  assert.deepEqual(blocked.problems, [{
    recordNo: old.recordNo, fieldId: field.fieldId, field: 'Title', value: null, reason: 'required',
  }]);
  assert.equal((await request(200, 'GET', '/draft')).status, 'validation-failed');
  assert.equal((await request(200, 'GET', '')).schemaVersion, old.schemaVersion);
  await request(200, 'PATCH', '/draft/fields/' + field.fieldId, { required: false });
  const published = await request(201, 'POST', '/publish');
  assert.equal(published.publishedSchemaVersion, old.schemaVersion + 1);
  assert.deepEqual(await request(200, 'GET', '/records/' + old.id), old);
  t.diagnostic(JSON.stringify({ blocked, publishedVersion: published.publishedSchemaVersion, oldVersion: old.schemaVersion }));
});

test('G1-03 published scalar and choice types validate and round-trip by field UUID', async (t) => {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token);
  const base = '/apps/' + app.id;
  const options = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }];
  const examples = [
    ['text', 'One line', 'One line'],
    ['multiline', 'First\nSecond', 'First\nSecond'],
    ['number', '+001.250', '1.25'],
    ['radio', 'a', 'a', options],
    ['checkbox', '["b","a"]', '["a","b"]', options],
    ['select', 'b', 'b', options],
    ['multiselect', '["b"]', '["b"]', options],
    ['date', '2026-11-21', '2026-11-21'],
    ['time', '11:30', '11:30:00'],
    ['datetime', '2026-11-21T11:30:00+09:00', '2026-11-21T02:30:00.000Z'],
    ['url', 'https://example.test', 'https://example.test/'],
    ['phone', '０９０-１２３４-５６７８', '０９０-１２３４-５６７８'],
    ['email', 'Example@example.test', 'Example@example.test'],
    ['user', owner.userId, owner.userId],
  ];
  const data = {}, expected = {}, fieldIds = {};
  for (const [type, value, normalized, fieldOptions] of examples) {
    const field = await expectRequest(201, base + '/fields', {
      method: 'POST', token, body: { name: type, code: type, type, ...(fieldOptions && { options: fieldOptions }) },
    });
    data[field.fieldId] = value;
    expected[field.fieldId] = normalized;
    fieldIds[type] = field.fieldId;
  }
  await expectRequest(201, base + '/publish', { method: 'POST', token });
  const record = await expectRequest(201, base + '/records', { method: 'POST', token, body: { data } });
  const read = await expectRequest(200, base + '/records/' + record.id, { token });
  assert.deepEqual(read.data, expected);
  await expectRequest(400, base + '/records', {
    method: 'POST', token, body: { data: { [fieldIds.date]: '2026-02-31', [fieldIds.radio]: 'missing' } },
  });
  t.diagnostic(JSON.stringify({ fieldIds, actual: read.data }));
});

test('GF-02 rich text, calculated results and layout definitions round-trip with read-only enforcement', async (t) => {
  const token = await login(await provision());
  const { id } = await createApp(token);
  const base = '/apps/' + id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const add = (type, code, config) => request(201, 'POST', '/fields', { type, code, name: code, ...config });
  const rich = await add('richText', 'description');
  const quantity = await add('number', 'quantity');
  const formula = [
    { kind: 'field', fieldId: quantity.fieldId }, { kind: 'number', value: '2' }, { kind: 'operator', operator: '*' },
    { kind: 'text', value: ' items' }, { kind: 'operator', operator: '&' },
  ];
  const calculation = await add('calculation', 'total', { formula });
  const elements = [];
  for (const kind of ['label', 'separator', 'blank', 'group']) {
    elements.push(await add('layout', kind, { layoutElement: { kind, text: kind } }));
  }
  await request(201, 'POST', '/publish');
  const html = '<p>First <b>paragraph</b></p><ul><li><a href="https://example.test">Item</a></li></ul>';
  const input = { [rich.fieldId]: html, [quantity.fieldId]: '3.25' };
  const record = await request(201, 'POST', '/records', { data: input });
  const read = await request(200, 'GET', '/records/' + record.id + '/form');
  assert.deepEqual(read.record.data, { ...input, [calculation.fieldId]: '6.5 items' });
  for (const element of elements) {
    assert.deepEqual(read.fields.find(({ fieldId }) => fieldId === element.fieldId)?.layoutElement, element.layoutElement);
    assert.equal(Object.hasOwn(read.record.data, element.fieldId), false);
  }
  await request(400, 'POST', '/records', { data: { [calculation.fieldId]: 'forged' } });
  await request(400, 'POST', '/records', { data: { [elements[0].fieldId]: 'forged' } });
  const updated = await request(200, 'PUT', '/records/' + record.id, { revision: record.revision, data: { ...input, [quantity.fieldId]: '7' } });
  assert.equal(updated.data[calculation.fieldId], '14 items');
  const exportResponse = await fetch(new URL(base + '/csv/export', process.env.TEST_API_URL ?? 'http://api:3000'), {
    headers: { Authorization: 'Bearer ' + token },
  });
  assert.equal(exportResponse.status, 200);
  assert.match(exportResponse.headers.get('content-disposition'), /plain-text/);
  const csv = await exportResponse.text();
  assert.match(csv, /First paragraph\nItem/);
  assert.doesNotMatch(csv, /<p>|separator/);
  t.diagnostic(JSON.stringify({ layout: elements.map(({ fieldId, layoutElement }) => ({ fieldId, layoutElement })), values: read.record.data }));
});

test('GF-03 publishes rename and layout, blocks formula dependency, and archives removed fields behind a special grant', async (t) => {
  const owner = await provision();
  const token = await login(owner);
  const { id } = await createApp(token);
  const base = '/apps/' + id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const quantity = await request(201, 'POST', '/fields', { name: 'Quantity', code: 'quantity', type: 'number' });
  const total = await request(201, 'POST', '/fields', { name: 'Total', code: 'total', type: 'calculation', formula: [
    { kind: 'field', fieldId: quantity.fieldId }, { kind: 'number', value: '2' }, { kind: 'operator', operator: '*' },
  ] });
  await request(201, 'POST', '/publish');
  const record = await request(201, 'POST', '/records', { data: { [quantity.fieldId]: '3' } });
  await request(200, 'PATCH', '/draft/fields/' + quantity.fieldId, { name: 'Units', code: 'units' });
  const formLayout = [{ id: owner.userId, cells: [{ fieldId: quantity.fieldId, width: 6 }, { fieldId: total.fieldId, width: 6 }] }];
  await request(200, 'PUT', '/draft/layout', formLayout);
  assert.equal((await request(200, 'GET', '')).fields.find(({ fieldId }) => fieldId === quantity.fieldId).name, 'Quantity');
  await request(201, 'POST', '/publish');
  const published = await request(200, 'GET', '');
  assert.deepEqual(published.formLayout, formLayout);
  assert.equal(published.fields.find(({ fieldId }) => fieldId === quantity.fieldId).name, 'Units');
  const updated = await request(200, 'PUT', '/records/' + record.id, {
    revision: record.revision, data: { [quantity.fieldId]: '4' },
  });
  assert.equal(updated.data[total.fieldId], '8');
  // M-04 对齐：先 preflight 取当前/目标版号，再带绑定执行回退（必填字段）。
  const rollbackPlan = await request(200, 'GET', '/rollback-display/preflight');
  await request(201, 'POST', '/rollback-display', {
    expectedCurrentVersion: rollbackPlan.currentVersion,
    expectedTargetVersion: rollbackPlan.targetVersion,
  });
  assert.deepEqual((await request(200, 'GET', '')).formLayout, []);
  const summary = await request(201, 'POST', '/draft/views', {
    name: 'Quantity summary', conditions: [], columns: [], aggregateFields: [quantity.fieldId],
  });
  assert.deepEqual((await request(201, 'POST', '/publish')).skippedDependencies, []);
  await request(200, 'PATCH', '/draft/fields/' + quantity.fieldId, { type: 'text' });
  const typeBlocked = await request(409, 'POST', '/publish', { migration: { incompatible: 'reject' } });
  assert.ok(typeBlocked.problems.some(({ dependency }) => dependency === 'formula'));
  assert.ok(typeBlocked.problems.some(({ dependency }) => dependency === 'view-aggregate'));
  await request(200, 'PATCH', '/draft/fields/' + quantity.fieldId, { type: 'number' });
  await request(200, 'DELETE', '/draft/fields/' + quantity.fieldId);
  const blocked = await request(409, 'POST', '/publish', { migration: { incompatible: 'reject' } });
  assert.ok(blocked.problems.some(({ fieldId, dependency }) => fieldId === total.fieldId && dependency === 'formula'));
  await request(200, 'DELETE', '/draft/fields/' + total.fieldId);
  await request(200, 'DELETE', '/draft/views/' + summary.views[0].id);
  const pass = await request(201, 'POST', '/publish', { migration: { incompatible: 'reject' } });
  assert.equal(pass.migrationReport.migrated, 1);
  assert.deepEqual((await request(200, 'GET', '/records/' + record.id)).data, {});
  await request(404, 'GET', '/records/' + record.id + '/archived-fields');
  const historyPath = '/records/' + record.id + '/history/export';
  const normalExport = await request(200, 'GET', historyPath);
  assert.equal(normalExport.archive, undefined);
  assert.ok(normalExport.events.every(({ changes }) => changes.every(({ fieldId }) => fieldId !== quantity.fieldId)));
  await request(404, 'GET', historyPath + '?includeArchived=true');
  const { Client } = require('pg');
  const db = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await db.connect();
  try {
    await db.query('UPDATE tenant_members SET can_read_archived_fields = true WHERE tenant_id = $1 AND user_id = $2',
      [owner.tenantId, owner.userId]);
  } finally {
    await db.end();
  }
  const archive = await request(200, 'GET', '/records/' + record.id + '/archived-fields');
  assert.equal(archive.data[quantity.fieldId], '4');
  assert.equal(archive.definitions[quantity.fieldId].name, 'Units');
  const historyExport = await request(200, 'GET', historyPath + '?includeArchived=true');
  assert.deepEqual(historyExport.archive, archive);
  assert.equal(historyExport.recordId, record.id);
  assert.deepEqual(historyExport.events.map(({ kind }) => kind), ['created', 'updated', 'schema-migrated']);
  t.diagnostic(JSON.stringify({ typeBlocked, blocked, migrated: pass.migrationReport, archive: archive.data }));
});

test('GF-03 explicitly repairs incompatible values during type migration and preserves deactivated options', async (t) => {
  const token = await login(await provision());
  const { id } = await createApp(token);
  const request = (status, method, path, body) => expectRequest(status, '/apps/' + id + path, { method, token, body });
  const original = await request(201, 'POST', '/fields', { name: 'Cost', code: 'cost', type: 'text' });
  const selected = await request(201, 'POST', '/fields', { name: 'Choice', code: 'choice', type: 'select', options: [
    { value: 'x', label: 'X' }, { value: 'y', label: 'Y' },
  ] });
  await request(201, 'POST', '/publish');
  const value = await request(201, 'POST', '/records', { data: { [original.fieldId]: 'bad', [selected.fieldId]: 'x' } });
  await request(200, 'PATCH', '/draft/fields/' + selected.fieldId, { options: [
    { value: 'x', label: 'X', disabled: true }, { value: 'y', label: 'Y' },
  ] });
  await request(201, 'POST', '/publish');
  const existing = await request(200, 'GET', '/records/' + value.id + '/form');
  assert.equal(existing.fields.find(({ fieldId }) => fieldId === selected.fieldId).options[0].disabled, true);
  await request(400, 'POST', '/records', { data: { [selected.fieldId]: 'x' } });
  await request(200, 'PATCH', '/draft/fields/' + original.fieldId, { type: 'number' });
  const blocked = await request(409, 'POST', '/publish');
  assert.equal(blocked.problems[0].value, 'bad');
  const pass = await request(201, 'POST', '/publish', { migration: { incompatible: 'clear-optional' } });
  const migrated = await request(200, 'GET', '/records/' + value.id);
  assert.deepEqual(migrated.data, { [selected.fieldId]: 'x' });
  assert.equal(pass.migrationReport.incompatibleValues[0].value, 'bad');
  t.diagnostic(JSON.stringify({ blocked, migration: pass.migrationReport }));
});

test('D5 scalar formula functions publish and save decimal snapshots', async () => {
  const token = await login(await provision());
  const base = '/apps/' + (await createApp(token)).id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const add = (type, code, formula, attributes) => request(201, 'POST', '/fields', { code, name: code, type, formula, attributes });
  const { fieldId } = await add('number', 'amount');
  const ref = [{ kind: 'field', fieldId }];
  const num = (value) => [{ kind: 'number', value }];
  const call = (name, ...args) => [{ kind: 'function', name, args }];
  const cases = [
    ['SUM', [ref, call('ABS', num('-0.2'))], '9007199254740993.3'],
    ['MIN', [ref, num('3')], '3'],
    ['MAX', [ref, num('3')], '9007199254740993.1'],
    ['AVERAGE', [num('0.1'), num('0.2')], '0.15'],
    ['AVERAGE', [num('1'), num('0'), num('0')], '0.33', { decimalPlaces: 2 }],
    ['AVERAGE', [num('1'), num('0'), num('0')], '0.' + '3'.repeat(220)],
    ['ROUND', [call('AVERAGE', num('1'), num('0'), num('0')), num('2')], '0.33'],
    ['COUNT', [ref, num('0'), [...num('3'), ...num('2'), { kind: 'operator', operator: '-' }]], '3'],
    ['ROUND', [num('-1.25'), num('1')], '-1.3'],
    ['ROUNDUP', [num('-1.21'), num('1')], '-1.3'],
    ['ROUNDDOWN', [num('-129'), num('-1')], '-120'],
    ['ABS', [num('-0.01')], '0.01'],
    ['SUM', [[...num('1'), ...num('0'), { kind: 'operator', operator: '/' }]], undefined],
  ];
  const expected = {};
  const formulaIds = [];
  for (const [index, [name, args, value, attributes]] of cases.entries()) {
    const field = await add('calculation', 'fn' + index, call(name, ...args), attributes);
    formulaIds.push(field.fieldId);
    if (value !== undefined) expected[field.fieldId] = value;
  }
  await request(201, 'POST', '/publish');
  const data = { [fieldId]: '9007199254740993.1' };
  const record = await request(201, 'POST', '/records', { data });
  assert.deepEqual((await request(200, 'GET', '/records/' + record.id)).data, { ...data, ...expected });

  const sum = formulaIds[0];
  await request(200, 'PATCH', '/draft/fields/' + sum, { formula: call('SUM', ref, num('0.4')) });
  await request(201, 'POST', '/publish', { migration: { incompatible: 'reject' } });
  assert.equal((await request(200, 'GET', '/records/' + record.id)).data[sum], '9007199254740993.5');
});

test('D5 rejects invalid function names, arity, types and nested references', async () => {
  const { randomUUID } = require('node:crypto');
  const { Client } = require('pg');
  const owner = await provision();
  const token = await login(owner);
  const { id: appId } = await createApp(token);
  const base = '/apps/' + appId;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const num = [{ kind: 'number', value: '1' }];
  const call = (name, ...args) => [{ kind: 'function', name, args }];
  const add = (status, formula) => request(status, 'POST', '/fields', { type: 'calculation', code: 'formula', name: 'Formula', formula });
  const unknown = call('UNKNOWN', num);
  await add(400, unknown);
  await add(400, call('SUM'));
  const { fieldId } = await add(201, call('ABS', num, num));
  // The normal write route rejects unknown names before they reach a draft.
  // Exercise the publish gate on a stored definition as well.
  const admin = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await admin.connect();
  try {
    await admin.query('UPDATE fields SET formula = $1 WHERE tenant_id = $2 AND app_id = $3 AND field_id = $4',
      [JSON.stringify(unknown), owner.tenantId, appId, fieldId]);
  } finally {
    await admin.end();
  }
  const unknownBlocked = await request(409, 'POST', '/publish');
  assert.match(unknownBlocked.problems.find((problem) => problem.dependency === 'formula').reason, /Unknown formula function/);
  const invalid = [
    [call('ABS', num, num), /requires 1 arguments/],
    [call('ROUND', num, [{ kind: 'text', value: '1' }]), /requires numeric arguments/],
    [call('ROUND', num, [{ kind: 'number', value: '0.5' }]), /requires integer digits/],
    [call('SUM', call('ABS', [{ kind: 'field', fieldId: randomUUID() }])), /missing formula reference/],
  ];
  for (const [formula, reason] of invalid) {
    await request(200, 'PATCH', '/draft/fields/' + fieldId, { formula });
    const blocked = await request(409, 'POST', '/publish');
    assert.match(blocked.problems.find((problem) => problem.dependency === 'formula').reason, reason);
  }
});

test('D1 text formulas publish, persist read-only strings and recalculate existing records', async () => {
  const token = await login(await provision());
  const base = '/apps/' + (await createApp(token)).id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const add = (type, code, formula) => request(201, 'POST', '/fields', { code, name: code, type, formula });
  const { fieldId: title } = await add('text', 'title');
  const { fieldId: count } = await add('number', 'count');
  const field = (fieldId) => ({ kind: 'field', fieldId });
  const join = { kind: 'operator', operator: '&' };
  await request(201, 'POST', '/publish');
  const original = await request(201, 'POST', '/records', { data: { [title]: 'Stock', [count]: '+002.50' } });

  const { fieldId: label } = await add('text', 'label', [
    field(title), { kind: 'text', value: ': ' }, join, field(count), join,
  ]);
  const migration = { incompatible: 'reject' };
  const blocked = await request(409, 'POST', '/publish');
  assert.equal(blocked.migrationRequired, true);
  await request(201, 'POST', '/publish', { migration });

  const migrated = await request(200, 'GET', '/records/' + original.id + '/form');
  assert.equal(migrated.record.data[label], 'Stock: 2.5');
  assert.equal(migrated.fields.find(({ fieldId }) => fieldId === label).editable, false);

  const data = { [title]: 'Order', [count]: '-03.50' };
  const created = await request(201, 'POST', '/records', { data });
  assert.equal((await request(200, 'GET', '/records/' + created.id)).data[label], 'Order: -3.5');
  await request(400, 'POST', '/records', { data: { ...data, [label]: 'forged' } });
  await request(400, 'PUT', '/records/' + created.id, { revision: created.revision, data: { ...data, [label]: 'forged' } });
  const updated = await request(200, 'PUT', '/records/' + created.id, {
    revision: created.revision, data: { [title]: 'Invoice', [count]: '7.250' },
  });
  assert.equal(updated.data[label], 'Invoice: 7.25');

  await request(200, 'PATCH', '/draft/fields/' + label, { formula: [
    field(title), { kind: 'function', name: 'ABS', args: [[field(title)]] }, join,
  ] });
  const invalid = await request(409, 'POST', '/publish', { migration });
  assert.match(invalid.problems.find(({ fieldId, dependency }) => fieldId === label && dependency === 'formula').reason,
    /requires numeric arguments/);
  await request(200, 'PATCH', '/draft/fields/' + label, { formula: [
    field(title), { kind: 'text', value: ' × ' }, join,
    { kind: 'function', name: 'ABS', args: [[field(count)]] }, join,
  ] });
  await request(201, 'POST', '/publish', { migration });
  assert.equal((await request(200, 'GET', '/records/' + created.id)).data[label], 'Invoice × 7.25');

  await request(200, 'PATCH', '/draft/fields/' + label, { formula: null });
  await request(201, 'POST', '/publish', { migration });
  const plain = await request(200, 'GET', '/records/' + created.id + '/form');
  assert.equal(plain.fields.find(({ fieldId }) => fieldId === label).editable, true);
  assert.equal(plain.record.data[label], 'Invoice × 7.25');
});
