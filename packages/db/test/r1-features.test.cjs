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
  await request(404, 'POST', '/records/' + created.id + '/restore-revision', {
    revision: restored.revision, targetRevision: 99,
  });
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
