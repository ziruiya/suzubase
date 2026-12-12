// BATCH3-C X-W1: portal display targets, announcement kind (Todo),
// space categories. Portal-surface filtering only; the item surfaces
// themselves are untouched.
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

async function db(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function setup() {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const member = await provision({ tenantId: admin.tenantId });
  const memberToken = await login(member);
  return { admin, adminToken, member, memberToken };
}

test('B3C W1-01 announcements: kind defaults to announcement, todo is stored and returned', async () => {
  const { adminToken } = await setup();
  const plain = await expectRequest(201, '/announcements', {
    method: 'POST', token: adminToken, body: { title: 'Plain news', body: 'hello' },
  });
  assert.equal(plain.kind, 'announcement');
  const todo = await expectRequest(201, '/announcements', {
    method: 'POST', token: adminToken, body: { title: 'Renew the contract', body: 'due friday', kind: 'todo' },
  });
  assert.equal(todo.kind, 'todo');
  const feed = await expectRequest(200, '/announcements', { token: adminToken });
  assert.equal(feed.find((item) => item.id === todo.id)?.kind, 'todo');
  await expectRequest(400, '/announcements', {
    method: 'POST', token: adminToken, body: { title: 'Bad', body: 'x', kind: 'memo' },
  });
});

test('B3C W1-02 display targets: user targeting hides an announcement from members, admin keeps full view', async () => {
  const { admin, adminToken, memberToken } = await setup();
  const open = await expectRequest(201, '/announcements', {
    method: 'POST', token: adminToken, body: { title: 'Open news', body: 'for all' },
  });
  const closed = await expectRequest(201, '/announcements', {
    method: 'POST', token: adminToken, body: { title: 'Admins only', body: 'secret' },
  });
  const saved = await expectRequest(200, '/portal-display-targets', {
    method: 'PUT', token: adminToken,
    body: {
      itemKind: 'announcement', itemId: closed.id,
      targets: [{ principalKind: 'user', principalId: admin.userId, includeDescendants: true }],
    },
  });
  assert.equal(saved.targets.length, 1);
  const memberFeed = await expectRequest(200, '/announcements', { token: memberToken });
  assert.ok(memberFeed.some((item) => item.id === open.id), 'untargeted announcement stays visible');
  assert.ok(!memberFeed.some((item) => item.id === closed.id), 'targeted announcement is hidden from the member');
  const adminFeed = await expectRequest(200, '/announcements', { token: adminToken });
  assert.ok(adminFeed.some((item) => item.id === closed.id), 'tenant admin bypass keeps the management view');
  // Clearing the audience re-opens the item to everyone.
  await expectRequest(200, '/portal-display-targets', {
    method: 'PUT', token: adminToken,
    body: { itemKind: 'announcement', itemId: closed.id, targets: [] },
  });
  const reopened = await expectRequest(200, '/announcements', { token: memberToken });
  assert.ok(reopened.some((item) => item.id === closed.id));
  // The change is audited.
  const audit = await db((client) => client.query(
    "SELECT count(*)::int AS n FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'portal.display_target.update'",
    [admin.tenantId]));
  assert.ok(audit.rows[0].n >= 2, 'display target updates are audited');
});

test('B3C W1-03 display targets: group and organization matching incl. descendants', async () => {
  const { admin, adminToken, member, memberToken } = await setup();
  const note = await expectRequest(201, '/announcements', {
    method: 'POST', token: adminToken, body: { title: 'Scoped news', body: 'scoped' },
  });
  const ids = await db(async (client) => {
    const group = await client.query(
      'INSERT INTO member_groups (tenant_id, name) VALUES ($1, $2) RETURNING id', [admin.tenantId, 'Scoped group']);
    const parent = await client.query(
      'INSERT INTO organizations (tenant_id, name) VALUES ($1, $2) RETURNING id', [admin.tenantId, 'Parent org']);
    const child = await client.query(
      'INSERT INTO organizations (tenant_id, name, parent_id) VALUES ($1, $2, $3) RETURNING id',
      [admin.tenantId, 'Child org', parent.rows[0].id]);
    return { groupId: group.rows[0].id, parentId: parent.rows[0].id, childId: child.rows[0].id };
  });
  const putTargets = (targets) => expectRequest(200, '/portal-display-targets', {
    method: 'PUT', token: adminToken, body: { itemKind: 'announcement', itemId: note.id, targets },
  });
  const memberSees = async () => {
    const feed = await expectRequest(200, '/announcements', { token: memberToken });
    return feed.some((item) => item.id === note.id);
  };
  // Group target: not a member yet -> hidden; join -> visible.
  await putTargets([{ principalKind: 'group', principalId: ids.groupId, includeDescendants: true }]);
  assert.equal(await memberSees(), false);
  await db((client) => client.query(
    'INSERT INTO group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)',
    [admin.tenantId, ids.groupId, member.userId]));
  assert.equal(await memberSees(), true);
  // Organization target without descendants: member has no org -> hidden.
  await putTargets([{ principalKind: 'organization', principalId: ids.parentId, includeDescendants: false }]);
  assert.equal(await memberSees(), false);
  // Member in the child org: includeDescendants=false still hidden,
  // includeDescendants=true visible (ancestor match).
  await db((client) => client.query(
    'UPDATE tenant_members SET organization_id = $1 WHERE tenant_id = $2 AND user_id = $3',
    [ids.childId, admin.tenantId, member.userId]));
  assert.equal(await memberSees(), false);
  await putTargets([{ principalKind: 'organization', principalId: ids.parentId, includeDescendants: true }]);
  assert.equal(await memberSees(), true);
});

test('B3C W1-04 display targets: admin-only surface and validation', async () => {
  const { adminToken, memberToken } = await setup();
  const note = await expectRequest(201, '/announcements', {
    method: 'POST', token: adminToken, body: { title: 'Guarded', body: 'x' },
  });
  await expectRequest(403, '/portal-display-targets', { token: memberToken });
  await expectRequest(403, '/portal-display-targets', {
    method: 'PUT', token: memberToken,
    body: { itemKind: 'announcement', itemId: note.id, targets: [] },
  });
  // Unknown item -> 404; unknown principal -> 422.
  await expectRequest(404, '/portal-display-targets', {
    method: 'PUT', token: adminToken,
    body: { itemKind: 'announcement', itemId: '00000000-0000-4000-8000-000000000000', targets: [] },
  });
  await expectRequest(422, '/portal-display-targets', {
    method: 'PUT', token: adminToken,
    body: {
      itemKind: 'announcement', itemId: note.id,
      targets: [{ principalKind: 'user', principalId: '00000000-0000-4000-8000-000000000000', includeDescendants: true }],
    },
  });
  const overview = await expectRequest(200, '/portal-display-targets', { token: adminToken });
  assert.ok(overview.announcements.some((item) => item.id === note.id && Array.isArray(item.targets)));
});

test('B3C W1-05 spaces: category round-trips through create/patch/list', async () => {
  const { adminToken } = await setup();
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token: adminToken, body: { name: 'Categorized', visibility: 'public', category: 'Sales' },
  });
  assert.equal(space.category, 'Sales');
  const patched = await expectRequest(200, '/spaces/' + space.id, {
    method: 'PATCH', token: adminToken, body: { category: 'Support' },
  });
  assert.equal(patched.category, 'Support');
  const listed = await expectRequest(200, '/spaces', { token: adminToken });
  assert.equal(listed.find((entry) => entry.id === space.id)?.category, 'Support');
  const cleared = await expectRequest(200, '/spaces/' + space.id, {
    method: 'PATCH', token: adminToken, body: { category: null },
  });
  assert.equal(cleared.category, null);
});

async function widgetInstanceId(token, typeId) {
  const view = await expectRequest(200, '/portals/home', { token });
  const widget = view.pages.flatMap((page) => page.widgets).find((entry) => entry.typeId === typeId);
  assert.ok(widget, `home portal carries a ${typeId} widget`);
  return { portalId: view.portal.id, instanceId: widget.instanceId };
}

async function widgetData(token, portalId, instanceId) {
  return expectRequest(201, `/portals/${portalId}/widgets/${instanceId}/data`, {
    method: 'POST', token, body: { source: 'published' },
  });
}

test('B3C W1-06 widgets: app-grid and space-list filter targeted items for members only on the portal surface', async () => {
  const { admin, adminToken, member, memberToken } = await setup();
  const app = await createApp(adminToken, 'w1grid');
  await addField(adminToken, app.id, 'title', 'text');
  await publish(adminToken, app.id);
  // Grant the member plain app view access (portal ACL untouched).
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', {
    method: 'PUT', token: adminToken,
    body: {
      app: [{ action: 'view', subject: { kind: 'user', id: member.userId } }],
      record: [{ action: 'view', subject: { kind: 'user', id: member.userId }, conditions: [] }],
      field: [],
    },
  });
  await publish(adminToken, app.id);
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token: adminToken, body: { name: 'Portal space', visibility: 'public' },
  });

  const grid = await widgetInstanceId(memberToken, 'app-grid');
  const before = await widgetData(memberToken, grid.portalId, grid.instanceId);
  assert.ok(before.data.some((entry) => entry.id === app.id), 'member sees the app in the grid before targeting');
  const list = await widgetInstanceId(memberToken, 'space-list');
  const listBefore = await widgetData(memberToken, list.portalId, list.instanceId);
  assert.ok(listBefore.data.some((entry) => entry.id === space.id), 'member sees the space in the list before targeting');

  await expectRequest(200, '/portal-display-targets', {
    method: 'PUT', token: adminToken,
    body: {
      itemKind: 'app', itemId: app.id,
      targets: [{ principalKind: 'user', principalId: admin.userId, includeDescendants: true }],
    },
  });
  await expectRequest(200, '/portal-display-targets', {
    method: 'PUT', token: adminToken,
    body: {
      itemKind: 'space', itemId: space.id,
      targets: [{ principalKind: 'user', principalId: admin.userId, includeDescendants: true }],
    },
  });
  const after = await widgetData(memberToken, grid.portalId, grid.instanceId);
  assert.ok(!after.data.some((entry) => entry.id === app.id), 'targeted app leaves the member grid');
  const listAfter = await widgetData(memberToken, list.portalId, list.instanceId);
  assert.ok(!listAfter.data.some((entry) => entry.id === space.id), 'targeted space leaves the member list');
  // The item surfaces themselves are NOT filtered: direct access stands.
  await expectRequest(200, '/apps/' + app.id, { token: memberToken });
  const spacesSurface = await expectRequest(200, '/spaces', { token: memberToken });
  assert.ok(spacesSurface.some((entry) => entry.id === space.id), 'spaces surface is untouched by portal targeting');
  // Admin grid still shows everything (management bypass).
  const adminGrid = await widgetData(adminToken, grid.portalId, grid.instanceId);
  assert.ok(adminGrid.data.some((entry) => entry.id === app.id));
});
