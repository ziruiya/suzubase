'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { provision, request, expectRequest, login, publish } = require('./support.cjs');
const { deliverNotifications } = require('../../../apps/api/dist/notification-worker.js');

async function sql(text, params = []) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

const addField = (token, appId, body) =>
  expectRequest(201, `/apps/${appId}/fields`, { method: 'POST', token, body });
const createAppIn = (token, body) =>
  expectRequest(201, '/apps', { method: 'POST', token, body });

async function fixtureApp(token) {
  const app = await createAppIn(token, { code: 'fgj-items-' + randomUUID().slice(0, 8), name: 'FGJ Items' });
  const name = await addField(token, app.id, { code: 'name', name: 'Name', type: 'text' });
  const amount = await addField(token, app.id, { code: 'amount', name: 'Amount', type: 'number' });
  // CORE-B1: new apps start shared with the workspace; this suite crafts
  // ACLs from the pre-B1 restricted baseline, so the creator removes the
  // creation preset before the first publish.
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', {
    method: 'PUT', token: token, body: { app: [], record: [], field: [] },
  });
  await publish(token, app.id);
  const rows = [['alpha', '10'], ['beta', '20'], ['gamma', '20'], ['delta', '30']];
  const ids = [];
  for (const [n, a] of rows) {
    const record = await expectRequest(201, '/apps/' + app.id + '/records', {
      token, method: 'POST', body: { data: { [name.fieldId]: n, [amount.fieldId]: a } },
    });
    ids.push(record.id);
  }
  return { app, name, amount, ids };
}

const search = (token, appId, groups, extra = {}) =>
  request('/apps/' + appId + '/records/condition-search', { token, method: 'POST', body: { groups, ...extra } });

test('FGJ-01 (O3): single-group search equals the same view; OR groups union; cursor pages', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const { app, name, amount, ids } = await fixtureApp(token);
  const conditions = [{ fieldId: amount.fieldId, operator: 'eq', value: '20' }];
  const found = await expectRequest(201, '/apps/' + app.id + '/records/condition-search', {
    token, method: 'POST', body: { groups: [{ conditions }] },
  });
  assert.deepEqual(found.items.map(({ id }) => id).sort(), [ids[1], ids[2]].sort());
  // Equivalence with a saved view carrying the same conditions.
  await expectRequest(201, '/apps/' + app.id + '/draft/views', {
    token, method: 'POST',
    body: { name: 'Amount 20', columns: [{ fieldId: name.fieldId, width: 160 }], conditions },
  });
  await publish(token, app.id);
  const detail = await expectRequest(200, '/apps/' + app.id, { token });
  const view = (detail.views ?? []).find((entry) => entry.name === 'Amount 20');
  assert.ok(view, 'the saved view exists');
  const viaView = await expectRequest(200, '/apps/' + app.id + '/records?view=' + view.id, { token });
  assert.deepEqual(viaView.items.map(({ id }) => id).sort(), found.items.map(({ id }) => id).sort());
  // OR of two groups = union.
  const union = await expectRequest(201, '/apps/' + app.id + '/records/condition-search', {
    token, method: 'POST',
    body: { groups: [
      { conditions: [{ fieldId: name.fieldId, operator: 'eq', value: 'alpha' }] },
      { conditions: [{ fieldId: amount.fieldId, operator: 'eq', value: '30' }] },
    ] },
  });
  assert.deepEqual(union.items.map(({ id }) => id).sort(), [ids[0], ids[3]].sort());
  // Cursor pagination.
  const page1 = await expectRequest(201, '/apps/' + app.id + '/records/condition-search', {
    token, method: 'POST', body: { groups: [{ conditions: [{ fieldId: amount.fieldId, operator: 'nonempty' }] }], limit: 3 },
  });
  assert.equal(page1.items.length, 3);
  assert.ok(page1.nextCursor);
  const page2 = await expectRequest(201, '/apps/' + app.id + '/records/condition-search', {
    token, method: 'POST',
    body: { groups: [{ conditions: [{ fieldId: amount.fieldId, operator: 'nonempty' }] }], limit: 3, after: page1.nextCursor },
  });
  assert.equal(page2.items.length, 1);
  assert.equal(page2.nextCursor, null);
});

test('FGJ-02 (O3): invalid conditions are rejected; outsiders cannot search', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const outsider = await provision({ tenantId: owner.tenantId });
  const outsiderToken = await login(outsider);
  const { app, amount } = await fixtureApp(token);
  const badValue = await search(token, app.id, [{ conditions: [{ fieldId: amount.fieldId, operator: 'eq', value: 'not-a-number' }] }]);
  assert.equal(badValue.status, 400);
  const ghost = await search(token, app.id, [{ conditions: [{ fieldId: randomUUID(), operator: 'eq', value: '1' }] }]);
  assert.equal(ghost.status, 400);
  const denied = await search(outsiderToken, app.id, [{ conditions: [{ fieldId: amount.fieldId, operator: 'eq', value: '20' }] }]);
  assert.ok([403, 404].includes(denied.status), 'outsider search denied, got ' + denied.status);
});

test('FGJ-03 (A3): read-later marks persist, filter independently of read state, and are owner-only', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const member = await provision({ tenantId: owner.tenantId });
  const memberToken = await login(member);
  const app = await createAppIn(token, { code: 'fgj-note-' + randomUUID().slice(0, 8), name: 'FGJ Notes' });
  const title = await addField(token, app.id, { code: 'title', name: 'Title', type: 'text' });
  const user = (identity) => ({ kind: 'user', id: identity.userId });
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', { token, method: 'PUT', body: {
    app: [...['view', 'create', 'edit', 'delete', 'import', 'export', 'manage'].map((action) => ({ action, subject: user(owner) })),
      { action: 'view', subject: user(member) }],
    record: [...['view', 'edit', 'delete'].map((action) => ({ action, subject: user(owner), conditions: [] })),
      { action: 'view', subject: user(member), conditions: [] }],
    field: [],
  } });
  await publish(token, app.id);
  const rules = [{ id: randomUUID(), enabled: true, trigger: 'created',
    recipients: [{ kind: 'user', id: member.userId }], conditions: [], title: 'CREATED', body: 'a record was created' }];
  await expectRequest(200, '/apps/' + app.id + '/notification-rules', { token, method: 'PUT', body: { rules } });
  await publish(token, app.id);
  await expectRequest(201, '/apps/' + app.id + '/records', {
    token, method: 'POST', body: { data: { [title.fieldId]: 'hello' } },
  });
  await deliverNotifications(owner, false);
  const center = await expectRequest(200, '/notifications', { token: memberToken });
  const notice = center.items.find((item) => item.title === 'CREATED');
  assert.ok(notice, 'the member received the creation notification');
  assert.equal(notice.readLaterAt, null);
  const marked = await expectRequest(201, '/notifications/' + notice.id + '/read-later', {
    token: memberToken, method: 'POST', body: { later: true },
  });
  assert.deepEqual(marked, { readLater: true });
  const laterList = await expectRequest(200, '/notifications?read=later', { token: memberToken });
  assert.ok(laterList.items.some((item) => item.id === notice.id && item.readLaterAt));
  const unreadList = await expectRequest(200, '/notifications?read=unread', { token: memberToken });
  assert.ok(unreadList.items.some((item) => item.id === notice.id), 'read-later is independent of read state');
  const foreign = await request('/notifications/' + notice.id + '/read-later', {
    token, method: 'POST', body: { later: false },
  });
  assert.equal(foreign.status, 404);
  const unmarked = await expectRequest(201, '/notifications/' + notice.id + '/read-later', {
    token: memberToken, method: 'POST', body: { later: false },
  });
  assert.deepEqual(unmarked, { readLater: false });
  const laterAfter = await expectRequest(200, '/notifications?read=later', { token: memberToken });
  assert.ok(!laterAfter.items.some((item) => item.id === notice.id));
});

test('FGJ-04 (L7): desktop notification preference defaults off and round-trips', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const before = await expectRequest(200, '/notification-preferences', { token });
  assert.equal(before.desktopEnabled, false);
  const saved = await expectRequest(200, '/notification-preferences', {
    token, method: 'PUT',
    body: { emailEnabled: before.emailEnabled, emailScope: before.emailScope, emailFormat: before.emailFormat, desktopEnabled: true },
  });
  assert.equal(saved.desktopEnabled, true);
  const after = await expectRequest(200, '/notification-preferences', { token });
  assert.equal(after.desktopEnabled, true);
  // Backward compatibility: omitting desktopEnabled preserves the stored
  // value (existing clients predate the field); the original email fields
  // remain required.
  const preserved = await expectRequest(200, '/notification-preferences', {
    token, method: 'PUT',
    body: { emailEnabled: true, emailScope: 'all', emailFormat: 'text' },
  });
  assert.equal(preserved.desktopEnabled, true);
  const incomplete = await request('/notification-preferences', {
    token, method: 'PUT',
    body: { emailEnabled: true, emailScope: 'all', desktopEnabled: false },
  });
  assert.equal(incomplete.status, 400);
});

test('FGJ-05 (T9): usage figures reconcile with direct SQL; non-admins are denied', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const member = await provision({ tenantId: owner.tenantId });
  const memberToken = await login(member);
  const { app, ids } = await fixtureApp(token);
  const usage = await expectRequest(200, '/tenant/usage', { token });
  assert.ok(usage.generatedAt);
  const [recordCount] = await sql(
    'SELECT count(*)::int AS n FROM records WHERE tenant_id = $1 AND deleted_at IS NULL', [owner.tenantId]);
  assert.equal(usage.records.total, recordCount.n);
  const byApp = usage.records.byApp.find((row) => row.appId === app.id);
  assert.equal(byApp.count, ids.length);
  const [memberCount] = await sql('SELECT count(*)::int AS n FROM tenant_members WHERE tenant_id = $1', [owner.tenantId]);
  assert.equal(usage.members.total, memberCount.n);
  assert.equal(typeof usage.storageBytes.total, 'number');
  const denied = await request('/tenant/usage', { token: memberToken });
  assert.equal(denied.status, 403);
});

test('FGJ-06 (T10): admin inventory lists spaces and templates; non-admins are denied', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const member = await provision({ tenantId: owner.tenantId });
  const memberToken = await login(member);
  const space = await expectRequest(201, '/spaces', {
    token, method: 'POST', body: { name: 'FGJ Space', visibility: 'public' },
  });
  const { app } = await fixtureApp(token);
  await expectRequest(200, '/apps/' + app.id, { token }); // app exists outside the space; inventory is tenant-wide
  const created = await expectRequest(201, '/space-templates', {
    token, method: 'POST', body: { spaceId: space.id, name: 'FGJ Template' },
  });
  const inventory = await expectRequest(200, '/tenant/inventory', { token });
  const spaceRow = inventory.spaces.find((row) => row.id === space.id);
  assert.ok(spaceRow, 'space listed');
  assert.equal(spaceRow.state, 'active');
  const templateRow = inventory.templates.find((row) => row.id === created.template.id);
  assert.ok(templateRow, 'template listed');
  assert.equal(templateRow.appCount, 0);
  const denied = await request('/tenant/inventory', { token: memberToken });
  assert.equal(denied.status, 403);
});
