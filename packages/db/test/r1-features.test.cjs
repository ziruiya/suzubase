const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createApp, expectRequest, login, provision, publish } = require('./support.cjs');

test('R1-00 field attributes: defaults on create, range/length validation, publish gate', async () => {
  const token = await login(await provision());
  const app = await createApp(token, 'r1-attrs');
  const base = '/apps/' + app.id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });

  const title = await request(201, 'POST', '/fields', {
    name: 'Title', code: 'title', type: 'text', attributes: { defaultValue: 'draft', maxLength: 5 },
  });
  const amount = await request(201, 'POST', '/fields', {
    name: 'Amount', code: 'amount', type: 'number', attributes: { defaultValue: '42', minValue: '0', maxValue: '100' },
  });
  const day = await request(201, 'POST', '/fields', {
    name: 'Day', code: 'day', type: 'date', attributes: { defaultValue: '$$now' },
  });
  const state = await request(201, 'POST', '/fields', {
    name: 'State', code: 'state', type: 'radio',
    options: [{ value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' }],
    attributes: { defaultValue: 'open', arrangement: 'vertical' },
  });
  // Invalid attribute combinations are refused at field creation.
  await request(400, 'POST', '/fields', {
    name: 'Bad', code: 'bad', type: 'text', attributes: { minLength: 9, maxLength: 2 },
  });
  await request(400, 'POST', '/fields', {
    name: 'Bad2', code: 'bad2', type: 'radio',
    options: [{ value: 'a', label: 'A' }], attributes: { defaultValue: 'missing' },
  });
  await publish(token, app.id);

  const created = await request(201, 'POST', '/records', { data: {} });
  assert.equal(created.data[title.fieldId], 'draft');
  assert.equal(created.data[amount.fieldId], '42');
  assert.match(created.data[day.fieldId], /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(created.data[state.fieldId], 'open');

  const explicit = await request(201, 'POST', '/records', { data: { [title.fieldId]: 'hi', [amount.fieldId]: '7' } });
  assert.equal(explicit.data[title.fieldId], 'hi');
  assert.equal(explicit.data[amount.fieldId], '7');

  await request(400, 'POST', '/records', { data: { [title.fieldId]: 'too-long-value' } });
  await request(400, 'POST', '/records', { data: { [amount.fieldId]: '101' } });
  await request(400, 'POST', '/records', { data: { [amount.fieldId]: '-1' } });
  const updated = await request(200, 'PUT', '/records/' + created.id, {
    revision: created.revision, data: { [amount.fieldId]: '55' },
  });
  assert.equal(updated.data[amount.fieldId], '55');
  await request(400, 'PUT', '/records/' + created.id, {
    revision: updated.revision, data: { [amount.fieldId]: '1000' },
  });

  // CSV import shares the same defaults funnel.
  const job = await request(201, 'POST', '/csv/preflight', {
    csv: 'Title\ncsv1\n', mapping: { Title: title.fieldId },
  });
  assert.equal(job.eligible, 1);
  const applied = await request(201, 'POST', '/csv/' + job.id + '/apply', { offset: 0, size: 10 });
  assert.equal(applied.imported, 1);
  const page = await request(200, 'GET', '/records?limit=100');
  const imported = page.items.find(({ data }) => data[title.fieldId] === 'csv1');
  assert.ok(imported, 'imported record exists');
  assert.equal(imported.data[amount.fieldId], '42');
});

test('R1-11 cursor validation: after=abc is a 400, not a 500', async () => {
  const token = await login(await provision());
  const app = await createApp(token, 'r1-cursor');
  const base = '/apps/' + app.id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  await request(201, 'POST', '/fields', { name: 'Name', code: 'name', type: 'text' });
  await publish(token, app.id);
  await request(400, 'GET', '/records?after=abc');
  await request(400, 'GET', '/records?after=9999999999999999999');
  const ok = await request(200, 'GET', '/records?after=0');
  assert.deepEqual(ok.items, []);
});

test('R1-02/R1-03 views: calendar configuration validates and round-trips; freeze flag stored', async () => {
  const token = await login(await provision());
  const app = await createApp(token, 'r1-views');
  const base = '/apps/' + app.id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const day = await request(201, 'POST', '/fields', { name: 'Day', code: 'day', type: 'date' });
  const title = await request(201, 'POST', '/fields', { name: 'Title', code: 'title', type: 'text' });
  await request(400, 'POST', '/draft/views', {
    name: 'Bad calendar', columns: [], conditions: [], type: 'calendar',
    calendar: { dateFieldId: title.fieldId, titleFieldId: title.fieldId },
  });
  const saved = await request(201, 'POST', '/draft/views', {
    name: 'Calendar', columns: [{ fieldId: title.fieldId, width: 200 }], conditions: [], type: 'calendar',
    calendar: { dateFieldId: day.fieldId, titleFieldId: title.fieldId }, freezeFirstColumn: true,
  });
  const view = saved.views.find(({ name }) => name === 'Calendar');
  assert.equal(view.type, 'calendar');
  assert.deepEqual(view.calendar, { dateFieldId: day.fieldId, titleFieldId: title.fieldId });
  assert.equal(view.freezeFirstColumn, true);
  await publish(token, app.id);
  const published = await request(200, 'GET', '');
  const publishedView = published.views.find(({ name }) => name === 'Calendar');
  assert.equal(publishedView.type, 'calendar');
  assert.equal(publishedView.columns[0].width, 200);
});

test('R1-01 inline edit switch is stored per app and defaults off', async () => {
  const token = await login(await provision());
  const app = await createApp(token, 'r1-inline');
  const base = '/apps/' + app.id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const before = await request(200, 'GET', '');
  assert.equal(before.inlineEditEnabled, false);
  await request(200, 'PATCH', '/settings', { inlineEditEnabled: true });
  const after = await request(200, 'GET', '');
  assert.equal(after.inlineEditEnabled, true);
});

test('R1-06 record actions: draft config, publish, prepare returns prefilled values', async () => {
  const token = await login(await provision());
  const source = await createApp(token, 'r1-action-source');
  const target = await createApp(token, 'r1-action-target');
  const sBase = '/apps/' + source.id;
  const tBase = '/apps/' + target.id;
  const sReq = (status, method, path, body) => expectRequest(status, sBase + path, { method, token, body });
  const tReq = (status, method, path, body) => expectRequest(status, tBase + path, { method, token, body });
  const title = await sReq(201, 'POST', '/fields', { name: 'Title', code: 'title', type: 'text' });
  const tName = await tReq(201, 'POST', '/fields', { name: 'Name', code: 'name', type: 'text' });
  const tKind = await tReq(201, 'POST', '/fields', { name: 'Kind', code: 'kind', type: 'text' });
  await publish(token, target.id);

  const actions = await sReq(200, 'PUT', '/draft/actions', {
    actions: [{
      name: 'Create follow-up', targetAppId: target.id,
      mappings: [
        { targetFieldId: tName.fieldId, source: { kind: 'field', fieldId: title.fieldId } },
        { targetFieldId: tKind.fieldId, source: { kind: 'constant', value: 'follow-up' } },
      ],
    }],
  });
  assert.equal(actions.length, 1);
  await publish(token, source.id);
  const published = await sReq(200, 'GET', '');
  assert.equal(published.actions.length, 1);
  assert.equal(published.actions[0].name, 'Create follow-up');

  const record = await sReq(201, 'POST', '/records', { data: { [title.fieldId]: 'Hello' } });
  const prepared = await sReq(201, 'POST', '/records/' + record.id + '/actions/' + published.actions[0].id + '/prepare');
  assert.equal(prepared.targetAppId, target.id);
  assert.equal(prepared.data[tName.fieldId], 'Hello');
  assert.equal(prepared.data[tKind.fieldId], 'follow-up');
  // Nothing was created in the target app by preparing.
  const targetPage = await tReq(200, 'GET', '/records');
  assert.deepEqual(targetPage.items, []);
});

test('R1-07 history restore rewinds field values as a new restored event', async () => {
  const token = await login(await provision());
  const app = await createApp(token, 'r1-restore');
  const base = '/apps/' + app.id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const field = await request(201, 'POST', '/fields', { name: 'Name', code: 'name', type: 'text' });
  await publish(token, app.id);
  const created = await request(201, 'POST', '/records', { data: { [field.fieldId]: 'one' } });
  const second = await request(200, 'PUT', '/records/' + created.id, {
    revision: created.revision, data: { [field.fieldId]: 'two' },
  });
  const third = await request(200, 'PUT', '/records/' + created.id, {
    revision: second.revision, data: { [field.fieldId]: 'three' },
  });
  assert.equal(third.data[field.fieldId], 'three');
  const restored = await request(201, 'POST', '/records/' + created.id + '/restore-revision', {
    revision: third.revision, targetRevision: 1,
  });
  assert.equal(restored.data[field.fieldId], 'one');
  assert.equal(restored.revision, third.revision + 1);
  const history = await request(200, 'GET', '/records/' + created.id + '/history');
  assert.equal(history.events.at(-1).kind, 'restored');
  assert.equal(history.events.at(-1).restoredFromRevision, 1);
  await request(404, 'POST', '/records/' + created.id + '/restore-revision', {
    revision: restored.revision, targetRevision: 99,
  });
});

test('R1-00 GPT P1-01: attributes explicit null clears, object replaces, absent keeps', async () => {
  const token = await login(await provision());
  const app = await createApp(token, 'r1-attr-clear');
  const base = '/apps/' + app.id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const field = await request(201, 'POST', '/fields', {
    name: 'Note', code: 'note', type: 'text', attributes: { defaultValue: 'hello', maxLength: 10 },
  });
  await publish(token, app.id);
  const withDefault = await request(201, 'POST', '/records', { data: {} });
  assert.equal(withDefault.data[field.fieldId], 'hello');
  // Absent attributes in a patch keeps the stored attributes.
  await request(200, 'PATCH', '/draft/fields/' + field.fieldId, { name: 'Note renamed' });
  let draft = await request(200, 'GET', '/draft');
  assert.equal(draft.fields.find((entry) => entry.fieldId === field.fieldId).attributes.defaultValue, 'hello');
  // An object replaces them.
  await request(200, 'PATCH', '/draft/fields/' + field.fieldId, { attributes: { defaultValue: 'bye' } });
  draft = await request(200, 'GET', '/draft');
  assert.equal(draft.fields.find((entry) => entry.fieldId === field.fieldId).attributes.defaultValue, 'bye');
  // Explicit null clears them.
  await request(200, 'PATCH', '/draft/fields/' + field.fieldId, { attributes: null });
  draft = await request(200, 'GET', '/draft');
  assert.equal(draft.fields.find((entry) => entry.fieldId === field.fieldId).attributes ?? null, null);
  await publish(token, app.id);
  const cleared = await request(201, 'POST', '/records', { data: {} });
  assert.equal(cleared.data[field.fieldId], undefined);
});

test('R1-00 GPT P1-03: field length counts Unicode code points at the gate and at write', async () => {
  const token = await login(await provision());
  const app = await createApp(token, 'r1-unicode');
  const base = '/apps/' + app.id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  // '😀😀' is 2 code points but 4 UTF-16 units: the publish gate must accept
  // it as a default for maxLength 2, exactly like the record write path.
  const field = await request(201, 'POST', '/fields', {
    name: 'Emoji', code: 'emoji', type: 'text', attributes: { maxLength: 2, defaultValue: '😀😀' },
  });
  await publish(token, app.id);
  const created = await request(201, 'POST', '/records', { data: {} });
  assert.equal(created.data[field.fieldId], '😀😀');
  await request(400, 'POST', '/records', { data: { [field.fieldId]: '😀😀😀' } });
  const ok = await request(201, 'POST', '/records', { data: { [field.fieldId]: 'ab' } });
  assert.equal(ok.data[field.fieldId], 'ab');
});

const uploadFile = async (base, token, name) => {
  const origin = process.env.TEST_API_URL ?? 'http://api:3000';
  const response = await fetch(new URL(base + '/files?' + new URLSearchParams({
    name, type: 'application/pdf',
  }), origin), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('%PDF-1.4\n%%EOF\n'),
  });
  assert.equal(response.status, 201);
  return response.json();
};

test('R1-07 GPT P0-01: restore fails cleanly when a needed attachment was purged', async () => {
  const { Client } = require('pg');
  const account = await provision();
  const token = await login(account);
  const app = await createApp(token, 'r1-restore-purged');
  const base = '/apps/' + app.id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const name = await request(201, 'POST', '/fields', { name: 'Name', code: 'name', type: 'text' });
  const doc = await request(201, 'POST', '/fields', { name: 'Doc', code: 'doc', type: 'attachment' });
  await publish(token, app.id);
  const file = await uploadFile(base, token, 'gone.pdf');
  const created = await request(201, 'POST', '/records', {
    data: { [name.fieldId]: 'v1', [doc.fieldId]: JSON.stringify([file.id]) },
  });
  const second = await request(200, 'PUT', '/records/' + created.id, {
    revision: created.revision, data: { [name.fieldId]: 'v2', [doc.fieldId]: '[]' },
  });
  // Simulate the retention purge: the file row disappears entirely.
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    await client.query('DELETE FROM files WHERE tenant_id = $1 AND id = $2', [account.tenantId, file.id]);
  } finally { await client.end(); }
  const failed = await request(400, 'POST', '/records/' + created.id + '/restore-revision', {
    revision: second.revision, targetRevision: 1,
  });
  assert.match(JSON.stringify(failed), /no longer available/);
  const after = await request(200, 'GET', '/records/' + created.id);
  assert.equal(after.data[name.fieldId], 'v2');
  assert.equal(after.revision, second.revision);
});

test('R1-07 GPT P0-01: restore across a deleted field fails loudly (schema drift)', async () => {
  const token = await login(await provision());
  const app = await createApp(token, 'r1-restore-drift');
  const base = '/apps/' + app.id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const a = await request(201, 'POST', '/fields', { name: 'A', code: 'a', type: 'text' });
  const b = await request(201, 'POST', '/fields', { name: 'B', code: 'b', type: 'text' });
  await publish(token, app.id);
  const created = await request(201, 'POST', '/records', { data: { [a.fieldId]: '1', [b.fieldId]: '2' } });
  const second = await request(200, 'PUT', '/records/' + created.id, {
    revision: created.revision, data: { [a.fieldId]: '9', [b.fieldId]: '2' },
  });
  await request(200, 'DELETE', '/draft/fields/' + b.fieldId);
  await request(201, 'POST', '/publish', { migration: { incompatible: 'reject' } });
  const current = await request(200, 'GET', '/records/' + created.id);
  const failed = await request(400, 'POST', '/records/' + created.id + '/restore-revision', {
    revision: current.revision, targetRevision: 1,
  });
  assert.match(JSON.stringify(failed), /cannot be restored completely/);
  const after = await request(200, 'GET', '/records/' + created.id);
  assert.equal(after.data[a.fieldId], '9');
  assert.equal(after.revision, current.revision);
});

test('R1-07 GPT P0-01: subtable file restore re-references the released file', async () => {
  const { randomUUID } = require('node:crypto');
  const token = await login(await provision());
  const app = await createApp(token, 'r1-restore-table-file');
  const base = '/apps/' + app.id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const label = randomUUID();
  const docChild = randomUUID();
  const table = await request(201, 'POST', '/fields', {
    code: 'lines', name: 'Lines', type: 'table',
    table: { fields: [
      { fieldId: label, name: 'Label', code: 'label', type: 'text', required: true },
      { fieldId: docChild, name: 'Doc', code: 'doc', type: 'attachment', required: false },
    ], minRows: 0, maxRows: 10, addRows: true, deleteRows: true, reorderRows: true },
  });
  await publish(token, app.id);
  const file = await uploadFile(base, token, 'row.pdf');
  const rowId = randomUUID();
  const created = await request(201, 'POST', '/records', {
    data: { [table.fieldId]: JSON.stringify([{ rowId, data: { [label]: 'r1', [docChild]: JSON.stringify([file.id]) } }]) },
  });
  const second = await request(200, 'PUT', '/records/' + created.id, {
    revision: created.revision, data: { [table.fieldId]: '[]' },
  });
  const restored = await request(201, 'POST', '/records/' + created.id + '/restore-revision', {
    revision: second.revision, targetRevision: 1,
  });
  const rows = JSON.parse(restored.data[table.fieldId]);
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].data[docChild]), [file.id]);
  const history = await request(200, 'GET', '/records/' + created.id + '/history');
  assert.equal(history.events.at(-1).kind, 'restored');
  assert.equal(history.events.at(-1).restoredFromRevision, 1);
  // The revived reference makes the file downloadable again.
  const origin = process.env.TEST_API_URL ?? 'http://api:3000';
  const download = await fetch(new URL(base + '/files/' + file.id, origin), {
    headers: { Authorization: 'Bearer ' + token },
  });
  assert.equal(download.status, 200);
});

test('R1-06 GPT C: saving prepared values revalidates against the latest target configuration', async () => {
  const token = await login(await provision());
  const target = await createApp(token, 'r1-action-target2');
  const tbase = '/apps/' + target.id;
  const trequest = (status, method, path, body) => expectRequest(status, tbase + path, { method, token, body });
  const amount = await trequest(201, 'POST', '/fields', {
    name: 'Amount', code: 'amount', type: 'number', attributes: { minValue: '0', maxValue: '100' },
  });
  await publish(token, target.id);
  const source = await createApp(token, 'r1-action-source2');
  const sbase = '/apps/' + source.id;
  const srequest = (status, method, path, body) => expectRequest(status, sbase + path, { method, token, body });
  const label = await srequest(201, 'POST', '/fields', { name: 'Label', code: 'label', type: 'text' });
  await publish(token, source.id);
  const configured = await srequest(200, 'PUT', '/draft/actions', {
    actions: [{ name: 'Make', targetAppId: target.id, mappings: [
      { targetFieldId: amount.fieldId, source: { kind: 'constant', value: '50' } },
    ] }],
  });
  const actionId = configured[0].id;
  await publish(token, source.id);
  const record = await srequest(201, 'POST', '/records', { data: { [label.fieldId]: 'x' } });
  const prepared = await srequest(201, 'POST', '/records/' + record.id + '/actions/' + actionId + '/prepare');
  assert.equal(prepared.data[amount.fieldId], '50');
  // Tighten the target after prepare: the constant no longer fits, and the
  // save must fail on the latest rules — prepare is not a write grant.
  await trequest(200, 'PATCH', '/draft/fields/' + amount.fieldId, { attributes: { minValue: '0', maxValue: '10' } });
  await publish(token, target.id);
  await trequest(400, 'POST', '/records', { data: { [amount.fieldId]: prepared.data[amount.fieldId] } });
});

test('R1-09 GPT A: CSV grouped replace does not re-apply creation defaults', async () => {
  const { randomUUID } = require('node:crypto');
  const token = await login(await provision());
  const app = await createApp(token, 'r1-csv-replace');
  const base = '/apps/' + app.id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const amount = await request(201, 'POST', '/fields', {
    name: 'Amount', code: 'amount', type: 'number', attributes: { defaultValue: '42' },
  });
  const title = await request(201, 'POST', '/fields', { name: 'Title', code: 'title', type: 'text' });
  const sku = randomUUID();
  const table = await request(201, 'POST', '/fields', {
    code: 'lines', name: 'Lines', type: 'table',
    table: { fields: [
      { fieldId: sku, name: 'SKU', code: 'sku', type: 'text', required: true },
    ], minRows: 0, maxRows: 10, addRows: true, deleteRows: true, reorderRows: true },
  });
  await publish(token, app.id);
  const parent = await request(201, 'POST', '/records', {
    data: { [title.fieldId]: 'Parent', [table.fieldId]: JSON.stringify([{ rowId: randomUUID(), data: { [sku]: 'OLD' } }]) },
  });
  assert.equal(parent.data[amount.fieldId], '42');
  const changed = await request(200, 'PUT', '/records/' + parent.id, {
    revision: parent.revision,
    data: { [title.fieldId]: 'Parent', [amount.fieldId]: '7', [table.fieldId]: parent.data[table.fieldId] },
  });
  assert.equal(changed.data[amount.fieldId], '7');
  const grouped = [
    'record_no,__table,__table_name,__row_order,field:title,lines.sku',
    parent.recordNo + ',lines,Lines,1,Parent,NEW',
  ].join('\n') + '\n';
  const job = await request(201, 'POST', '/csv/preflight', { csv: grouped, mapping: {} });
  assert.equal(job.failed, 0);
  const applied = await request(201, 'POST', '/csv/' + job.id + '/apply', { offset: 0, size: 50 });
  assert.equal(applied.importedRows, 1);
  const after = await request(200, 'GET', '/records/' + parent.id);
  assert.equal(after.data[amount.fieldId], '7');
  const rows = JSON.parse(after.data[table.fieldId]);
  assert.equal(rows[0].data[sku], 'NEW');
});

test('R1-08 announcements: admin writes, members read; work inbox shape', async () => {
  const adminAccount = await provision({ isAdmin: true });
  const admin = await login(adminAccount);
  const member = await login(await provision({ tenantId: adminAccount.tenantId }));
  const post = (status, token, body) => expectRequest(status, '/announcements', { method: 'POST', token, body });
  await post(403, member, { title: 'Nope', body: 'member cannot post' });
  const created = await post(201, admin, { title: 'Maintenance', body: 'Sunday 02:00', pinned: true });
  const list = await expectRequest(200, '/announcements', { token: member });
  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'Maintenance');
  const patched = await expectRequest(200, '/announcements/' + created.id, {
    method: 'PATCH', token: admin, body: { title: 'Maintenance done' },
  });
  assert.equal(patched.title, 'Maintenance done');
  await expectRequest(200, '/announcements/' + created.id, { method: 'DELETE', token: admin });
  assert.deepEqual(await expectRequest(200, '/announcements', { token: admin }), []);
  const inbox = await expectRequest(200, '/work-inbox', { token: member });
  assert.deepEqual(inbox, { pending: [], processed: [] });
});

test('R1-09 templates: catalog lists four; expenses template enforces its attributes; crm builds a lookup pair', async () => {
  const token = await login(await provision());
  const catalog = await expectRequest(200, '/apps/templates', { token });
  assert.deepEqual(catalog.map(({ id }) => id).sort(), ['crm', 'customers', 'daily-report', 'expenses']);

  const expenses = await expectRequest(201, '/apps', {
    method: 'POST', token, body: { code: 'r1-expenses', name: '経費精算', template: 'expenses' },
  });
  const detail = await expectRequest(200, '/apps/' + expenses.id, { token });
  const amount = detail.fields.find(({ code }) => code === 'amount');
  const summary = detail.fields.find(({ code }) => code === 'summary');
  assert.equal(amount.attributes.minValue, '0');
  assert.equal(amount.attributes.unit.symbol, '円');
  await expectRequest(400, '/apps/' + expenses.id + '/records', {
    method: 'POST', token, body: { data: { [summary.fieldId]: '交通費', [amount.fieldId]: '-5' } },
  });
  const ok = await expectRequest(201, '/apps/' + expenses.id + '/records', {
    method: 'POST', token, body: { data: { [summary.fieldId]: '交通費', [amount.fieldId]: '1200' } },
  });
  assert.equal(ok.data[amount.fieldId], '1200');

  const deals = await expectRequest(201, '/apps', {
    method: 'POST', token, body: { code: 'r1-deals', name: '案件管理', template: 'crm' },
  });
  const apps = await expectRequest(200, '/apps', { token });
  const customers = apps.find(({ code }) => code === 'r1-deals-customers');
  assert.ok(customers, 'crm template creates the customers app');
  const dealDetail = await expectRequest(200, '/apps/' + deals.id, { token });
  const lookup = dealDetail.fields.find(({ type }) => type === 'lookup');
  assert.equal(lookup.lookup.appId, customers.id);
});

test('R1-10 copy carries field attributes and the inline-edit switch', async () => {
  const token = await login(await provision());
  const source = await expectRequest(201, '/apps', {
    method: 'POST', token, body: { code: 'r1-copy-source', name: '経費', template: 'expenses' },
  });
  await expectRequest(200, '/apps/' + source.id + '/settings', {
    method: 'PATCH', token, body: { inlineEditEnabled: true },
  });
  const copy = await expectRequest(201, '/apps/' + source.id + '/copy', {
    method: 'POST', token, body: { code: 'r1-copy-copy', name: '経費コピー' },
  });
  const detail = await expectRequest(200, '/apps/' + copy.id, { token });
  const amount = detail.fields.find(({ code }) => code === 'amount');
  assert.equal(amount.attributes.minValue, '0');
  assert.equal(detail.inlineEditEnabled, true);
  const records = await expectRequest(200, '/apps/' + copy.id + '/records', { token });
  assert.deepEqual(records.items, []);
});
