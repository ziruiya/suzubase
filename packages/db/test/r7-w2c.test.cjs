const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { addField, configureRuntime, createApp, expectRequest, login, provision, publish } = require('./support.cjs');

// R7 second wave, cluster C (brief-w2-c): J2 subtable column type allowlist,
// J4 subtable aggregation semantics, E4/E5 layout elements, K8 work-inbox /
// notification arrival. kintone references: gap matrix J2/J4/E4/E5/K8 rows.

const OPTS = [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }];
const col = (code, type, extra = {}) => ({ fieldId: randomUUID(), code, name: code, type, ...extra });
const tableConfig = (fields, maxRows = 30) => ({
  fields, minRows: 0, maxRows, addRows: true, deleteRows: true, reorderRows: true,
});

test('R7-W2C J2: 16 column types save into a subtable; 8 types are rejected at definition save', async () => {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token, 'w2c-j2');
  const base = '/apps/' + app.id;
  const allowed = [
    col('c_text', 'text'), col('c_multiline', 'multiline'), col('c_number', 'number'),
    col('c_calc', 'calculation', {
      formula: [{ kind: 'number', value: '1' }, { kind: 'number', value: '2' }, { kind: 'operator', operator: '+' }],
    }),
    col('c_radio', 'radio', { options: OPTS }), col('c_checkbox', 'checkbox', { options: OPTS }),
    col('c_select', 'select', { options: OPTS }), col('c_multiselect', 'multiselect', { options: OPTS }),
    col('c_date', 'date'), col('c_time', 'time'), col('c_datetime', 'datetime'), col('c_url', 'url'),
    col('c_user', 'user'), col('c_organization', 'organization'), col('c_group', 'group'),
    col('c_attachment', 'attachment'),
  ];
  const table = await expectRequest(201, base + '/fields', {
    token, method: 'POST',
    body: { code: 'detail', name: 'Detail', type: 'table', table: tableConfig(allowed) },
  });
  assert.equal(table.table.fields.length, 16);
  assert.deepEqual(table.table.fields.map(({ type }) => type), allowed.map(({ type }) => type));
  // kintone bars these from subtables (system/nested/related classes) or the
  // type has no subtable storage semantics here; the zod enum on
  // tableFieldInput rejects each at definition-save time.
  for (const rejected of ['lookup', 'related', 'table', 'layout', 'autoNumber', 'richText', 'phone', 'email']) {
    await expectRequest(400, base + '/fields', {
      token, method: 'POST',
      body: {
        code: 'bad_' + rejected, name: 'Bad', type: 'table',
        table: tableConfig([col('x', rejected)], 5),
      },
    });
  }
});

test('R7-W2C J4: subtable columns aggregate per-row; record counts stay per-record', async () => {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token, 'w2c-j4');
  const base = '/apps/' + app.id;
  const post = (status, path, body) => expectRequest(status, base + path, { method: 'POST', token, body });
  const kubun = await post(201, '/fields', {
    code: 'kubun', name: 'Kubun', type: 'select',
    options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }],
  });
  const amount = await post(201, '/fields', { code: 'amount', name: 'Amount', type: 'number' });
  const table = await post(201, '/fields', {
    code: 'lines', name: 'Lines', type: 'table',
    table: tableConfig([col('item', 'text'), col('qty', 'number'), col('price', 'number')], 10),
  });
  const colOf = (code) => table.table.fields.find(({ code: c }) => c === code).fieldId;
  const item = colOf('item');
  const qty = colOf('qty');
  const price = colOf('price');
  const fees = await post(201, '/fields', {
    code: 'fees', name: 'Fees', type: 'table',
    table: tableConfig([col('fee', 'number')], 5),
  });
  const fee = fees.table.fields[0].fieldId;
  await publish(token, app.id);
  const row = (i, q, p) => ({ rowId: randomUUID(), data: { [item]: i, [qty]: q, [price]: p } });
  const create = (k, rows, amt) => post(201, '/records', {
    data: {
      [kubun.fieldId]: k, [amount.fieldId]: amt,
      ...(rows ? { [table.fieldId]: JSON.stringify(rows) } : {}),
    },
  });
  await create('a', [row('りんご', '2', '100'), row('みかん', '3', '50')], '1000');
  await create('a', [row('りんご', '1', '100')], '500');
  await create('b', null, '700');
  const agg = (spec) => post(200, '/aggregates/query', { spec });

  // Flat totals over all rows: sum 2+3+1=6, avg 2, price max/min 100/50,
  // while the record count is 3 (the row-less record still counts once).
  const flat = await agg({
    groupBy: [],
    measures: [
      { kind: 'count' }, { kind: 'sum', fieldId: qty }, { kind: 'avg', fieldId: qty },
      { kind: 'max', fieldId: price }, { kind: 'min', fieldId: price },
    ],
  });
  // avg text is the planner's raw numeric rendering; compare it numerically.
  assert.deepEqual(flat.result.rows[0].measures.filter((_, i) => i !== 2), ['3', '6', '100', '50']);
  assert.equal(Number(flat.result.rows[0].measures[2]), 2);
  assert.equal(flat.result.countBasis, 'records');
  assert.equal(flat.result.measureBasis, 'table-rows');

  // Grouping by a text column: counts are distinct records per group.
  const byItem = await agg({
    groupBy: [{ fieldId: item }],
    measures: [{ kind: 'count' }, { kind: 'sum', fieldId: qty }],
  });
  const byKey = Object.fromEntries(byItem.result.rows.map(({ keys, measures }) => [keys[0] ?? '(null)', measures]));
  assert.deepEqual(byKey['りんご'], ['2', '3']);
  assert.deepEqual(byKey['みかん'], ['1', '3']);
  assert.deepEqual(byKey['(null)'], ['1', null]);

  // Grouping by a top-level field with a column measure: the row-less
  // record forms its group with a null measure, not a dropped group.
  const byKubun = await agg({
    groupBy: [{ fieldId: kubun.fieldId }],
    measures: [{ kind: 'count' }, { kind: 'sum', fieldId: qty }],
  });
  const byK = Object.fromEntries(byKubun.result.rows.map(({ keys, measures }) => [keys[0], measures]));
  assert.deepEqual(byK.a, ['2', '6']);
  assert.deepEqual(byK.b, ['1', null]);

  // Columns from two different subtables in one spec are refused.
  await post(400, '/aggregates/query', {
    spec: { groupBy: [{ fieldId: fee }], measures: [{ kind: 'sum', fieldId: qty }] },
  });
  // W2C-CODE-01: mixing subtable columns with top-level value measures is
  // refused (the top-level value would repeat per joined row: R1 amount
  // 1000 x 2 rows). Top-level grouping + column measures + count stay legal
  // (asserted above); sum/avg/max variants and the crosstab path all refuse.
  await post(400, '/aggregates/query', {
    spec: { groupBy: [], measures: [{ kind: 'sum', fieldId: amount.fieldId }, { kind: 'sum', fieldId: qty }] },
  });
  await post(400, '/aggregates/query', {
    spec: { groupBy: [{ fieldId: item }], measures: [{ kind: 'avg', fieldId: amount.fieldId }] },
  });
  await post(400, '/aggregates/query', {
    spec: { groupBy: [{ fieldId: item }], measures: [{ kind: 'max', fieldId: amount.fieldId }, { kind: 'count' }] },
  });
  await post(400, '/aggregates/query', {
    spec: {
      groupBy: [{ fieldId: item }, { fieldId: kubun.fieldId }],
      measures: [{ kind: 'sum', fieldId: amount.fieldId }],
    },
    crosstab: true,
  });
  // The same mix is refused at chart save time, not only at execution.
  await post(400, '/draft/charts', {
    name: 'Mixed', type: 'bar', groupBy: [],
    measures: [{ kind: 'sum', fieldId: amount.fieldId }, { kind: 'sum', fieldId: qty }],
  });
  // Conditions cannot reference subtable columns in this batch.
  await post(400, '/aggregates/query', {
    spec: {
      groupBy: [], measures: [{ kind: 'count' }],
      conditions: [{ fieldId: item, operator: 'eq', value: 'りんご' }],
    },
  });

  // A saved chart over a column executes after publish.
  const saved = await post(201, '/draft/charts', {
    name: 'Qty total', type: 'bar', groupBy: [], measures: [{ kind: 'sum', fieldId: qty }],
  });
  await publish(token, app.id);
  const executed = await post(200, '/aggregates/query', { chartId: saved.charts[0].id });
  assert.equal(executed.result.rows[0].measures[0], '6');
});

test('R7-W2C J4 ACL: column queries are gated by the owning table field decision', async () => {
  const owner = await provision();
  const member = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const reader = await login(member);
  const app = await createApp(token, 'w2c-j4-acl');
  const base = '/apps/' + app.id;
  const table = await expectRequest(201, base + '/fields', {
    token, method: 'POST',
    body: {
      code: 'lines', name: 'Lines', type: 'table',
      table: tableConfig([col('qty', 'number')], 5),
    },
  });
  const qty = table.table.fields[0].fieldId;
  const who = { kind: 'user', id: member.userId };
  const creator = { kind: 'user', id: owner.userId };
  await expectRequest(200, base + '/draft/acl', {
    token, method: 'PUT',
    body: {
      app: [{ action: 'view', subject: who }],
      record: [
        { action: 'view', subject: who, conditions: [] },
        { action: 'view', subject: creator, conditions: [] },
      ],
      field: [{ fieldId: table.fieldId, action: 'view', subject: creator }],
    },
  });
  await publish(token, app.id);
  await expectRequest(201, base + '/records', {
    token, method: 'POST',
    body: { data: { [table.fieldId]: JSON.stringify([{ rowId: randomUUID(), data: { [qty]: '4' } }]) } },
  });
  // A count-only query never touches the table: the member may run it.
  const ok = await expectRequest(200, base + '/aggregates/query', {
    token: reader, method: 'POST',
    body: { spec: { groupBy: [], measures: [{ kind: 'count' }] } },
  });
  assert.equal(ok.result.rows[0].measures[0], '1');
  // Measuring or grouping by a column of the invisible table is a 404.
  await expectRequest(404, base + '/aggregates/query', {
    token: reader, method: 'POST',
    body: { spec: { groupBy: [], measures: [{ kind: 'sum', fieldId: qty }] } },
  });
  await expectRequest(404, base + '/aggregates/query', {
    token: reader, method: 'POST',
    body: { spec: { groupBy: [{ fieldId: qty }], measures: [{ kind: 'count' }] } },
  });
});

test('R7-W2C E4/E5: layout elements keep identity and kind across publish', async () => {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token, 'w2c-layout');
  const base = '/apps/' + app.id;
  const title = await addField(token, app.id, 'title', 'text');
  const elements = [];
  for (const kind of ['label', 'separator', 'blank', 'group']) {
    elements.push(await expectRequest(201, base + '/fields', {
      token, method: 'POST',
      body: { code: 'el_' + kind, name: kind, type: 'layout', layoutElement: { kind, text: kind } },
    }));
  }
  await publish(token, app.id);
  const record = await expectRequest(201, base + '/records', {
    token, method: 'POST', body: { data: { [title.fieldId]: 'x' } },
  });
  const form = await expectRequest(200, base + '/records/' + record.id + '/form', { token });
  for (const element of elements) {
    const read = form.fields.find(({ fieldId }) => fieldId === element.fieldId);
    assert.ok(read, 'layout element survives publish: ' + element.layoutElement.kind);
    assert.deepEqual(read.layoutElement, element.layoutElement);
    assert.equal(Object.hasOwn(form.record.data, element.fieldId), false);
  }
});

test('R7-W2C K8: assignment moves work-inbox pending and notifies exactly once per action', async () => {
  configureRuntime();
  const { deliverNotifications } = require('../../../apps/api/dist/notification-worker.js');
  const owner = await provision();
  const member = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const memberToken = await login(member);
  const app = await createApp(token, 'w2c-k8');
  const base = '/apps/' + app.id;
  const call = (status, path, { method = 'POST', body, bearer } = {}) =>
    expectRequest(status, base + path, { token: bearer ?? token, method, body });
  const title = await addField(token, app.id, 'title', 'text');
  const memberSubject = { kind: 'user', id: member.userId };
  await call(200, '/draft/acl', {
    method: 'PUT',
    body: {
      app: ['view', 'edit'].map((action) => ({ action, subject: memberSubject })),
      record: [], field: [],
    },
  });
  await publish(token, app.id);
  const state = (code, name, props = {}) => ({
    id: randomUUID(), code, name, initial: false, terminal: false, assignees: [], ...props,
  });
  const s1 = state('intake', 'Intake', { initial: true, assignees: [{ kind: 'creator' }] });
  const s2 = state('handling', 'Handling');
  const s3 = state('done', 'Done', { terminal: true });
  const transition = (name, from, to, assignees = []) => ({
    id: randomUUID(), name, fromStateId: from.id, toStateId: to.id, assignees, conditions: [],
  });
  const start = transition('Start handling', s1, s2, [memberSubject]);
  const finish = transition('Send back', s2, s1, [{ kind: 'creator' }]);
  await call(200, '/workflow/draft', { method: 'PUT', body: { states: [s1, s2, s3], actions: [start, finish] } });
  await call(201, '/workflow/publish', {});
  await call(200, '/workflow/enabled', { method: 'PATCH', body: { enabled: true } });
  await call(200, '/notification-rules', {
    method: 'PUT',
    body: {
      rules: [
        {
          id: randomUUID(), enabled: true, trigger: 'workflow-action', actionId: start.id,
          recipients: [memberSubject], conditions: [], title: 'Task assigned', body: 'A task was assigned to you',
        },
        {
          id: randomUUID(), enabled: true, trigger: 'workflow-action', actionId: finish.id,
          recipients: [{ kind: 'user', id: owner.userId }], conditions: [], title: 'Task returned', body: 'A task came back',
        },
      ],
    },
  });
  await publish(token, app.id);
  const record = await call(201, '/records', { body: { data: { [title.fieldId]: 'task' } } });

  const unread = (bearer) => expectRequest(200, '/notifications/unread', { token: bearer });
  const inbox = (bearer) => expectRequest(200, '/work-inbox', { token: bearer });
  assert.equal((await unread(memberToken)).count, '0');

  const started = await call(201, '/records/' + record.id + '/workflow/actions', {
    body: { action_id: start.id, revision: record.revision },
  });
  assert.deepEqual(started.assigneeIds, [member.userId]);
  assert.equal((await deliverNotifications(owner, false)).inserted, 1);
  assert.equal((await deliverNotifications(owner, false)).inserted, 0);
  assert.equal((await unread(memberToken)).count, '1');
  assert.equal((await unread(token)).count, '0');
  const memberNotices = await expectRequest(200, '/notifications?appId=' + app.id + '&read=unread', { token: memberToken });
  assert.equal(memberNotices.items.length, 1);
  assert.equal(memberNotices.items[0].title, 'Task assigned');
  assert.ok((await inbox(memberToken)).pending.some(({ recordId }) => recordId === record.id));
  assert.ok(!(await inbox(token)).pending.some(({ recordId }) => recordId === record.id));

  const finished = await call(201, '/records/' + record.id + '/workflow/actions', {
    body: { action_id: finish.id, revision: started.revision }, bearer: memberToken,
  });
  assert.deepEqual(finished.assigneeIds, [owner.userId]);
  assert.equal((await deliverNotifications(owner, false)).inserted, 1);
  assert.equal((await unread(token)).count, '1');
  assert.ok((await inbox(token)).pending.some(({ recordId }) => recordId === record.id));
  assert.ok(!(await inbox(memberToken)).pending.some(({ recordId }) => recordId === record.id));
  assert.ok((await inbox(memberToken)).processed.some(({ recordId }) => recordId === record.id));
});
