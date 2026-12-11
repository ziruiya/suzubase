'use strict';
// B2-B segment 1 (contract ② foundation, U-01 ruling): member deactivation
// separates access revocation from the business-responsibility handover.
// Locks: revocation immediacy across session / personal API token / OAuth
// (client certificates: revoked at the same merge point since the B2-B merge hooked X-S1 in),
// the three-state machine, automatic handover to a preset transferee, the
// management exception queue with administrator notification, no default
// recipient when no preset transferee exists, and the reactivate path.
const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { createApp, expectRequest, login, provision, request } = require('./support.cjs');

const REDIRECT = 'https://client.example/callback';
const s256 = (verifier) => createHash('sha256').update(verifier, 'ascii').digest('base64url');
const basic = (clientId, secret) => 'Basic ' + Buffer.from(clientId + ':' + secret, 'utf8').toString('base64');

async function sql(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

function state(code, name, props = {}) {
  return { id: randomUUID(), code, name, initial: false, terminal: false, assignees: [], ...props };
}

async function setup() {
  const admin = await provision({ isAdmin: true });
  const leaver = await provision({ tenantId: admin.tenantId });
  const recipient = await provision({ tenantId: admin.tenantId });
  const adminToken = await login(admin);
  return { admin, leaver, recipient, adminToken };
}

// A published workflow app whose initial state is assigned to `assignee`,
// with one live record carrying that active assignment.
async function assignedRecord(adminToken, assigneeId, code = 'handover') {
  const app = await createApp(adminToken, code);
  const base = '/apps/' + app.id;
  const send = (path, body, method = 'POST', status = 201) => expectRequest(status, path, { token: adminToken, method, body });
  const assigned = state('assigned', 'Assigned', { initial: true, assignees: [{ kind: 'user', id: assigneeId }] });
  await send(base + '/workflow/draft', { states: [assigned], actions: [] }, 'PUT', 200);
  await send(base + '/workflow/publish');
  await send(base + '/workflow/enabled', { enabled: true }, 'PATCH', 200);
  const record = await send(base + '/records', { data: {} });
  return { app, record, base };
}

async function activeAssignees(tenantId, recordId) {
  return (await sql('SELECT user_id FROM workflow_assignments WHERE tenant_id = $1 AND record_id = $2 AND active ORDER BY user_id',
    [tenantId, recordId])).map(({ user_id: id }) => id);
}

async function memberRow(tenantId, userId) {
  const [row] = await sql('SELECT status, disabled_at, session_version FROM tenant_members WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId]);
  return row;
}

const disablePath = (userId) => '/tenant/users/' + userId + '/disable';

test('B2B-S1-01 deactivation revokes session, personal API token and OAuth at once (U-15 gap closed)', async (t) => {
  const { admin, leaver, adminToken } = await setup();
  const session = await login(leaver);
  // Personal API token: issued by the leaver on an app they created.
  const ownApp = await createApp(session, 'leaverapp');
  const apiPath = '/apps/' + ownApp.id;
  const issued = await expectRequest(201, apiPath + '/tokens', { method: 'POST', token: session, body: { label: 'mine', actions: ['view'] } });
  await expectRequest(200, apiPath + '/records', { token: issued.token });
  // OAuth grant + access/refresh token held by the leaver.
  const client = await expectRequest(201, '/tenant/oauth-clients', {
    method: 'POST', token: adminToken,
    body: { name: 'B2B client', clientType: 'confidential', redirectUris: [REDIRECT], allowedScopes: ['records:view'] },
  });
  const verifier = randomBytes(32).toString('base64url');
  const params = new URLSearchParams({
    client_id: client.clientId, redirect_uri: REDIRECT, response_type: 'code',
    code_challenge: s256(verifier), code_challenge_method: 'S256', app_ids: ownApp.id, scope: 'records:view',
  });
  const consent = await expectRequest(200, '/oauth/authorize?' + params.toString(), { token: session });
  const decision = await expectRequest(200, '/oauth/authorize/decision', {
    method: 'POST', token: session, headers: { 'x-consent-mode': 'json' },
    body: { transactionId: consent.transactionId, csrfToken: consent.csrfToken, approve: true, appIds: [ownApp.id] },
  });
  const code = new URL(decision.location).searchParams.get('code');
  const oauth = await expectRequest(200, '/oauth/token', {
    method: 'POST', headers: { Authorization: basic(client.clientId, client.clientSecret) },
    body: { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier },
  });
  await expectRequest(200, apiPath + '/records', { token: oauth.access_token });
  const before = await memberRow(admin.tenantId, leaver.userId);

  const result = await expectRequest(201, disablePath(leaver.userId), { method: 'POST', token: adminToken });
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.disabled, true);
  assert.equal(result.status, 'inactive', 'nothing to hand over -> inactive right away');
  assert.equal(result.revoked.apiTokens, 1);
  assert.equal(result.revoked.oauthGrants, 1);
  assert.ok(result.revoked.oauthTokens >= 2, 'access + refresh token revoked');
  assert.equal(result.revoked.clientCertificates, 0, 'X-S1 merged: real revoked count (none held)');

  // Every credential path refuses immediately.
  await expectRequest(401, apiPath + '/records', { token: session });
  await expectRequest(401, apiPath + '/records', { token: issued.token });
  await expectRequest(401, apiPath + '/records', { token: oauth.access_token });
  const refreshed = await request('/oauth/token', {
    method: 'POST', headers: { Authorization: basic(client.clientId, client.clientSecret) },
    body: { grant_type: 'refresh_token', refresh_token: oauth.refresh_token },
  });
  assert.notEqual(refreshed.status, 200, JSON.stringify(refreshed.body));
  await expectRequest(401, '/auth/login', { method: 'POST', body: { email: leaver.email, password: leaver.password } });

  // Authoritative rows were written actively, not only checked lazily.
  const after = await memberRow(admin.tenantId, leaver.userId);
  assert.equal(after.session_version, before.session_version + 1);
  assert.ok(after.disabled_at);
  const [token] = await sql('SELECT revoked_at FROM authentication.api_tokens WHERE tenant_id = $1 AND id = $2', [admin.tenantId, issued.id]);
  assert.ok(token.revoked_at);
  const grants = await sql('SELECT status, revoked_at FROM oauth_grants WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, leaver.userId]);
  assert.deepEqual(grants.map(({ status }) => status), ['revoked']);
  const live = await sql(`SELECT count(*)::int AS n FROM oauth_tokens WHERE tenant_id = $1 AND revoked_at IS NULL
    AND grant_id IN (SELECT id FROM oauth_grants WHERE tenant_id = $1 AND user_id = $2)`, [admin.tenantId, leaver.userId]);
  assert.equal(live[0].n, 0);
  const audit = await sql("SELECT action FROM tenant_audit_events WHERE tenant_id = $1 AND target_id = $2 ORDER BY created_at, action",
    [admin.tenantId, leaver.userId]);
  assert.deepEqual(audit.map(({ action }) => action).sort(),
    ['member.access_revoked', 'member.deactivation_completed', 'member.responsibility_transfer', 'tenant.member.disabled']);
});

test('B2B-S1-02 no preset transferee: access revoked first, items queued, admins notified, no default recipient', async (t) => {
  const { admin, leaver, recipient, adminToken } = await setup();
  const otherAdmin = await provision({ tenantId: admin.tenantId, isAdmin: true });
  const session = await login(leaver);
  const { record, base } = await assignedRecord(adminToken, leaver.userId);

  const result = await expectRequest(201, disablePath(leaver.userId), { method: 'POST', token: adminToken });
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.status, 'deactivation_pending_transfer');
  assert.deepEqual(result.transfer, { transferred: 0, queued: 1 });
  // Pending work never keeps access alive.
  await expectRequest(401, '/tenant/directory', { token: session });
  await expectRequest(401, '/auth/login', { method: 'POST', body: { email: leaver.email, password: leaver.password } });
  // The task is kept with its original responsible subject: not deleted,
  // not reassigned, and no administrator picked as recipient.
  assert.deepEqual(await activeAssignees(admin.tenantId, record.id), [leaver.userId]);
  const queue = await expectRequest(200, '/tenant/member-transfer-exceptions?status=open', { token: adminToken });
  assert.equal(queue.items.length, 1);
  assert.equal(queue.items[0].userId, leaver.userId);
  assert.equal(queue.items[0].recordId, record.id);
  assert.equal(queue.items[0].reason, 'no_preset_transferee');
  // Both active administrators are notified (system notification).
  const notified = await sql(`SELECT user_id FROM notifications WHERE tenant_id = $1 AND rule_key = 'MEMBER_TRANSFER_EXCEPTION' ORDER BY user_id`,
    [admin.tenantId]);
  assert.deepEqual(notified.map(({ user_id: id }) => id), [admin.userId, otherAdmin.userId].sort());
  const directory = await expectRequest(200, '/tenant/directory', { token: adminToken });
  const listed = directory.members.find(({ id }) => id === leaver.userId);
  assert.equal(listed.status, 'deactivation_pending_transfer');
  assert.match(listed.label, /待转交/);
  // Repeat disable is idempotent: no second queue row, no second notification.
  const repeat = await expectRequest(201, disablePath(leaver.userId), { method: 'POST', token: adminToken });
  assert.equal(repeat.alreadyDeactivated, true);
  assert.equal(repeat.openExceptions, 1);
  assert.equal((await expectRequest(200, '/tenant/member-transfer-exceptions?status=open', { token: adminToken })).items.length, 1);

  // Administrator-chosen handover resolves the queue -> inactive.
  await expectRequest(400, '/tenant/users/' + leaver.userId + '/transfer', {
    method: 'POST', token: adminToken, body: { toUserId: leaver.userId },
  });
  const resolved = await expectRequest(201, '/tenant/users/' + leaver.userId + '/transfer', {
    method: 'POST', token: adminToken, body: { toUserId: recipient.userId },
  });
  assert.deepEqual(resolved, { status: 'inactive', transferred: 1, failed: [] });
  assert.deepEqual(await activeAssignees(admin.tenantId, record.id), [recipient.userId]);
  const [closed] = (await expectRequest(200, '/tenant/member-transfer-exceptions?status=resolved&userId=' + leaver.userId, { token: adminToken })).items;
  assert.equal(closed.resolution, 'transferred');
  assert.equal(closed.resolvedToUserId, recipient.userId);
  const { events } = await expectRequest(200, base + '/records/' + record.id + '/history', { token: adminToken });
  assert.ok(events.some(({ kind }) => kind === 'workflow-reassigned'), 'history keeps the handover event');
  assert.equal((await memberRow(admin.tenantId, leaver.userId)).status, 'inactive');
});

test('B2B-S1-03 preset transferee receives the items automatically and the member becomes inactive', async () => {
  const { admin, leaver, recipient, adminToken } = await setup();
  const { record } = await assignedRecord(adminToken, leaver.userId);
  // Validation: self, unknown and inactive targets are refused.
  await expectRequest(400, '/tenant/users/' + leaver.userId + '/transferee', { method: 'PUT', token: adminToken, body: { transfereeUserId: leaver.userId } });
  await expectRequest(400, '/tenant/users/' + leaver.userId + '/transferee', { method: 'PUT', token: adminToken, body: { transfereeUserId: randomUUID() } });
  await expectRequest(200, '/tenant/users/' + leaver.userId + '/transferee', { method: 'PUT', token: adminToken, body: { transfereeUserId: recipient.userId } });
  const preview = await expectRequest(200, disablePath(leaver.userId), { token: adminToken });
  assert.equal(preview.transferee, 'valid');
  assert.deepEqual(preview.assignments.map(({ id }) => id), [record.id]);

  const result = await expectRequest(201, disablePath(leaver.userId), { method: 'POST', token: adminToken });
  assert.equal(result.status, 'inactive');
  assert.deepEqual(result.transfer, { transferred: 1, queued: 0 });
  assert.deepEqual(await activeAssignees(admin.tenantId, record.id), [recipient.userId]);
  const [event] = await sql(`SELECT reason, assignee_ids FROM workflow_events WHERE tenant_id = $1 AND app_id = $2
    AND reason = 'member-deactivation-transfer'`, [admin.tenantId, record.appId]);
  assert.deepEqual(event.assignee_ids, [recipient.userId]);
  assert.equal((await expectRequest(200, '/tenant/member-transfer-exceptions?userId=' + leaver.userId, { token: adminToken })).items.length, 0);
  const notified = await sql(`SELECT count(*)::int AS n FROM notifications WHERE tenant_id = $1 AND rule_key = 'MEMBER_TRANSFER_EXCEPTION'`, [admin.tenantId]);
  assert.equal(notified[0].n, 0);
});

test('B2B-S1-04 an unavailable preset transferee is never replaced by an administrator', async () => {
  const { admin, leaver, recipient, adminToken } = await setup();
  const { record } = await assignedRecord(adminToken, leaver.userId);
  await expectRequest(200, '/tenant/users/' + leaver.userId + '/transferee', { method: 'PUT', token: adminToken, body: { transfereeUserId: recipient.userId } });
  // The preset transferee leaves first.
  assert.equal((await expectRequest(201, disablePath(recipient.userId), { method: 'POST', token: adminToken })).status, 'inactive');
  const preview = await expectRequest(200, disablePath(leaver.userId), { token: adminToken });
  assert.equal(preview.transferee, 'unavailable');
  const result = await expectRequest(201, disablePath(leaver.userId), { method: 'POST', token: adminToken });
  assert.equal(result.status, 'deactivation_pending_transfer');
  assert.deepEqual(result.transfer, { transferred: 0, queued: 1 });
  assert.deepEqual(await activeAssignees(admin.tenantId, record.id), [leaver.userId]);
  const [item] = (await expectRequest(200, '/tenant/member-transfer-exceptions?status=open&userId=' + leaver.userId, { token: adminToken })).items;
  assert.equal(item.reason, 'preset_transferee_unavailable');
  // A inactive member cannot be chosen as preset transferee either.
  const other = await provision({ tenantId: admin.tenantId });
  await expectRequest(400, '/tenant/users/' + other.userId + '/transferee', { method: 'PUT', token: adminToken, body: { transfereeUserId: recipient.userId } });
});

test('B2B-S1-05 an item handed over through the ordinary workflow path settles the state machine', async () => {
  const { admin, leaver, recipient, adminToken } = await setup();
  const { record, base } = await assignedRecord(adminToken, leaver.userId);
  assert.equal((await expectRequest(201, disablePath(leaver.userId), { method: 'POST', token: adminToken })).status, 'deactivation_pending_transfer');
  const current = await expectRequest(200, base + '/records/' + record.id, { token: adminToken });
  await expectRequest(201, base + '/records/' + record.id + '/workflow/handoff', {
    method: 'POST', token: adminToken, body: { revision: current.revision, fromUserId: leaver.userId, toUserId: recipient.userId },
  });
  assert.equal((await memberRow(admin.tenantId, leaver.userId)).status, 'inactive');
  const [item] = (await expectRequest(200, '/tenant/member-transfer-exceptions?userId=' + leaver.userId, { token: adminToken })).items;
  assert.equal(item.status, 'resolved');
  assert.equal(item.resolution, 'transferred');
});

test('B2B-S1-06 reactivate restores access for new sign-ins only; revoked credentials stay revoked', async () => {
  const { admin, leaver, adminToken } = await setup();
  const { record } = await assignedRecord(adminToken, leaver.userId);
  const oldSession = await login(leaver);
  const ownApp = await createApp(oldSession, 'leaverapp');
  const issued = await expectRequest(201, '/apps/' + ownApp.id + '/tokens', { method: 'POST', token: oldSession, body: { label: 'mine', actions: ['view'] } });
  await expectRequest(409, '/tenant/users/' + leaver.userId + '/reactivate', { method: 'POST', token: adminToken });
  assert.equal((await expectRequest(201, disablePath(leaver.userId), { method: 'POST', token: adminToken })).status, 'deactivation_pending_transfer');

  const result = await expectRequest(201, '/tenant/users/' + leaver.userId + '/reactivate', { method: 'POST', token: adminToken });
  assert.deepEqual(result, { status: 'active', previousStatus: 'deactivation_pending_transfer', exceptionsClosed: 1 });
  const row = await memberRow(admin.tenantId, leaver.userId);
  assert.equal(row.status, 'active');
  assert.equal(row.disabled_at, null);
  // The member is responsible again; the queue item is closed as reactivated.
  assert.deepEqual(await activeAssignees(admin.tenantId, record.id), [leaver.userId]);
  const [item] = (await expectRequest(200, '/tenant/member-transfer-exceptions?userId=' + leaver.userId, { token: adminToken })).items;
  assert.equal(item.resolution, 'reactivated');
  await expectRequest(401, '/apps/' + ownApp.id + '/records', { token: oldSession });
  await expectRequest(401, '/apps/' + ownApp.id + '/records', { token: issued.token });
  const fresh = await login(leaver);
  await expectRequest(200, '/apps/' + ownApp.id + '/records', { token: fresh });

  // inactive -> active works as well.
  const second = await provision({ tenantId: admin.tenantId });
  assert.equal((await expectRequest(201, disablePath(second.userId), { method: 'POST', token: adminToken })).status, 'inactive');
  const back = await expectRequest(201, '/tenant/users/' + second.userId + '/reactivate', { method: 'POST', token: adminToken });
  assert.equal(back.previousStatus, 'inactive');
  await login(second);
  const audit = await sql("SELECT count(*)::int AS n FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'member.reactivated'", [admin.tenantId]);
  assert.equal(audit[0].n, 2);
});

test('B2B-S1-07 the database keeps status and the access marker consistent', async () => {
  const { admin, leaver } = await setup();
  await assert.rejects(sql('UPDATE tenant_members SET disabled_at = now() WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, leaver.userId]),
    /tenant_members_status_access_check/);
  await assert.rejects(sql("UPDATE tenant_members SET status = 'inactive' WHERE tenant_id = $1 AND user_id = $2", [admin.tenantId, leaver.userId]),
    /tenant_members_status_access_check/);
  await assert.rejects(sql("UPDATE tenant_members SET status = 'gone', disabled_at = now() WHERE tenant_id = $1 AND user_id = $2", [admin.tenantId, leaver.userId]),
    /tenant_members_status_check/);
  await assert.rejects(sql('UPDATE tenant_members SET transferee_user_id = user_id WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, leaver.userId]),
    /tenant_members_transferee_self_check/);
});
