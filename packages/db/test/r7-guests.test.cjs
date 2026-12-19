const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

// R7 security sub-gate B: tenant guests, frozen spec
// suzubase-sgb-spec-final-freeze-20261201 (+ r1/r2 amendments: upload
// plan B, DB CHECK + triggers).

// Batch2-A X-S3: new-tenant member/guest policy minimum is 15 characters.
const GUEST_PASSWORD = 'Guest-Pass-12345';

async function withSql(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function createSpace(token, name, visibility = 'members-only') {
  return expectRequest(201, '/spaces', { method: 'POST', token, body: { name, visibility } });
}

async function setGuestAccess(token, spaceId, enabled) {
  return expectRequest(200, '/spaces/' + spaceId + '/guests/access', {
    method: 'PATCH', token, body: { enabled },
  });
}

async function invite(token, spaceId, email, status = 201) {
  return expectRequest(status, '/spaces/' + spaceId + '/guests/invitations', {
    method: 'POST', token, body: { email },
  });
}

async function accept(tokenValue, body = {}, status = 201) {
  return expectRequest(status, '/guest-invitations/accept', {
    method: 'POST', body: { token: tokenValue, displayName: 'Guest One', password: GUEST_PASSWORD, ...body },
  });
}

/** Full grant for a guest user on one app: app+record view/create/edit,
 *  field view/edit on the given fields. Mirrors the r3 ACL helper shape. */
async function grantGuest(token, appId, guestUserId, fieldIds) {
  const subject = { kind: 'user', id: guestUserId };
  await expectRequest(200, '/apps/' + appId + '/draft/acl', {
    method: 'PUT', token,
    body: {
      app: ['view', 'create', 'edit'].map((action) => ({ action, subject })),
      record: ['view', 'edit'].map((action) => ({ action, subject, conditions: [] })),
      field: fieldIds.flatMap((fieldId) => ['view', 'edit'].map((action) => ({ fieldId, action, subject }))),
    },
  });
  await publish(token, appId);
}

/**
 * World: tenant admin (owner) + one guest-enabled space + one app in it
 * (text + attachment fields, published) + one accepted guest.
 */
async function guestWorld({ grant = true } = {}) {
  const owner = await provision({ isAdmin: true });
  const ownerToken = await login(owner);
  const space = await createSpace(ownerToken, 'Guest space');
  await setGuestAccess(ownerToken, space.id, true);
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token: ownerToken,
    body: { code: 'guestapp', name: 'Guest app', spaceId: space.id, acceptRestrictedSpacePlacement: true },
  });
  // searchMode 'name' puts the field into the full-text projection
  // (r5-search setup口径); a plain text field is never indexed.
  const title = await expectRequest(201, '/apps/' + app.id + '/fields', {
    method: 'POST', token: ownerToken,
    body: { code: 'title', name: 'title', type: 'text', searchMode: 'name' },
  });
  const docs = await addField(ownerToken, app.id, 'docs', 'attachment');
  await publish(ownerToken, app.id);
  // verify_login requires a globally unique credential match: every world
  // needs its own guest email (same password is then unambiguous).
  const guestEmail = 'guest-' + randomUUID() + '@example.test';
  const invitation = await invite(ownerToken, space.id, guestEmail);
  const accepted = await accept(invitation.token);
  if (grant) await grantGuest(ownerToken, app.id, accepted.userId, [title.fieldId, docs.fieldId]);
  const guestToken = await login({ email: guestEmail, password: GUEST_PASSWORD });
  return {
    owner, ownerToken, space, app, title, docs, invitation, accepted,
    guestId: accepted.userId, guestToken, guestEmail,
  };
}

test('SG-B-01 invite -> accept -> login: guest identity, membership and space entry', async () => {
  const w = await guestWorld();
  await withSql(async (db) => {
    const member = (await db.query(
      'SELECT member_kind, is_admin, can_create_apps, organization_id FROM tenant_members WHERE tenant_id=$1 AND user_id=$2',
      [w.owner.tenantId, w.guestId])).rows[0];
    assert.equal(member.member_kind, 'guest');
    assert.equal(member.is_admin, false);
    assert.equal(member.can_create_apps, false);
    assert.equal(member.organization_id, null);
    const membership = (await db.query(
      'SELECT status FROM guest_memberships WHERE tenant_id=$1 AND space_id=$2 AND user_id=$3',
      [w.owner.tenantId, w.space.id, w.guestId])).rows[0];
    assert.equal(membership.status, 'active');
  });
  const spaces = await expectRequest(200, '/spaces', { token: w.guestToken });
  const mine = spaces.find(({ id }) => id === w.space.id);
  assert.ok(mine, 'guest sees the invited space');
  assert.equal(mine.myRole, 'guest');
  const detail = await expectRequest(200, '/spaces/' + w.space.id, { token: w.guestToken });
  assert.equal(detail.access.canEnter, true);
  assert.equal(detail.access.canManageMetadata, false);
  // Profile works for guests (own-account surface).
  const profile = await expectRequest(200, '/auth/profile', { token: w.guestToken });
  assert.equal(profile.email, w.guestEmail);
  assert.equal(profile.guest, true);
});

test('SG-B-02 boundary: public space without guest access and spaceless apps are invisible', async () => {
  const w = await guestWorld();
  // A public space (guestAccess off) whose app explicitly grants the guest.
  const pub = await createSpace(w.ownerToken, 'Public space', 'public');
  const pubApp = await expectRequest(201, '/apps', {
    method: 'POST', token: w.ownerToken,
    body: { code: 'pubapp', name: 'Pub app', spaceId: pub.id },
  });
  const pubField = await addField(w.ownerToken, pubApp.id, 'title', 'text');
  await publish(w.ownerToken, pubApp.id);
  await grantGuest(w.ownerToken, pubApp.id, w.guestId, [pubField.fieldId]);
  // A spaceless app with a full grant.
  const freeApp = await createApp(w.ownerToken, 'freeapp');
  const freeField = await addField(w.ownerToken, freeApp.id, 'title', 'text');
  await publish(w.ownerToken, freeApp.id);
  await grantGuest(w.ownerToken, freeApp.id, w.guestId, [freeField.fieldId]);

  const spaces = await expectRequest(200, '/spaces', { token: w.guestToken });
  assert.equal(spaces.some(({ id }) => id === pub.id), false, 'public space not listed for guests');
  await expectRequest(404, '/apps/' + pubApp.id + '/records', { token: w.guestToken });
  await expectRequest(404, '/apps/' + freeApp.id + '/records', { token: w.guestToken });
});

test('SG-B-03 guestAccess switch off defeats an active membership at once', async () => {
  const w = await guestWorld();
  await expectRequest(200, '/apps/' + w.app.id + '/records', { token: w.guestToken });
  await setGuestAccess(w.ownerToken, w.space.id, false);
  const detail = await request('/spaces/' + w.space.id, { token: w.guestToken });
  assert.equal(detail.body.access?.canEnter ?? false, false);
  await expectRequest(404, '/apps/' + w.app.id + '/records', { token: w.guestToken });
  await setGuestAccess(w.ownerToken, w.space.id, true);
  await expectRequest(200, '/apps/' + w.app.id + '/records', { token: w.guestToken });
});

test('SG-B-04 the App/Record/Field ACL still decides inside the boundary', async () => {
  const w = await guestWorld({ grant: false });
  await expectRequest(404, '/apps/' + w.app.id + '/records', { token: w.guestToken });
  await grantGuest(w.ownerToken, w.app.id, w.guestId, [w.title.fieldId, w.docs.fieldId]);
  await expectRequest(200, '/apps/' + w.app.id + '/records', { token: w.guestToken });
});

test('SG-B-05 record single CRUD works; single delete is ACL-gated, batch/recycle stay capability-denied', async () => {
  const w = await guestWorld();
  const created = await expectRequest(201, '/apps/' + w.app.id + '/records', {
    method: 'POST', token: w.guestToken, body: { data: { [w.title.fieldId]: 'guest row' } },
  });
  const list = await expectRequest(200, '/apps/' + w.app.id + '/records', { token: w.guestToken });
  assert.ok(list.items.some(({ id }) => id === created.id));
  const updated = await expectRequest(200, '/apps/' + w.app.id + '/records/' + created.id, {
    method: 'PUT', token: w.guestToken,
    body: { data: { [w.title.fieldId]: 'guest row v2' }, revision: created.revision },
  });
  assert.equal(updated.data[w.title.fieldId], 'guest row v2');
  // SGB-CODE-01: single delete passes the capability gate and is decided
  // by the ACL alone -- the world grant has no delete action, so this is
  // an authorization refusal (404, the app-scope convention)...
  await expectRequest(404, '/apps/' + w.app.id + '/records/' + created.id, {
    method: 'DELETE', token: w.guestToken, body: { revision: updated.revision },
  });
  // ...and with app+record delete granted, the same call succeeds.
  const guestSubject = { kind: 'user', id: w.guestId };
  await expectRequest(200, '/apps/' + w.app.id + '/draft/acl', {
    method: 'PUT', token: w.ownerToken,
    body: {
      app: ['view', 'create', 'edit', 'delete'].map((action) => ({ action, subject: guestSubject })),
      record: ['view', 'edit', 'delete'].map((action) => ({ action, subject: guestSubject, conditions: [] })),
      field: [w.title.fieldId, w.docs.fieldId].flatMap((fieldId) =>
        ['view', 'edit'].map((action) => ({ fieldId, action, subject: guestSubject }))),
    },
  });
  await publish(w.ownerToken, w.app.id);
  const deleted = await expectRequest(200, '/apps/' + w.app.id + '/records/' + created.id, {
    method: 'DELETE', token: w.guestToken, body: { revision: updated.revision },
  });
  const afterDelete = await expectRequest(200, '/apps/' + w.app.id + '/records', { token: w.guestToken });
  assert.ok(!afterDelete.items.some(({ id }) => id === created.id));
  // Restore stays capability-denied even with the delete grant.
  await expectRequest(403, '/apps/' + w.app.id + '/records/' + created.id + '/restore', {
    method: 'POST', token: w.guestToken, body: { revision: deleted.revision },
  });
  await expectRequest(403, '/apps/' + w.app.id + '/records/batch', {
    method: 'POST', token: w.guestToken, body: { items: [{ data: { [w.title.fieldId]: 'x' } }] },
  });
  await expectRequest(403, '/apps/' + w.app.id + '/records/recycle', { token: w.guestToken });
  await expectRequest(403, '/apps/' + w.app.id + '/records/' + created.id + '/history/export', { token: w.guestToken });
});

test('SG-B-06 capability default-deny across management surfaces', async () => {
  const w = await guestWorld();
  await expectRequest(403, '/tenant/directory', { token: w.guestToken });
  await expectRequest(403, '/apps', { method: 'POST', token: w.guestToken, body: { code: 'nope', name: 'Nope' } });
  await expectRequest(403, '/search/admin/status', { token: w.guestToken });
  await expectRequest(403, '/tenant/ip-policy', { token: w.guestToken });
  await expectRequest(403, '/spaces', { method: 'POST', token: w.guestToken, body: { name: 'Nope', visibility: 'public' } });
  await expectRequest(403, '/spaces/' + w.space.id + '/guests/invitations', {
    method: 'POST', token: w.guestToken, body: { email: 'other@example.test' },
  });
  await expectRequest(403, '/portals', { method: 'POST', token: w.guestToken, body: { name: 'Nope' } });
});

test('SG-B-07 invitation conflicts, re-issue invalidation and expiry', async () => {
  const owner = await provision({ isAdmin: true });
  const ownerToken = await login(owner);
  const member = await provision({ tenantId: owner.tenantId });
  const space = await createSpace(ownerToken, 'Conflict space');
  await setGuestAccess(ownerToken, space.id, true);
  await invite(ownerToken, space.id, member.email, 409);
  // The system principal's address is not a valid mailbox format, so the
  // request is rejected at validation (400) before any guest row exists.
  await invite(ownerToken, space.id, 'system@invalid', 400);
  const first = await invite(ownerToken, space.id, 'twice@example.test');
  const second = await invite(ownerToken, space.id, 'twice@example.test');
  assert.notEqual(first.invitationId, second.invitationId);
  await accept(first.token, {}, 404);
  const accepted = await accept(second.token);
  assert.ok(accepted.userId);
  // Expiry: force the row stale, then accept must fail and flip the state.
  const stale = await invite(ownerToken, space.id, 'stale@example.test');
  await withSql((db) => db.query(
    "UPDATE guest_invitations SET expires_at = now() - interval '1 hour' WHERE id = $1", [stale.invitationId]));
  await accept(stale.token, {}, 404);
  await withSql(async (db) => {
    const row = (await db.query('SELECT status FROM guest_invitations WHERE id = $1', [stale.invitationId])).rows[0];
    assert.equal(row.status, 'expired');
  });
});

test('SG-B-08 acceptance re-checks: guest access off, space deleted, inviter demoted', async () => {
  const owner = await provision({ isAdmin: true });
  const ownerToken = await login(owner);
  // (a) guest access switched off after issuance.
  const s1 = await createSpace(ownerToken, 'Off space');
  await setGuestAccess(ownerToken, s1.id, true);
  const i1 = await invite(ownerToken, s1.id, 'a@example.test');
  await setGuestAccess(ownerToken, s1.id, false);
  await accept(i1.token, {}, 404);
  // (b) space deleted after issuance.
  const s2 = await createSpace(ownerToken, 'Deleted space');
  await setGuestAccess(ownerToken, s2.id, true);
  const i2 = await invite(ownerToken, s2.id, 'b@example.test');
  await expectRequest(200, '/spaces/' + s2.id, { method: 'DELETE', token: ownerToken });
  await accept(i2.token, {}, 404);
  // (c) inviter was a space admin (not tenant admin) and loses the role.
  const manager = await provision({ tenantId: owner.tenantId });
  const managerToken = await login(manager);
  const s3 = await createSpace(ownerToken, 'Managed space');
  await setGuestAccess(ownerToken, s3.id, true);
  await expectRequest(201, '/spaces/' + s3.id + '/members', {
    method: 'POST', token: ownerToken,
    body: { subjectKind: 'user', subjectId: manager.userId, role: 'admin' },
  });
  const i3 = await invite(managerToken, s3.id, 'c@example.test');
  await expectRequest(200, '/spaces/' + s3.id + '/members/user/' + manager.userId, {
    method: 'DELETE', token: ownerToken,
  });
  await accept(i3.token, {}, 404);
});

test('SG-B-09 existing guest account reuse requires dual proof', async () => {
  const w = await guestWorld();
  const second = await createSpace(w.ownerToken, 'Second space');
  await setGuestAccess(w.ownerToken, second.id, true);
  const invitation = await invite(w.ownerToken, second.id, w.guestEmail);
  await accept(invitation.token, { password: 'Wrong-Pass-123' }, 403);
  const accepted = await accept(invitation.token, {});
  assert.equal(accepted.userId, w.guestId);
  const spaces = await expectRequest(200, '/spaces', { token: w.guestToken });
  assert.ok(spaces.some(({ id }) => id === second.id));
});

test('SG-B-10 revoke invalidates live sessions tenant-wide at once', async () => {
  const w = await guestWorld();
  await expectRequest(200, '/apps/' + w.app.id + '/records', { token: w.guestToken });
  await expectRequest(200, '/spaces/' + w.space.id + '/guests/' + w.guestId, {
    method: 'DELETE', token: w.ownerToken,
  });
  await expectRequest(401, '/apps/' + w.app.id + '/records', { token: w.guestToken });
  const fresh = await login({ email: w.guestEmail, password: GUEST_PASSWORD });
  // A revoked guest cannot even resolve the space detail (uniform 404).
  await expectRequest(404, '/spaces/' + w.space.id, { token: fresh });
  await expectRequest(404, '/apps/' + w.app.id + '/records', { token: fresh });
});

test('SG-B-11 guest leave ends the membership and the session', async () => {
  const w = await guestWorld();
  await expectRequest(201, '/spaces/' + w.space.id + '/guests/leave', {
    method: 'POST', token: w.guestToken,
  });
  await expectRequest(401, '/auth/profile', { token: w.guestToken });
  await withSql(async (db) => {
    const row = (await db.query(
      'SELECT status FROM guest_memberships WHERE tenant_id=$1 AND space_id=$2 AND user_id=$3',
      [w.owner.tenantId, w.space.id, w.guestId])).rows[0];
    assert.equal(row.status, 'left');
  });
});

test('SG-B-12 database backstops: CHECK and triggers reject guest privilege rows', async () => {
  const w = await guestWorld();
  const member = await provision({ tenantId: w.owner.tenantId });
  await withSql(async (db) => {
    const group = (await db.query(
      'INSERT INTO member_groups (tenant_id, name) VALUES ($1, $2) RETURNING id',
      [w.owner.tenantId, 'g1'])).rows[0];
    await assert.rejects(() => db.query(
      'INSERT INTO group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)',
      [w.owner.tenantId, group.id, w.guestId]));
    await assert.rejects(() => db.query(
      'UPDATE tenant_members SET is_admin = true WHERE tenant_id=$1 AND user_id=$2',
      [w.owner.tenantId, w.guestId]));
    await assert.rejects(() => db.query(
      'UPDATE tenant_members SET can_create_apps = true WHERE tenant_id=$1 AND user_id=$2',
      [w.owner.tenantId, w.guestId]));
    await assert.rejects(() => db.query(
      'UPDATE tenant_members SET organization_id = $3 WHERE tenant_id=$1 AND user_id=$2',
      [w.owner.tenantId, w.guestId, randomUUID()]));
    // A member WITH group rows cannot be converted into a guest.
    await db.query('INSERT INTO group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)',
      [w.owner.tenantId, group.id, member.userId]);
    await assert.rejects(() => db.query(
      "UPDATE tenant_members SET member_kind = 'guest' WHERE tenant_id=$1 AND user_id=$2",
      [w.owner.tenantId, member.userId]));
  });
});

const API_ORIGIN = process.env.TEST_API_URL ?? 'http://api:3000';

async function uploadRaw(token, appId, params, body) {
  const response = await fetch(new URL('/apps/' + appId + '/files?' + new URLSearchParams(params), API_ORIGIN), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
    body,
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

const PNG_FILE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64');

test('SG-B-13 files plan B: binding required, consumed on attach, never public before attach', async () => {
  const w = await guestWorld();
  const docs2 = await addField(w.ownerToken, w.app.id, 'docs2', 'attachment');
  await grantGuest(w.ownerToken, w.app.id, w.guestId, [w.title.fieldId, w.docs.fieldId, docs2.fieldId]);
  // No binding parameters at all -> 400.
  const unbound = await uploadRaw(w.guestToken, w.app.id, { name: 'a.png', type: 'image/png' }, PNG_FILE);
  assert.equal(unbound.status, 400);
  // Staging upload bound to the docs field.
  const staged = await uploadRaw(w.guestToken, w.app.id,
    { name: 'a.png', type: 'image/png', fieldId: w.docs.fieldId }, PNG_FILE);
  assert.equal(staged.status, 201, JSON.stringify(staged.body));
  assert.equal(staged.body.state, 'READY');
  // Not downloadable before it is attached (by anyone, including the guest).
  await expectRequest(404, '/apps/' + w.app.id + '/files/' + staged.body.id, { token: w.guestToken });
  await expectRequest(404, '/apps/' + w.app.id + '/files/' + staged.body.id, { token: w.ownerToken });
  // Attaching through the WRONG field is refused (binding mismatch).
  await expectRequest(400, '/apps/' + w.app.id + '/records', {
    method: 'POST', token: w.guestToken,
    body: { data: { [w.title.fieldId]: 'wrong field', [docs2.fieldId]: JSON.stringify([staged.body.id]) } },
  });
  // Correct field: created, binding consumed.
  const record = await expectRequest(201, '/apps/' + w.app.id + '/records', {
    method: 'POST', token: w.guestToken,
    body: { data: { [w.title.fieldId]: 'with file', [w.docs.fieldId]: JSON.stringify([staged.body.id]) } },
  });
  assert.ok(record.id);
  const download = await fetch(new URL('/apps/' + w.app.id + '/files/' + staged.body.id, API_ORIGIN), {
    headers: { Authorization: 'Bearer ' + w.guestToken },
  });
  assert.equal(download.status, 200);
  assert.ok(Buffer.from(await download.arrayBuffer()).equals(PNG_FILE));
  // The binding is gone: a second record cannot reuse the file.
  await expectRequest(400, '/apps/' + w.app.id + '/records', {
    method: 'POST', token: w.guestToken,
    body: { data: { [w.title.fieldId]: 'reuse', [w.docs.fieldId]: JSON.stringify([staged.body.id]) } },
  });
});

test('SG-B-14 files plan B: record-bound upload attaches only to that record', async () => {
  const w = await guestWorld();
  const existing = await expectRequest(201, '/apps/' + w.app.id + '/records', {
    method: 'POST', token: w.guestToken, body: { data: { [w.title.fieldId]: 'host record' } },
  });
  const other = await expectRequest(201, '/apps/' + w.app.id + '/records', {
    method: 'POST', token: w.guestToken, body: { data: { [w.title.fieldId]: 'other record' } },
  });
  const bound = await uploadRaw(w.guestToken, w.app.id,
    { name: 'b.png', type: 'image/png', fieldId: w.docs.fieldId, recordId: existing.id }, PNG_FILE);
  assert.equal(bound.status, 201, JSON.stringify(bound.body));
  // Attaching it to the OTHER record is refused.
  await expectRequest(400, '/apps/' + w.app.id + '/records/' + other.id, {
    method: 'PUT', token: w.guestToken,
    body: { data: { [w.docs.fieldId]: JSON.stringify([bound.body.id]) }, revision: other.revision },
  });
  // Attaching to the bound record works.
  const updated = await expectRequest(200, '/apps/' + w.app.id + '/records/' + existing.id, {
    method: 'PUT', token: w.guestToken,
    body: { data: { [w.docs.fieldId]: JSON.stringify([bound.body.id]) }, revision: existing.revision },
  });
  assert.ok(updated.id);
  // A field whose rules exist but do not match the guest refuses the
  // upload itself (fieldDecision: rules present + no match = deny; a
  // rule-less field would be default-open by the product ACL model).
  const secret = await addField(w.ownerToken, w.app.id, 'secret', 'attachment');
  const guestSubject = { kind: 'user', id: w.guestId };
  const ownerSubject = { kind: 'user', id: w.owner.userId };
  await expectRequest(200, '/apps/' + w.app.id + '/draft/acl', {
    method: 'PUT', token: w.ownerToken,
    body: {
      app: ['view', 'create', 'edit'].map((action) => ({ action, subject: guestSubject })),
      record: ['view', 'edit'].map((action) => ({ action, subject: guestSubject, conditions: [] })),
      field: [
        ...[w.title.fieldId, w.docs.fieldId].flatMap((fieldId) =>
          ['view', 'edit'].map((action) => ({ fieldId, action, subject: guestSubject }))),
        ...['view', 'edit'].map((action) => ({ fieldId: secret.fieldId, action, subject: ownerSubject })),
      ],
    },
  });
  await publish(w.ownerToken, w.app.id);
  const denied = await uploadRaw(w.guestToken, w.app.id,
    { name: 'c.png', type: 'image/png', fieldId: secret.fieldId }, PNG_FILE);
  assert.equal(denied.status, 404);
});

test('SG-B-15 portal: guests see only the home portal, published, first page', async () => {
  const w = await guestWorld();
  const home = await expectRequest(200, '/portals/home', { token: w.ownerToken });
  const homeId = home.portal.id;
  const draft = await expectRequest(200, '/portals/' + homeId + '/draft', { token: w.ownerToken });
  const rich = (id, html) => ({ instanceId: id, typeId: 'rich-text', config: { bodyHtml: html }, layout: { x: 0, y: 0, w: 12, h: 2 } });
  await expectRequest(200, '/portals/' + homeId + '/draft', {
    method: 'PUT', token: w.ownerToken,
    body: {
      baseVersion: draft.version ?? draft.baseVersion, baseRevision: draft.revision,
      pages: [
        { id: 'p1', title: 'First', widgets: [rich('w-first', '<p>first</p>')] },
        { id: 'p2', title: 'Second', widgets: [rich('w-second', '<p>second</p>')] },
      ],
    },
  });
  await expectRequest(201, '/portals/' + homeId + '/publish', { method: 'POST', token: w.ownerToken, body: {} });
  const custom = await expectRequest(201, '/portals', {
    method: 'POST', token: w.ownerToken, body: { name: 'Custom' },
  });

  const list = await expectRequest(200, '/portals', { token: w.guestToken });
  assert.deepEqual(list.map(({ id }) => id), [homeId]);
  await expectRequest(404, '/portals/' + custom.id + '/view', { token: w.guestToken });
  const view = await expectRequest(200, '/portals/' + homeId + '/view', { token: w.guestToken });
  assert.equal(view.pages.length, 1);
  assert.equal(view.pages[0].widgets[0].instanceId, 'w-first');
  const data = await expectRequest(201, '/portals/' + homeId + '/widgets/w-first/data', {
    method: 'POST', token: w.guestToken, body: { source: 'published' },
  });
  assert.ok(data);
  await expectRequest(404, '/portals/' + homeId + '/widgets/w-second/data', {
    method: 'POST', token: w.guestToken, body: { source: 'published' },
  });
});

test('SG-B-16 directory and member management are closed to guests', async () => {
  const w = await guestWorld();
  const directory = await expectRequest(200, '/spaces/directory', { token: w.guestToken });
  assert.deepEqual(directory.users.map(({ id }) => id), [w.guestId]);
  assert.deepEqual(directory.organizations, []);
  assert.deepEqual(directory.groups, []);
  // Tenant admins cannot re-badge a guest through member management.
  await expectRequest(403, '/tenant/users/' + w.guestId, {
    method: 'PATCH', token: w.ownerToken, body: { canManageRecycleBin: true },
  });
  const group = await expectRequest(201, '/tenant/groups', {
    method: 'POST', token: w.ownerToken, body: { name: 'staff' },
  });
  await expectRequest(403, '/tenant/groups/' + group.id + '/members/' + w.guestId, {
    method: 'PUT', token: w.ownerToken, body: { included: true },
  });
});

test('SG-B-17 search and comments follow the same boundary', async () => {
  const w = await guestWorld();
  // Created by the guest: tenant admins do not bypass the space boundary
  // (Contract II), so the owner could not create it inside the space.
  const record = await expectRequest(201, '/apps/' + w.app.id + '/records', {
    method: 'POST', token: w.guestToken, body: { data: { [w.title.fieldId]: 'findable guest target' } },
  });
  // Search generations are built asynchronously; trigger the same sync
  // the r5-search suite uses, then the guest's query-time permission
  // re-check is what decides visibility.
  await expectRequest(200, '/search/admin/sync', { method: 'POST', token: w.ownerToken, body: {} });
  const found = await expectRequest(200, '/search/global?q=' + encodeURIComponent('findable'), { token: w.guestToken });
  assert.ok(JSON.stringify(found).includes(record.id), 'guest finds the accessible record');
  const comment = await expectRequest(201, '/apps/' + w.app.id + '/records/' + record.id + '/comments', {
    method: 'POST', token: w.guestToken, body: { parts: [{ kind: 'text', text: 'guest comment' }] },
  });
  assert.ok(comment.id);
  // After revocation the same search returns nothing for the record.
  await expectRequest(200, '/spaces/' + w.space.id + '/guests/' + w.guestId, {
    method: 'DELETE', token: w.ownerToken,
  });
  const fresh = await login({ email: w.guestEmail, password: GUEST_PASSWORD });
  const after = await expectRequest(200, '/search/global?q=' + encodeURIComponent('findable'), { token: fresh });
  assert.equal(JSON.stringify(after).includes(record.id), false);
});

test('SG-B-18 a member is never affected by the guest machinery (regression)', async () => {
  const owner = await provision({ isAdmin: true });
  const ownerToken = await login(owner);
  const member = await provision({ tenantId: owner.tenantId });
  const memberToken = await login(member);
  const space = await createSpace(ownerToken, 'Member space', 'public');
  const spaces = await expectRequest(200, '/spaces', { token: memberToken });
  assert.ok(spaces.some(({ id }) => id === space.id), 'member still sees public spaces');
  // The member's own app: full record access, and uploads need no binding
  // (plan B is guests-only).
  const app = await createApp(memberToken, 'memberapp');
  const records = await expectRequest(200, '/apps/' + app.id + '/records', { token: memberToken });
  assert.ok(Array.isArray(records.items));
  await addField(memberToken, app.id, 'docs', 'attachment');
  await publish(memberToken, app.id);
  const uploaded = await uploadRaw(memberToken, app.id, { name: 'm.png', type: 'image/png' }, PNG_FILE);
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
});

test('SG-B-19 accept issues a session: usable at once, reuse accept too, revoke kills it (SGB-CODE-03)', async () => {
  const owner = await provision({ isAdmin: true });
  const ownerToken = await login(owner);
  const space = await createSpace(ownerToken, 'Accept session space');
  await setGuestAccess(ownerToken, space.id, true);
  const email = 'guest-' + randomUUID() + '@example.test';
  const invitation = await invite(ownerToken, space.id, email);
  const accepted = await accept(invitation.token);
  assert.equal(typeof accepted.accessToken, 'string');
  assert.ok(accepted.accessToken.length > 20);
  // The issued token works immediately, no separate login.
  const spaces = await expectRequest(200, '/spaces', { token: accepted.accessToken });
  const mine = spaces.find(({ id }) => id === space.id);
  assert.ok(mine, 'accept-issued session enters the space');
  assert.equal(mine.myRole, 'guest');
  // Reuse path: a second space invitation accepted with the same account
  // credentials also returns a working session.
  const space2 = await createSpace(ownerToken, 'Accept session space 2');
  await setGuestAccess(ownerToken, space2.id, true);
  const invitation2 = await invite(ownerToken, space2.id, email);
  const accepted2 = await accept(invitation2.token, { displayName: undefined });
  assert.ok(accepted2.accessToken);
  const spaces2 = await expectRequest(200, '/spaces', { token: accepted2.accessToken });
  assert.ok(spaces2.some(({ id }) => id === space2.id));
  // Revoking a membership bumps the tenant-wide session version: EVERY
  // token issued before the revoke dies (both accept-issued ones here);
  // a fresh login still works and sees only the surviving membership.
  await expectRequest(200, '/spaces/' + space.id + '/guests/' + accepted.userId, {
    method: 'DELETE', token: ownerToken,
  });
  await expectRequest(401, '/spaces', { token: accepted.accessToken });
  await expectRequest(401, '/spaces', { token: accepted2.accessToken });
  const relogin = await login({ email, password: GUEST_PASSWORD });
  const after = await expectRequest(200, '/spaces', { token: relogin });
  assert.ok(after.some(({ id }) => id === space2.id));
  assert.ok(!after.some(({ id }) => id === space.id));
});

test('SG-B-20 plan B tightening: existing-record upload needs app edit; bindings are mode-bound (SGB-CODE-02)', async () => {
  const w = await guestWorld();
  await grantBoth(w);
  const ownerRecord = await expectRequest(201, '/apps/' + w.app.id + '/records', {
    method: 'POST', token: w.ownerToken, body: { data: { [w.title.fieldId]: 'owner row' } },
  });
  // (a) App-level edit removed (view/create remain): existing-record
  // upload must now fail, where the old 'view' check let it through.
  const guestSubject = { kind: 'user', id: w.guestId };
  await expectRequest(200, '/apps/' + w.app.id + '/draft/acl', {
    method: 'PUT', token: w.ownerToken,
    body: {
      app: ['view', 'create'].map((action) => ({ action, subject: guestSubject })),
      record: ['view', 'edit'].map((action) => ({ action, subject: guestSubject, conditions: [] })),
      field: [w.title.fieldId, w.docs.fieldId].flatMap((fieldId) =>
        ['view', 'edit'].map((action) => ({ fieldId, action, subject: guestSubject }))),
    },
  });
  await publish(w.ownerToken, w.app.id);
  const noEdit = await uploadRaw(w.guestToken, w.app.id,
    { name: 'a.png', type: 'image/png', fieldId: w.docs.fieldId, recordId: ownerRecord.id }, PNG_FILE);
  assert.equal(noEdit.status, 404, JSON.stringify(noEdit.body));
  // (b) Full grant restored: mode separation at consume time.
  await grantGuest(w.ownerToken, w.app.id, w.guestId, [w.title.fieldId, w.docs.fieldId]);
  const staged = await uploadRaw(w.guestToken, w.app.id,
    { name: 'a.png', type: 'image/png', fieldId: w.docs.fieldId }, PNG_FILE);
  assert.equal(staged.status, 201);
  // A staging (create-mode) binding cannot be consumed by an UPDATE.
  await expectRequest(400, '/apps/' + w.app.id + '/records/' + ownerRecord.id, {
    method: 'PUT', token: w.guestToken,
    body: { data: { [w.docs.fieldId]: JSON.stringify([staged.body.id]) }, revision: ownerRecord.revision },
  });
  const editBound = await uploadRaw(w.guestToken, w.app.id,
    { name: 'a.png', type: 'image/png', fieldId: w.docs.fieldId, recordId: ownerRecord.id }, PNG_FILE);
  assert.equal(editBound.status, 201);
  // An edit-mode binding cannot be consumed by a CREATE.
  await expectRequest(400, '/apps/' + w.app.id + '/records', {
    method: 'POST', token: w.guestToken,
    body: { data: { [w.title.fieldId]: 'cross', [w.docs.fieldId]: JSON.stringify([editBound.body.id]) } },
  });
  // Positive controls: edit binding via update, staging binding via create.
  const updated = await expectRequest(200, '/apps/' + w.app.id + '/records/' + ownerRecord.id, {
    method: 'PUT', token: w.guestToken,
    body: { data: { [w.docs.fieldId]: JSON.stringify([editBound.body.id]) }, revision: ownerRecord.revision },
  });
  assert.ok(updated.id);
  const created = await expectRequest(201, '/apps/' + w.app.id + '/records', {
    method: 'POST', token: w.guestToken,
    body: { data: { [w.title.fieldId]: 'own', [w.docs.fieldId]: JSON.stringify([staged.body.id]) } },
  });
  assert.ok(created.id);
});

test('SG-B-21 staged bindings expire into the cleanup loop (SGB-CODE-04)', async () => {
  const { existsSync } = require('node:fs');
  const { join } = require('node:path');
  const { cleanupFiles } = require('../../../apps/api/dist/file-maintenance.js');
  const w = await guestWorld();
  const staged = await uploadRaw(w.guestToken, w.app.id,
    { name: 'a.png', type: 'image/png', fieldId: w.docs.fieldId }, PNG_FILE);
  assert.equal(staged.status, 201);
  const objectPath = join('attachments', w.owner.tenantId, w.app.id, staged.body.id, '1');
  assert.ok(existsSync(objectPath), 'staged object exists before cleanup');
  // A second staged file gets attached (binding consumed): cleanup must
  // never touch ATTACHED files.
  const attached = await uploadRaw(w.guestToken, w.app.id,
    { name: 'a.png', type: 'image/png', fieldId: w.docs.fieldId }, PNG_FILE);
  await expectRequest(201, '/apps/' + w.app.id + '/records', {
    method: 'POST', token: w.guestToken,
    body: { data: { [w.title.fieldId]: 'keeps file', [w.docs.fieldId]: JSON.stringify([attached.body.id]) } },
  });
  await withSql((db) => db.query(
    'UPDATE guest_file_bindings SET expires_at = now() - interval \'1 hour\' WHERE tenant_id=$1 AND file_id=$2',
    [w.owner.tenantId, staged.body.id]));
  const context = { tenantId: w.owner.tenantId, userId: w.owner.userId };
  const result = await cleanupFiles(context, { deletedHours: 48, temporaryHours: 24 });
  assert.equal(result.expiredGuestStaged, 1);
  assert.equal(result.failed, 0);
  await withSql(async (db) => {
    const file = (await db.query('SELECT state, purged_at FROM files WHERE tenant_id=$1 AND id=$2',
      [w.owner.tenantId, staged.body.id])).rows[0];
    assert.equal(file.state, 'DELETED');
    assert.ok(file.purged_at, 'staged file purged');
    const bindings = (await db.query('SELECT count(*)::int AS n FROM guest_file_bindings WHERE tenant_id=$1 AND file_id=$2',
      [w.owner.tenantId, staged.body.id])).rows[0];
    assert.equal(bindings.n, 0);
    const kept = (await db.query('SELECT state FROM files WHERE tenant_id=$1 AND id=$2',
      [w.owner.tenantId, attached.body.id])).rows[0];
    assert.equal(kept.state, 'ATTACHED');
  });
  assert.ok(!existsSync(objectPath), 'staged object removed from storage');
  const again = await cleanupFiles(context, { deletedHours: 48, temporaryHours: 24 });
  assert.equal(again.expiredGuestStaged, 0);
});

// guestWorld's ACL grants the guest alone; record writes by the OWNER
// need the owner in the ACL too (tenant admins do not bypass app ACL).
async function grantBoth(w) {
  const subjects = [{ kind: 'user', id: w.guestId }, { kind: 'user', id: w.owner.userId }];
  await expectRequest(200, '/apps/' + w.app.id + '/draft/acl', {
    method: 'PUT', token: w.ownerToken,
    body: {
      app: subjects.flatMap((subject) =>
        ['view', 'create', 'edit', 'delete'].map((action) => ({ action, subject }))),
      record: subjects.flatMap((subject) =>
        ['view', 'edit', 'delete'].map((action) => ({ action, subject, conditions: [] }))),
      field: [w.title.fieldId, w.docs.fieldId].flatMap((fieldId) =>
        subjects.flatMap((subject) => ['view', 'edit'].map((action) => ({ fieldId, action, subject })))),
    },
  });
  await publish(w.ownerToken, w.app.id);
}

async function notificationWorld() {
  const w = await guestWorld();
  await grantBoth(w);
  const rules = [{ id: randomUUID(), enabled: true, trigger: 'created',
    recipients: [{ kind: 'user', id: w.guestId }], conditions: [],
    title: 'News: {{' + w.title.fieldId + '}}', body: 'Body {{' + w.title.fieldId + '}}' }];
  await expectRequest(200, '/apps/' + w.app.id + '/notification-rules', {
    method: 'PUT', token: w.ownerToken, body: { rules },
  });
  await publish(w.ownerToken, w.app.id);
  return w;
}

test('SG-B-22 notification email is re-checked at send time (SGB-CODE-05)', async () => {
  const { configureRuntime: cfg } = require('./support.cjs');
  cfg();
  const { deliverNotifications, deliverNotificationEmail } =
    require('../../../apps/api/dist/notification-worker.js');
  const w = await notificationWorld();
  const context = { tenantId: w.owner.tenantId, userId: w.owner.userId };
  const calls = [];
  const send = async (email, deliveryId, content) => { calls.push({ email, content }); };
  const drain = async () => { for (let i = 0; i < 10 && await deliverNotificationEmail(context, send); i++); };
  const create = (title) => expectRequest(201, '/apps/' + w.app.id + '/records', {
    method: 'POST', token: w.ownerToken, body: { data: { [w.title.fieldId]: title } },
  });
  // Baseline: while the guest is active the mail goes out.
  await create('alpha');
  await deliverNotifications(w.owner, true);
  await drain();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].email, w.guestEmail);
  assert.match(calls[0].content.subject, /alpha/);
  // Planned while active, revoked before the send: skipped, never sent.
  await create('beta');
  await deliverNotifications(w.owner, true);
  await expectRequest(200, '/spaces/' + w.space.id + '/guests/' + w.guestId, {
    method: 'DELETE', token: w.ownerToken,
  });
  await drain();
  assert.equal(calls.length, 1);
  await withSql(async (db) => {
    const rows = (await db.query(
      'SELECT email_state FROM notifications WHERE tenant_id=$1 AND user_id=$2 ORDER BY created_at',
      [w.owner.tenantId, w.guestId])).rows;
    assert.deepEqual(rows.map(({ email_state }) => email_state), ['sent', 'skipped']);
  });
});

test('SG-B-23 historical notifications mask on access loss and stay masked under a pending re-invite (SGB-CODE-05)', async () => {
  const { configureRuntime: cfg } = require('./support.cjs');
  cfg();
  const { deliverNotifications } = require('../../../apps/api/dist/notification-worker.js');
  const w = await notificationWorld();
  await expectRequest(201, '/apps/' + w.app.id + '/records', {
    method: 'POST', token: w.ownerToken, body: { data: { [w.title.fieldId]: 'classified-alpha' } },
  });
  await deliverNotifications(w.owner, false);
  const inboxAs = async (token) => (await expectRequest(200, '/notifications', { token })).items
    .find(({ appId }) => appId === w.app.id);
  const visible = await inboxAs(w.guestToken);
  assert.ok(visible, 'guest has the notification');
  assert.match(visible.title, /classified-alpha/);
  // guest_access off: the stored notification is masked at read time.
  await setGuestAccess(w.ownerToken, w.space.id, false);
  const maskedOff = await inboxAs(w.guestToken);
  assert.equal(maskedOff.title, 'Notification');
  assert.equal(maskedOff.body, '');
  // Access restored: the same row renders again (masking is dynamic).
  await setGuestAccess(w.ownerToken, w.space.id, true);
  const restored = await inboxAs(w.guestToken);
  assert.match(restored.title, /classified-alpha/);
  // Revoked: a fresh login still authenticates, but the row stays masked.
  await expectRequest(200, '/spaces/' + w.space.id + '/guests/' + w.guestId, {
    method: 'DELETE', token: w.ownerToken,
  });
  const relogin = await login({ email: w.guestEmail, password: GUEST_PASSWORD });
  const maskedRevoked = await inboxAs(relogin);
  assert.equal(maskedRevoked.title, 'Notification');
  assert.equal(maskedRevoked.body, '');
  // A pending re-invite does not restore visibility before acceptance.
  await invite(w.ownerToken, w.space.id, w.guestEmail);
  const maskedPending = await inboxAs(relogin);
  assert.equal(maskedPending.title, 'Notification');
});

test('a guest with app view access cannot set or unset a favorite', async () => {
  const { app, guestToken, guestId, owner } = await guestWorld();
  await expectRequest(200, '/apps/' + app.id + '/records', { token: guestToken });
  const path = '/apps/' + app.id + '/favorite';
  await expectRequest(403, path, { method: 'PUT', token: guestToken });
  await expectRequest(403, path, { method: 'DELETE', token: guestToken });
  await withSql(async (db) => {
    const { rows } = await db.query('SELECT 1 FROM app_favorites WHERE tenant_id = $1 AND user_id = $2',
      [owner.tenantId, guestId]);
    assert.deepEqual(rows, []);
  });
});
