const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { resolve } = require('node:path');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, expectRequest, login, provision, publish, request } = require('./support.cjs');

async function withSql(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function setup() {
  const admin = await provision({ isAdmin: true });
  const owner = await provision({ tenantId: admin.tenantId });
  return {
    admin, owner,
    adminToken: await login(admin), ownerToken: await login(owner),
  };
}

async function createSpace(token, name) {
  return expectRequest(201, '/spaces', { method: 'POST', token, body: { name, visibility: 'members-only' } });
}

test('R6C-A1 elevation carries provenance + ~24h expiry and grants access', async () => {
  const ctx = await setup();
  const space = await createSpace(ctx.ownerToken, 'r6c-elevate');
  // Tenant admin is not a space member: metadata is visible, entry is not.
  const denied = await expectRequest(200, '/spaces/' + space.id, { token: ctx.adminToken });
  assert.equal(denied.access.canEnter, false);
  const before = Date.now();
  const result = await expectRequest(201, '/spaces/' + space.id + '/elevate', {
    method: 'POST', token: ctx.adminToken, body: {},
  });
  assert.equal(result.elevated, true);
  const expiresMs = new Date(result.expiresAt).getTime();
  assert.ok(expiresMs > before + 23 * 3600_000 && expiresMs < Date.now() + 25 * 3600_000,
    'expiry is about 24h out: ' + result.expiresAt);
  const entered = await expectRequest(200, '/spaces/' + space.id, { token: ctx.adminToken });
  assert.equal(entered.access.canEnter, true);
  await withSql(async (db) => {
    const row = (await db.query(
      'SELECT via_elevation, elevation_expires_at FROM space_members WHERE tenant_id=$1 AND space_id=$2 AND subject_id=$3',
      [ctx.admin.tenantId, space.id, ctx.admin.userId])).rows[0];
    assert.equal(row.via_elevation, true);
    assert.ok(new Date(row.elevation_expires_at).getTime() > Date.now());
  });
});

test('R6C-A2 expired elevation stops matching at once; the worker sweep removes it and audits the expiry', { timeout: 300000 }, async () => {
  const ctx = await setup();
  const space = await createSpace(ctx.ownerToken, 'r6c-expire');
  await expectRequest(201, '/spaces/' + space.id + '/elevate', {
    method: 'POST', token: ctx.adminToken, body: {},
  });
  assert.equal((await expectRequest(200, '/spaces/' + space.id, { token: ctx.adminToken })).access.canEnter, true);
  await withSql((db) => db.query(
    "UPDATE space_members SET elevation_expires_at = now() - interval '1 minute' WHERE tenant_id=$1 AND space_id=$2 AND subject_id=$3",
    [ctx.admin.tenantId, space.id, ctx.admin.userId]));
  // Both the SQL boundary and the JS matcher treat it as expired immediately.
  assert.equal((await expectRequest(200, '/spaces/' + space.id, { token: ctx.adminToken })).access.canEnter, false);
  // The maintenance worker sweeps the row and writes the expiry audit event.
  const code = await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['apps/api/dist/worker.js', '--once'], {
      cwd: resolve(__dirname, '../../..'), env: process.env, stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('close', resolvePromise);
  });
  assert.equal(code, 0);
  await withSql(async (db) => {
    const rows = (await db.query(
      'SELECT 1 FROM space_members WHERE tenant_id=$1 AND space_id=$2 AND subject_id=$3',
      [ctx.admin.tenantId, space.id, ctx.admin.userId])).rows;
    assert.equal(rows.length, 0);
    const audit = (await db.query(
      "SELECT 1 FROM space_audit_events WHERE tenant_id=$1 AND space_id=$2 AND action='space.elevate.expire'",
      [ctx.admin.tenantId, space.id])).rows;
    assert.equal(audit.length, 1);
  });
});

test('R6C-A3 revoke removes only elevation rows, never a regular membership', async () => {
  const ctx = await setup();
  const space = await createSpace(ctx.ownerToken, 'r6c-revoke-scope');
  await expectRequest(201, '/spaces/' + space.id + '/members', {
    method: 'POST', token: ctx.ownerToken,
    body: { subjectKind: 'user', subjectId: ctx.admin.userId, role: 'member' },
  });
  const notElevated = await expectRequest(200, '/spaces/' + space.id + '/elevate', {
    method: 'DELETE', token: ctx.adminToken,
  });
  assert.equal(notElevated.revoked, false);
  // The regular membership survived the revoke call.
  assert.equal((await expectRequest(200, '/spaces/' + space.id, { token: ctx.adminToken })).access.canEnter, true);
  // And a real elevation revokes cleanly.
  const space2 = await createSpace(ctx.ownerToken, 'r6c-revoke-real');
  await expectRequest(201, '/spaces/' + space2.id + '/elevate', {
    method: 'POST', token: ctx.adminToken, body: {},
  });
  const revoked = await expectRequest(200, '/spaces/' + space2.id + '/elevate', {
    method: 'DELETE', token: ctx.adminToken,
  });
  assert.equal(revoked.revoked, true);
  assert.equal((await expectRequest(200, '/spaces/' + space2.id, { token: ctx.adminToken })).access.canEnter, false);
});

test('R6C-A5 re-elevation after expiry renews the unswept row atomically (GPT R6C P1-01)', async () => {
  const ctx = await setup();
  const space = await createSpace(ctx.ownerToken, 'r6c-reelevate');
  await expectRequest(201, '/spaces/' + space.id + '/elevate', {
    method: 'POST', token: ctx.adminToken, body: {},
  });
  await withSql((db) => db.query(
    "UPDATE space_members SET elevation_expires_at = now() - interval '1 minute' WHERE tenant_id=$1 AND space_id=$2 AND subject_id=$3",
    [ctx.admin.tenantId, space.id, ctx.admin.userId]));
  assert.equal((await expectRequest(200, '/spaces/' + space.id, { token: ctx.adminToken })).access.canEnter, false);
  // The expired row is still in place (no sweep ran): re-elevation must
  // renew it instead of colliding with the primary key.
  const renewed = await expectRequest(201, '/spaces/' + space.id + '/elevate', {
    method: 'POST', token: ctx.adminToken, body: {},
  });
  assert.equal(renewed.elevated, true);
  assert.ok(new Date(renewed.expiresAt).getTime() > Date.now() + 23 * 3600_000,
    'renewed expiry is about 24h out: ' + renewed.expiresAt);
  assert.equal((await expectRequest(200, '/spaces/' + space.id, { token: ctx.adminToken })).access.canEnter, true);
  await withSql(async (db) => {
    const rows = (await db.query(
      'SELECT via_elevation, elevation_expires_at FROM space_members WHERE tenant_id=$1 AND space_id=$2 AND subject_id=$3',
      [ctx.admin.tenantId, space.id, ctx.admin.userId])).rows;
    assert.equal(rows.length, 1, 'still exactly one membership row');
    assert.equal(rows[0].via_elevation, true);
    assert.ok(new Date(rows[0].elevation_expires_at).getTime() > Date.now());
  });
});

test('R6C-A6 elevation converted to a formal membership clears provenance + expiry and survives the sweep (GPT R6C P1-01)', { timeout: 300000 }, async () => {
  const ctx = await setup();
  const space = await createSpace(ctx.ownerToken, 'r6c-convert');
  await expectRequest(201, '/spaces/' + space.id + '/elevate', {
    method: 'POST', token: ctx.adminToken, body: {},
  });
  // The space owner formally grants membership to the elevated admin.
  await expectRequest(201, '/spaces/' + space.id + '/members', {
    method: 'POST', token: ctx.ownerToken,
    body: { subjectKind: 'user', subjectId: ctx.admin.userId, role: 'member' },
  });
  await withSql(async (db) => {
    const row = (await db.query(
      'SELECT via_elevation, elevation_expires_at FROM space_members WHERE tenant_id=$1 AND space_id=$2 AND subject_id=$3',
      [ctx.admin.tenantId, space.id, ctx.admin.userId])).rows[0];
    assert.equal(row.via_elevation, false, 'provenance cleared on conversion');
    assert.equal(row.elevation_expires_at, null, 'expiry cleared on conversion');
  });
  // The worker sweep must not remove the converted membership.
  const code = await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['apps/api/dist/worker.js', '--once'], {
      cwd: resolve(__dirname, '../../..'), env: process.env, stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('close', resolvePromise);
  });
  assert.equal(code, 0);
  assert.equal((await expectRequest(200, '/spaces/' + space.id, { token: ctx.adminToken })).access.canEnter, true);
});

/** Builds an org chain of `edges` parent links; returns root + leaf ids. */
async function orgChain(db, tenantId, edges) {
  const ids = [];
  let parent = null;
  for (let i = 0; i <= edges; i++) {
    const id = (await db.query(
      'INSERT INTO organizations (tenant_id, name, parent_id) VALUES ($1,$2,$3) RETURNING id',
      [tenantId, 'org-' + i, parent])).rows[0].id;
    ids.push(id);
    parent = id;
  }
  return { root: ids[0], leaf: ids[ids.length - 1] };
}

async function orgSpaceScenario(edges) {
  const ctx = await setup();
  const member = await provision({ tenantId: ctx.admin.tenantId });
  const memberToken = await login(member);
  const { root, leaf } = await withSql((db) => orgChain(db, ctx.admin.tenantId, edges));
  await withSql((db) => db.query(
    'UPDATE tenant_members SET organization_id=$1 WHERE tenant_id=$2 AND user_id=$3',
    [leaf, ctx.admin.tenantId, member.userId]));
  const space = await createSpace(ctx.ownerToken, 'r6c-org-' + edges);
  await expectRequest(201, '/spaces/' + space.id + '/members', {
    method: 'POST', token: ctx.ownerToken,
    body: { subjectKind: 'organization', subjectId: root, role: 'member', includeDescendants: true },
  });
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token: ctx.ownerToken, body: { code: 'r6c-org-' + edges, name: 'OrgApp', spaceId: space.id, acceptRestrictedSpacePlacement: true },
  });
  const field = await addField(ctx.ownerToken, app.id, 'title', 'text');
  await publish(ctx.ownerToken, app.id);
  await expectRequest(201, '/apps/' + app.id + '/records', {
    method: 'POST', token: ctx.ownerToken, body: { data: { [field.fieldId]: 'x' } },
  });
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', {
    method: 'PUT', token: ctx.ownerToken,
    body: {
      app: [{ action: 'view', subject: { kind: 'user', id: member.userId } }],
      record: [{ action: 'view', subject: { kind: 'user', id: member.userId }, conditions: [] }],
      field: [],
    },
  });
  await publish(ctx.ownerToken, app.id);
  return { memberToken, app };
}

test('R6C-A4 organization recursion cap is 32 hops on both engines: 32 edges visible, 33 edges cut', { timeout: 180000 }, async () => {
  const visible = await orgSpaceScenario(32);
  await expectRequest(200, '/apps/' + visible.app.id + '/records', { token: visible.memberToken });
  const cut = await orgSpaceScenario(33);
  await expectRequest(404, '/apps/' + cut.app.id + '/records', { token: cut.memberToken });
});
