 'use strict';
// X-S7 user profile custom fields (migration 0118). Locks the frozen
// contract: four field types (official SINGLE_LINE_TEXT / USER_SELECT +
// SuzuBase NUMBER / DATE extensions), PUBLIC/PRIVATE visibility on the
// screen-shaped API surface, the per-field self-edit switch, type/code
// immutability (house rule), archive-with-references deletion, the 50
// field cap, and the workflow-assignee source qualification.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { expectRequest, login, provision, request } = require('./support.cjs');

async function sql(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

const unique = (prefix) => prefix + randomUUID().slice(0, 8);

async function setup() {
  const admin = await provision({ isAdmin: true });
  const memberB = await provision({ tenantId: admin.tenantId });
  const memberC = await provision({ tenantId: admin.tenantId });
  await sql('UPDATE users SET login_name = $1, display_name = $2 WHERE tenant_id = $3 AND id = $4',
    ['mgr_' + unique(''), 'Manager C', admin.tenantId, memberC.userId]);
  return {
    admin, memberB, memberC,
    adminToken: await login(admin), bToken: await login(memberB), cToken: await login(memberC),
  };
}

async function createField(token, body) {
  return expectRequest(201, '/tenant/profile-fields', { method: 'POST', token, body });
}

test('XS7-C1/C2 four types: create, write, read back per type', async () => {
  const { admin, memberB, memberC, adminToken } = await setup();
  const text = await createField(adminToken, { code: unique('hobby_'), name: 'Hobby', type: 'SINGLE_LINE_TEXT' });
  const number = await createField(adminToken, { code: unique('score_'), name: 'Score', type: 'NUMBER' });
  const date = await createField(adminToken, { code: unique('since_'), name: 'Since', type: 'DATE' });
  const user = await createField(adminToken, { code: unique('manager_'), name: 'Manager', type: 'USER_SELECT' });
  assert.equal(text.visibility, 'PUBLIC');
  assert.equal(text.userEditable, true);

  const put = (fieldId, value) => expectRequest(200,
    `/users/${memberB.userId}/custom-fields/${fieldId}`, { method: 'PUT', token: adminToken, body: { value } });
  await put(text.id, 'photography');
  await put(number.id, 123.45);
  await put(date.id, '2026-01-15');
  const managerValue = await put(user.id, memberC.userId);
  assert.equal(managerValue.value.userId, memberC.userId);
  assert.equal(managerValue.value.name, 'Manager C');

  const profile = await expectRequest(200, `/users/${memberB.userId}/custom-fields`, { token: adminToken });
  const byCode = new Map(profile.fields.map((entry) => [entry.code, entry.value]));
  assert.equal(byCode.get(text.code), 'photography');
  assert.equal(byCode.get(number.code), '123.45');
  assert.equal(byCode.get(date.code), '2026-01-15');
  assert.equal(byCode.get(user.code).userId, memberC.userId);
  void admin;
});

test('XS7-C3 value validation: four negative families + DB check backstop', async () => {
  const { admin, memberB, adminToken } = await setup();
  const text = await createField(adminToken, { code: unique('t_'), name: 'T', type: 'SINGLE_LINE_TEXT' });
  const number = await createField(adminToken, { code: unique('n_'), name: 'N', type: 'NUMBER' });
  const date = await createField(adminToken, { code: unique('d_'), name: 'D', type: 'DATE' });
  const user = await createField(adminToken, { code: unique('u_'), name: 'U', type: 'USER_SELECT' });
  const put = (fieldId, value) => request(
    `/users/${memberB.userId}/custom-fields/${fieldId}`, { method: 'PUT', token: adminToken, body: { value } });
  assert.equal((await put(text.id, 'x'.repeat(1001))).status, 400);
  assert.equal((await put(number.id, 'abc')).status, 400);
  assert.equal((await put(number.id, '1e5')).status, 400);
  assert.equal((await put(date.id, '2026-02-30')).status, 400);
  assert.equal((await put(date.id, '2026/01/15')).status, 400);
  assert.equal((await put(user.id, randomUUID())).status, 400);
  // a member of another tenant cannot be selected
  const outsider = await provision({});
  assert.equal((await put(user.id, outsider.userId)).status, 400);
  // disabled member cannot be newly selected (live negative, P3-1:
  // the member belongs to this tenant but is disabled, so the live
  // selection request is rejected by validateValue)
  const disabledMember = await provision({ tenantId: admin.tenantId });
  // tenant_members keeps disabled_at and status in lockstep
  // (tenant_members_status_access_check, migration 0096): a disabled
  // member is written with a non-active status, as the production
  // deactivation path and the 0096 backfill both do
  await sql("UPDATE tenant_members SET disabled_at = now(), status = 'inactive' WHERE tenant_id = $1 AND user_id = $2",
    [admin.tenantId, disabledMember.userId]);
  const disabledAttempt = await put(user.id, disabledMember.userId);
  assert.equal(disabledAttempt.status, 400);
  assert.ok(JSON.stringify(disabledAttempt.body).includes('profile_value_invalid'),
    'disabled member selection is rejected as profile_value_invalid');
  await assert.rejects(sql(
    `INSERT INTO user_profile_fields (tenant_id, code, name, field_type, display_order, created_by, updated_by)
     SELECT tenant_id, 'badtype', 'Bad', 'RICH_TEXT', 99, user_id, user_id FROM tenant_members LIMIT 1`, []));
});

test('XS7-C4 visibility: PRIVATE hidden from peers on the API surface', async () => {
  const { memberB, adminToken, bToken, cToken } = await setup();
  const secret = await createField(adminToken, { code: unique('sec_'), name: 'Secret', type: 'SINGLE_LINE_TEXT', visibility: 'PRIVATE' });
  const open = await createField(adminToken, { code: unique('pub_'), name: 'Open', type: 'SINGLE_LINE_TEXT' });
  for (const field of [secret, open]) {
    await expectRequest(200, `/users/${memberB.userId}/custom-fields/${field.id}`,
      { method: 'PUT', token: adminToken, body: { value: 'v-' + field.code } });
  }
  const mine = await expectRequest(200, '/profile/custom-fields', { token: bToken });
  assert.ok(mine.fields.some((entry) => entry.fieldId === secret.id), 'owner sees own PRIVATE field');
  const peer = await expectRequest(200, `/users/${memberB.userId}/custom-fields`, { token: cToken });
  assert.ok(!peer.fields.some((entry) => entry.fieldId === secret.id), 'peer must not see the PRIVATE field at all');
  assert.ok(peer.fields.some((entry) => entry.fieldId === open.id), 'peer sees the PUBLIC field');
  const adminView = await expectRequest(200, `/users/${memberB.userId}/custom-fields`, { token: adminToken });
  assert.ok(adminView.fields.some((entry) => entry.fieldId === secret.id), 'administrator sees the PRIVATE field');
});

test('XS7-C5 self-edit switch: both states', async () => {
  const { memberB, memberC, adminToken, bToken } = await setup();
  const locked = await createField(adminToken, { code: unique('lk_'), name: 'Locked', type: 'SINGLE_LINE_TEXT', userEditable: false });
  const free = await createField(adminToken, { code: unique('fr_'), name: 'Free', type: 'SINGLE_LINE_TEXT', userEditable: true });
  const selfPut = (fieldId, value) => request(
    `/users/${memberB.userId}/custom-fields/${fieldId}`, { method: 'PUT', token: bToken, body: { value } });
  assert.equal((await selfPut(locked.id, 'mine')).status, 403);
  assert.equal((await selfPut(free.id, 'mine')).status, 200);
  // an administrator can always write, even with the switch off
  await expectRequest(200, `/users/${memberB.userId}/custom-fields/${locked.id}`,
    { method: 'PUT', token: adminToken, body: { value: 'by-admin' } });
  // a member can never write someone else's value
  assert.equal((await request(`/users/${memberC.userId}/custom-fields/${free.id}`,
    { method: 'PUT', token: bToken, body: { value: 'intrusion' } })).status, 403);
});

test('XS7-C6 type and code are immutable after creation (house rule)', async () => {
  const { adminToken } = await setup();
  const field = await createField(adminToken, { code: unique('im_'), name: 'Fixed', type: 'SINGLE_LINE_TEXT' });
  const attempt = await request(`/tenant/profile-fields/${field.id}`,
    { method: 'PATCH', token: adminToken, body: { type: 'NUMBER' } });
  assert.equal(attempt.status, 400);
  assert.equal(JSON.stringify(attempt.body).includes('profile_field_type_immutable'), true);
  const attemptCode = await request(`/tenant/profile-fields/${field.id}`,
    { method: 'PATCH', token: adminToken, body: { code: 'other_code' } });
  assert.equal(attemptCode.status, 400);
  const renamed = await expectRequest(200, `/tenant/profile-fields/${field.id}`,
    { method: 'PATCH', token: adminToken, body: { name: 'Renamed' } });
  assert.equal(renamed.name, 'Renamed');
  assert.equal(renamed.type, 'SINGLE_LINE_TEXT');
});

test('XS7-C7 definition surface is administrator-only', async () => {
  const { adminToken, bToken } = await setup();
  await createField(adminToken, { code: unique('adm_'), name: 'AdminField', type: 'DATE' });
  assert.equal((await request('/tenant/profile-fields', { token: bToken })).status, 403);
  assert.equal((await request('/tenant/profile-fields', {
    method: 'POST', token: bToken, body: { code: unique('no_'), name: 'No', type: 'DATE' },
  })).status, 403);
});

test('XS7-C8 archive: references block, confirm archives, values preserved', async () => {
  const { memberB, adminToken } = await setup();
  const field = await createField(adminToken, { code: unique('ar_'), name: 'Archivable', type: 'SINGLE_LINE_TEXT' });
  await expectRequest(200, `/users/${memberB.userId}/custom-fields/${field.id}`,
    { method: 'PUT', token: adminToken, body: { value: 'keep-me' } });
  const refs = await expectRequest(200, `/tenant/profile-fields/${field.id}/references`, { token: adminToken });
  assert.equal(refs.references.valueCount, 1);
  const blocked = await request(`/tenant/profile-fields/${field.id}/archive`,
    { method: 'POST', token: adminToken, body: {} });
  assert.equal(blocked.status, 409);
  const done = await expectRequest(201, `/tenant/profile-fields/${field.id}/archive`,
    { method: 'POST', token: adminToken, body: { confirm: true } });
  assert.equal(done.archived, true);
  const rows = await sql('SELECT value_text FROM user_profile_values WHERE field_id = $1', [field.id]);
  assert.deepEqual(rows.map((row) => row.value_text), ['keep-me']);
  const profile = await expectRequest(200, `/users/${memberB.userId}/custom-fields`, { token: adminToken });
  assert.ok(!profile.fields.some((entry) => entry.fieldId === field.id), 'archived field leaves the profile surface');
});

test('XS7-C9 display order is shared by the definition list and the profile', async () => {
  const { memberB, adminToken } = await setup();
  const a = await createField(adminToken, { code: unique('oa_'), name: 'A', type: 'SINGLE_LINE_TEXT' });
  const b = await createField(adminToken, { code: unique('ob_'), name: 'B', type: 'SINGLE_LINE_TEXT' });
  const c = await createField(adminToken, { code: unique('oc_'), name: 'C', type: 'SINGLE_LINE_TEXT' });
  await expectRequest(201, '/tenant/profile-fields/reorder',
    { method: 'POST', token: adminToken, body: { fieldIds: [c.id, a.id, b.id] } });
  const list = await expectRequest(200, '/tenant/profile-fields', { token: adminToken });
  assert.deepEqual(list.fields.map((entry) => entry.id), [c.id, a.id, b.id]);
  const profile = await expectRequest(200, `/users/${memberB.userId}/custom-fields`, { token: adminToken });
  assert.deepEqual(profile.fields.map((entry) => entry.fieldId), [c.id, a.id, b.id]);
});

test('XS7-C10 workflow assignee source: qualification + resolution', async () => {
  const { memberB, memberC, adminToken } = await setup();
  const bad = await request('/tenant/profile-fields', {
    method: 'POST', token: adminToken,
    body: { code: unique('wf_'), name: 'Bad', type: 'SINGLE_LINE_TEXT', workflowAssignee: true },
  });
  assert.equal(bad.status, 400);
  const manager = await createField(adminToken, {
    code: unique('mg_'), name: 'Manager', type: 'USER_SELECT', workflowAssignee: true,
  });
  await expectRequest(200, `/users/${memberB.userId}/custom-fields/${manager.id}`,
    { method: 'PUT', token: adminToken, body: { value: memberC.userId } });
  const resolved = await expectRequest(200,
    `/users/${memberB.userId}/custom-fields/${manager.id}/assignee`, { token: adminToken });
  assert.equal(resolved.assigneeUserId, memberC.userId);
  const plain = await createField(adminToken, { code: unique('pl_'), name: 'Plain', type: 'USER_SELECT' });
  const refused = await request(`/users/${memberB.userId}/custom-fields/${plain.id}/assignee`, { token: adminToken });
  assert.equal(refused.status, 400);
});

test('XS7-C10b assignee resolution respects PRIVATE visibility (P2-1)', async () => {
  const { admin, memberB, memberC, adminToken, bToken } = await setup();
  const peer = await provision({ tenantId: admin.tenantId });
  const peerToken = await login(peer);
  const secret = await createField(adminToken, {
    code: unique('sm_'), name: 'SecretManager', type: 'USER_SELECT', visibility: 'PRIVATE', workflowAssignee: true,
  });
  await expectRequest(200, `/users/${memberB.userId}/custom-fields/${secret.id}`,
    { method: 'PUT', token: adminToken, body: { value: memberC.userId } });
  // a peer must not learn the PRIVATE field assignee: the answer is
  // the same 404 as an unknown field id (existence is not disclosed)
  assert.equal((await request(
    `/users/${memberB.userId}/custom-fields/${secret.id}/assignee`, { token: peerToken })).status, 404);
  // the subject themself and an administrator may resolve
  const self = await expectRequest(200,
    `/users/${memberB.userId}/custom-fields/${secret.id}/assignee`, { token: bToken });
  assert.equal(self.assigneeUserId, memberC.userId);
  const byAdmin = await expectRequest(200,
    `/users/${memberB.userId}/custom-fields/${secret.id}/assignee`, { token: adminToken });
  assert.equal(byAdmin.assigneeUserId, memberC.userId);
  // visibility precedes the assignee-source check: a PRIVATE field
  // that is not flagged still answers a peer with 404, never with the
  // not-an-assignee-source 400 that would disclose its existence
  const unflagged = await createField(adminToken, {
    code: unique('su_'), name: 'SecretUnflagged', type: 'USER_SELECT', visibility: 'PRIVATE',
  });
  assert.equal((await request(
    `/users/${memberB.userId}/custom-fields/${unflagged.id}/assignee`, { token: peerToken })).status, 404);
  assert.equal((await request(
    `/users/${memberB.userId}/custom-fields/${unflagged.id}/assignee`, { token: adminToken })).status, 400);
  // PUBLIC assignee fields stay resolvable by any member
  const open = await createField(adminToken, {
    code: unique('om_'), name: 'OpenManager', type: 'USER_SELECT', workflowAssignee: true,
  });
  await expectRequest(200, `/users/${memberB.userId}/custom-fields/${open.id}`,
    { method: 'PUT', token: adminToken, body: { value: memberC.userId } });
  const openResolved = await expectRequest(200,
    `/users/${memberB.userId}/custom-fields/${open.id}/assignee`, { token: peerToken });
  assert.equal(openResolved.assigneeUserId, memberC.userId);
});

test('XS7-C11 the 50-field cap refuses the 51st active field', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  for (let index = 0; index < 50; index += 1) {
    await createField(token, { code: 'cap_' + index, name: 'Cap ' + index, type: 'SINGLE_LINE_TEXT' });
  }
  const overflow = await request('/tenant/profile-fields', {
    method: 'POST', token, body: { code: 'cap_50', name: 'Cap 50', type: 'SINGLE_LINE_TEXT' },
  });
  assert.equal(overflow.status, 400);
});

test('XS7 directory user view carries customFields including PRIVATE', async () => {
  const { memberB, adminToken } = await setup();
  const secret = await createField(adminToken, { code: unique('ds_'), name: 'DirSecret', type: 'SINGLE_LINE_TEXT', visibility: 'PRIVATE' });
  await expectRequest(200, `/users/${memberB.userId}/custom-fields/${secret.id}`,
    { method: 'PUT', token: adminToken, body: { value: 'dir-visible' } });
  const issued = await expectRequest(201, '/tenant/directory-tokens', {
    method: 'POST', token: adminToken,
    body: { label: 'xs7', scopes: ['directory.users.read'] },
  });
  const view = await expectRequest(200, `/directory/users/${memberB.userId}`, { token: issued.token });
  const entry = (view.customFields ?? []).find((item) => item.fieldId === secret.id);
  assert.ok(entry, 'directory view includes the PRIVATE field');
  assert.equal(entry.value, 'dir-visible');
});
