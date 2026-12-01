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
  const outsider = await provision({ tenantId: admin.tenantId });
  return {
    admin, member, outsider,
    adminToken: await login(admin), memberToken: await login(member),
    outsiderToken: await login(outsider),
  };
}

async function makeApp(token, code) {
  return req(201, 'POST', '/apps', { token, body: { code, name: 'App ' + code } });
}

async function addField(token, appId, body) {
  return req(201, 'POST', '/apps/' + appId + '/fields', { token, body });
}

async function createRecord(token, appId, data) {
  return req(201, 'POST', '/apps/' + appId + '/records', { token, body: { data } });
}

async function sync(token) {
  return req(200, 'POST', '/search/admin/sync', { token, body: {} });
}

async function gsearch(token, params) {
  const query = new URLSearchParams(params).toString();
  return req(200, 'GET', '/search/global?' + query, { token });
}

async function tasks(token) {
  const body = await req(200, 'GET', '/search/admin/reprojection-tasks', { token });
  return body.tasks;
}

async function grantView(token, appId, userIds) {
  const app = userIds.map((id) => ({ action: 'view', subject: { kind: 'user', id } }));
  const record = userIds.map((id) => ({ action: 'view', subject: { kind: 'user', id }, conditions: [] }));
  await req(200, 'PUT', '/apps/' + appId + '/draft/acl', { token, body: { app, record, field: [] } });
  await publish(token, appId);
}

test('O4-01 number precision, date and url projection', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'o4-scalars');
  const num = await addField(ctx.adminToken, app.id, { name: 'Amount', code: 'amount', type: 'number' });
  const date = await addField(ctx.adminToken, app.id, { name: 'Day', code: 'day', type: 'date' });
  const url = await addField(ctx.adminToken, app.id, { name: 'Site', code: 'site', type: 'url' });
  await publish(ctx.adminToken, app.id);
  await createRecord(ctx.adminToken, app.id, {
    [num.fieldId]: '9007199254740993',
    [date.fieldId]: '2026-12-02',
    [url.fieldId]: 'https://example.com/catalog/item',
  });
  await sync(ctx.adminToken);
  // 2^53+1 survives exactly: projection never passes through a float.
  assert.equal((await gsearch(ctx.adminToken, { q: '9007199254740993', appId: app.id })).count, '1');
  assert.equal((await gsearch(ctx.adminToken, { q: '9007199254740992', appId: app.id })).count, '0');
  assert.equal((await gsearch(ctx.adminToken, { q: '2026-12-02', appId: app.id })).count, '1');
  assert.equal((await gsearch(ctx.adminToken, { q: 'example.com', appId: app.id })).count, '1');
});

test('O4-02 datetime projects in the tenant time zone form', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'o4-datetime');
  const at = await addField(ctx.adminToken, app.id, { name: 'At', code: 'at', type: 'datetime' });
  await publish(ctx.adminToken, app.id);
  // 13:00 at +09:00 (the tenant zone) is 04:00 UTC.
  await createRecord(ctx.adminToken, app.id, { [at.fieldId]: '2026-12-02T13:00:00+09:00' });
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: '2026-12-02T13:00:00', appId: app.id })).count, '1');
  assert.equal((await gsearch(ctx.adminToken, { q: '2026-12-02T04:00:00', appId: app.id })).count, '0');
});

test('O4-03 radio projects the current label; a rename reprojects via a tracked task', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'o4-radio');
  const plan = await addField(ctx.adminToken, app.id, {
    name: 'Plan', code: 'plan', type: 'radio',
    options: [{ value: 'a', label: 'Alpha Plan', disabled: false }],
  });
  await publish(ctx.adminToken, app.id);
  await createRecord(ctx.adminToken, app.id, { [plan.fieldId]: 'a' });
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: 'Alpha', appId: app.id })).count, '1');

  await req(200, 'PATCH', '/apps/' + app.id + '/draft/fields/' + plan.fieldId, {
    token: ctx.adminToken,
    body: { options: [{ value: 'a', label: 'Beta Plan', disabled: false }] },
  });
  await publish(ctx.adminToken, app.id);
  const pending = (await tasks(ctx.adminToken)).find((task) => task.appId === app.id);
  assert.ok(pending, 'a reprojection task is recorded');
  assert.equal(pending.reason, 'schema-publish');
  assert.equal(pending.status, 'PENDING', 'not complete before the indexer applies it');

  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: 'Beta', appId: app.id })).count, '1');
  assert.equal((await gsearch(ctx.adminToken, { q: 'Alpha', appId: app.id })).count, '0');
  const done = (await tasks(ctx.adminToken)).find((task) => task.id === pending.id);
  assert.equal(done.status, 'DONE');
  assert.ok(done.completedAt);
});

test('O4-04 checkbox projects one segment per option; cross-value queries miss', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'o4-check');
  const tags = await addField(ctx.adminToken, app.id, {
    name: 'Tags', code: 'tags', type: 'checkbox',
    options: [
      { value: 'r', label: 'Red', disabled: false },
      { value: 'b', label: 'Blue', disabled: false },
    ],
  });
  await publish(ctx.adminToken, app.id);
  await createRecord(ctx.adminToken, app.id, { [tags.fieldId]: JSON.stringify(['r', 'b']) });
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: 'Red', appId: app.id })).count, '1');
  assert.equal((await gsearch(ctx.adminToken, { q: 'Blue', appId: app.id })).count, '1');
  // Segments are never joined: a query spanning two values cannot hit.
  assert.equal((await gsearch(ctx.adminToken, { q: 'RedBlue', appId: app.id })).count, '0');

  // Deactivating an option does not remove its label from the index.
  await req(200, 'PATCH', '/apps/' + app.id + '/draft/fields/' + tags.fieldId, {
    token: ctx.adminToken,
    body: {
      options: [
        { value: 'r', label: 'Red', disabled: true },
        { value: 'b', label: 'Blue', disabled: false },
      ],
    },
  });
  await publish(ctx.adminToken, app.id);
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: 'Red', appId: app.id })).count, '1');
});

test('O4-05 directory names project; a user rename reprojects and flips hits', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'o4-directory');
  const owner = await addField(ctx.adminToken, app.id, { name: 'Owner', code: 'owner', type: 'user' });
  const orgField = await addField(ctx.adminToken, app.id, { name: 'Org', code: 'org', type: 'organization' });
  const groupField = await addField(ctx.adminToken, app.id, { name: 'Group', code: 'grp', type: 'group' });
  await publish(ctx.adminToken, app.id);
  const org = await req(201, 'POST', '/tenant/organizations', {
    token: ctx.adminToken, body: { name: 'Hoshizora Works', parentId: null },
  });
  const group = await req(201, 'POST', '/tenant/groups', {
    token: ctx.adminToken, body: { name: 'Night Shift' },
  });
  await req(200, 'PATCH', '/tenant/users/' + ctx.member.userId, {
    token: ctx.adminToken, body: { displayName: 'Kaito Mori' },
  });
  await createRecord(ctx.adminToken, app.id, {
    [owner.fieldId]: ctx.member.userId, [orgField.fieldId]: org.id, [groupField.fieldId]: group.id,
  });
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: 'Kaito Mori', appId: app.id })).count, '1');
  assert.equal((await gsearch(ctx.adminToken, { q: 'Hoshizora', appId: app.id })).count, '1');
  assert.equal((await gsearch(ctx.adminToken, { q: 'Night Shift', appId: app.id })).count, '1');

  await req(200, 'PATCH', '/tenant/users/' + ctx.member.userId, {
    token: ctx.adminToken, body: { displayName: 'Kaito Hara' },
  });
  // A second rename while the task is still PENDING raises the same
  // task's target instead of stacking a second live task; the final
  // directory state is what the reprojection projects.
  await req(200, 'PATCH', '/tenant/users/' + ctx.member.userId, {
    token: ctx.adminToken, body: { displayName: 'Kaito Sora' },
  });
  const liveForApp = (await tasks(ctx.adminToken))
    .filter((task) => task.appId === app.id && task.status === 'PENDING');
  assert.equal(liveForApp.length, 1, 'one live task per app');
  const pending = liveForApp[0];
  assert.ok(pending, 'directory rename records a task');
  assert.equal(pending.reason, 'directory-user');
  assert.equal(pending.status, 'PENDING');
  // Before the indexer runs, the old projection is still the truth.
  assert.equal((await gsearch(ctx.adminToken, { q: 'Kaito Mori', appId: app.id })).count, '1');
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: 'Kaito Sora', appId: app.id })).count, '1');
  assert.equal((await gsearch(ctx.adminToken, { q: 'Kaito Hara', appId: app.id })).count, '0');
  assert.equal((await gsearch(ctx.adminToken, { q: 'Kaito Mori', appId: app.id })).count, '0');
  const done = (await tasks(ctx.adminToken)).find((task) => task.id === pending.id);
  assert.equal(done.status, 'DONE');
});

test('O4-06 calculation snapshot projects and follows formula changes', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'o4-calc');
  const num = await addField(ctx.adminToken, app.id, { name: 'Base', code: 'base', type: 'number' });
  const calc = await addField(ctx.adminToken, app.id, {
    name: 'Total', code: 'total', type: 'calculation',
    formula: [
      { kind: 'field', fieldId: num.fieldId },
      { kind: 'number', value: '5' },
      { kind: 'operator', operator: '+' },
    ],
  });
  await publish(ctx.adminToken, app.id);
  await createRecord(ctx.adminToken, app.id, { [num.fieldId]: '10' });
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: '15', appId: app.id })).count, '1');

  await req(200, 'PATCH', '/apps/' + app.id + '/draft/fields/' + calc.fieldId, {
    token: ctx.adminToken,
    body: {
      formula: [
        { kind: 'field', fieldId: num.fieldId },
        { kind: 'number', value: '7' },
        { kind: 'operator', operator: '+' },
      ],
    },
  });
  await req(201, 'POST', '/apps/' + app.id + '/publish', {
    token: ctx.adminToken, body: { migration: { incompatible: 'reject' } },
  });
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: '17', appId: app.id })).count, '1');
  assert.equal((await gsearch(ctx.adminToken, { q: '15', appId: app.id })).count, '0');
});

test('O4-07 incremental indexing and a full rebuild project identical documents', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'o4-equiv');
  const num = await addField(ctx.adminToken, app.id, { name: 'Amount', code: 'amount', type: 'number' });
  const plan = await addField(ctx.adminToken, app.id, {
    name: 'Plan', code: 'plan', type: 'radio',
    options: [{ value: 'a', label: 'Alpha Plan', disabled: false }],
  });
  const tags = await addField(ctx.adminToken, app.id, {
    name: 'Tags', code: 'tags', type: 'multiselect',
    options: [
      { value: 'r', label: 'Red', disabled: false },
      { value: 'b', label: 'Blue', disabled: false },
    ],
  });
  await publish(ctx.adminToken, app.id);
  await createRecord(ctx.adminToken, app.id, {
    [num.fieldId]: '1234.50', [plan.fieldId]: 'a', [tags.fieldId]: JSON.stringify(['r', 'b']),
  });
  await createRecord(ctx.adminToken, app.id, { [num.fieldId]: '77', [plan.fieldId]: 'a', [tags.fieldId]: JSON.stringify(['b']) });
  await sync(ctx.adminToken);
  const dump = () => withSql(async (db) => {
    const { rows } = await db.query(
      `SELECT field_id, doc_key, text_normalized FROM search_documents
       WHERE tenant_id = $1 AND app_id = $2 AND source_kind = 'record'
       ORDER BY record_id, field_id, doc_key`,
      [ctx.admin.tenantId, app.id]);
    return rows;
  });
  const incremental = await dump();
  assert.ok(incremental.length >= 7, JSON.stringify(incremental));
  await req(200, 'POST', '/search/admin/rebuild', { token: ctx.adminToken, body: {} });
  await sync(ctx.adminToken);
  const rebuilt = await dump();
  assert.deepEqual(rebuilt, incremental);
});

test('O4-08 deleting a field hides its stale documents at query time', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'o4-stale');
  const name = await addField(ctx.adminToken, app.id, {
    name: 'Name', code: 'name', type: 'text', searchMode: 'name',
  });
  await publish(ctx.adminToken, app.id);
  await createRecord(ctx.adminToken, app.id, { [name.fieldId]: 'Zebra Unique' });
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: 'Zebra', appId: app.id })).count, '1');

  await req(200, 'DELETE', '/apps/' + app.id + '/draft/fields/' + name.fieldId, { token: ctx.adminToken });
  await req(201, 'POST', '/apps/' + app.id + '/publish', {
    token: ctx.adminToken, body: { migration: { incompatible: 'reject' } },
  });
  // The stale document is still stored, but the query-time source
  // recheck must not surface it.
  const staleRows = await withSql(async (db) => {
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM search_documents
       WHERE tenant_id = $1 AND app_id = $2 AND field_id = $3`,
      [ctx.admin.tenantId, app.id, name.fieldId]);
    return rows[0].n;
  });
  assert.ok(staleRows >= 1, 'precondition: stale document still stored');
  assert.equal((await gsearch(ctx.adminToken, { q: 'Zebra', appId: app.id })).count, '0');
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: 'Zebra', appId: app.id })).count, '0');
});

test('O4-09 searchMode is refused on non-text fields at definition save', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'o4-validation');
  const bad = await request('/apps/' + app.id + '/fields', {
    method: 'POST', token: ctx.adminToken,
    body: { name: 'Amount', code: 'amount', type: 'number', searchMode: 'name' },
  });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
  const good = await request('/apps/' + app.id + '/fields', {
    method: 'POST', token: ctx.adminToken,
    body: { name: 'Name', code: 'name', type: 'text', searchMode: 'name' },
  });
  assert.equal(good.status, 201, JSON.stringify(good.body));
});

test('O4-10 projected types stay behind the four-layer authorization', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'o4-perms');
  const num = await addField(ctx.adminToken, app.id, { name: 'Amount', code: 'amount', type: 'number' });
  const plan = await addField(ctx.adminToken, app.id, {
    name: 'Plan', code: 'plan', type: 'radio',
    options: [{ value: 'a', label: 'Secret Plan', disabled: false }],
  });
  await publish(ctx.adminToken, app.id);
  await createRecord(ctx.adminToken, app.id, { [num.fieldId]: '424242', [plan.fieldId]: 'a' });
  await grantView(ctx.adminToken, app.id, [ctx.member.userId]);
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.memberToken, { q: '424242', appId: app.id })).count, '1');
  assert.equal((await gsearch(ctx.memberToken, { q: 'Secret Plan', appId: app.id })).count, '1');
  assert.equal((await gsearch(ctx.outsiderToken, { q: '424242', appId: app.id })).count, '0');
  assert.equal((await gsearch(ctx.outsiderToken, { q: 'Secret Plan', appId: app.id })).count, '0');
});

test('O4-11 a deleted identity projects nothing after reprojection', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'o4-deleted-id');
  const owner = await addField(ctx.adminToken, app.id, { name: 'Owner', code: 'owner', type: 'user' });
  await publish(ctx.adminToken, app.id);
  await req(200, 'PATCH', '/tenant/users/' + ctx.member.userId, {
    token: ctx.adminToken, body: { displayName: 'Ghost Person' },
  });
  await createRecord(ctx.adminToken, app.id, { [owner.fieldId]: ctx.member.userId });
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: 'Ghost Person', appId: app.id })).count, '1');
  // Remove the identity row directly: the projector must resolve the
  // missing directory entry to no document at the next reprojection.
  await withSql(async (db) => {
    await db.query('DELETE FROM authentication.login_credentials WHERE tenant_id = $1 AND user_id = $2',
      [ctx.admin.tenantId, ctx.member.userId]);
    await db.query('DELETE FROM tenant_members WHERE tenant_id = $1 AND user_id = $2',
      [ctx.admin.tenantId, ctx.member.userId]);
    await db.query('DELETE FROM users WHERE tenant_id = $1 AND id = $2',
      [ctx.admin.tenantId, ctx.member.userId]);
  });
  await req(200, 'POST', '/search/admin/rebuild', { token: ctx.adminToken, body: {} });
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: 'Ghost Person', appId: app.id })).count, '0');
});

test('O4-12 a tenant time zone change reprojects datetimes to the new zone', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'o4-timezone');
  const at = await addField(ctx.adminToken, app.id, { name: 'At', code: 'at', type: 'datetime' });
  await publish(ctx.adminToken, app.id);
  await createRecord(ctx.adminToken, app.id, { [at.fieldId]: '2026-12-02T13:00:00+09:00' });
  await sync(ctx.adminToken);
  // Tenant starts in Asia/Tokyo: the local form is 13:00.
  assert.equal((await gsearch(ctx.adminToken, { q: '2026-12-02T13:00:00', appId: app.id })).count, '1');

  await req(200, 'PUT', '/tenant/settings', {
    token: ctx.adminToken,
    body: { allowAppCreation: true, passwordMinimum: 12, passwordComplexity: true, timeZone: 'UTC' },
  });
  const pending = (await tasks(ctx.adminToken)).find((task) => task.appId === app.id);
  assert.ok(pending, 'zone change records a reprojection task');
  assert.equal(pending.reason, 'tenant-timezone');
  assert.equal(pending.status, 'PENDING');

  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: '2026-12-02T04:00:00', appId: app.id })).count, '1');
  assert.equal((await gsearch(ctx.adminToken, { q: '2026-12-02T13:00:00', appId: app.id })).count, '0');
  const done = (await tasks(ctx.adminToken)).find((task) => task.id === pending.id);
  assert.equal(done.status, 'DONE');
  // A full rebuild renders the same zone form: incremental == rebuild.
  await req(200, 'POST', '/search/admin/rebuild', { token: ctx.adminToken, body: {} });
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: '2026-12-02T04:00:00', appId: app.id })).count, '1');
  assert.equal((await gsearch(ctx.adminToken, { q: '2026-12-02T13:00:00', appId: app.id })).count, '0');
});
