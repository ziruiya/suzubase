'use strict';
// B2-B segment 2 -- X-S5 User API (frozen closure ①-⑤, contract ②).
// Locks: directory management token as an independent credential type with
// fixed scopes (application tokens can never be upgraded by rewriting a
// scope / prefix), high-privilege isolation, internal-id axis with code
// locators and the dedicated code-change operation, DELETE = deactivation
// (seg1 chain), relationship endpoints (organization membership, role
// assignment, service permissions), the kintone compatibility adapter,
// directory CSV (atomic default with mid-file rollback, explicit partial
// mode with dependency protection, preflight / preview / error download /
// duplicate-submission guard / idempotent retry) and the U-06 auth order.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { createApp, expectRequest, login, provision, request } = require('./support.cjs');

const apiUrl = process.env.TEST_API_URL ?? 'http://api:3000';
const PASSWORD = 'Valid-Passw0rd!x';
const ALL_SCOPES = ['directory.users.read', 'directory.users.write', 'directory.organizations.read', 'directory.organizations.write',
  'directory.groups.read', 'directory.groups.write', 'directory.csv.import', 'directory.csv.export'];

async function sql(text, params, url = process.env.ADMIN_DATABASE_URL) {
  const client = new Client({ connectionString: url });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

async function raw(path, token) {
  const response = await fetch(new URL(path, apiUrl), {
    headers: { 'x-forwarded-for': '127.0.0.1', Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10000),
  });
  return { status: response.status, text: await response.text(), type: response.headers.get('content-type') };
}

const unique = (prefix) => prefix + randomUUID().slice(0, 8);

async function setup(scopes = ALL_SCOPES) {
  const admin = await provision({ isAdmin: true });
  const session = await login(admin);
  const issued = await expectRequest(201, '/tenant/directory-tokens', { method: 'POST', token: session, body: { label: 'migration', scopes } });
  return { admin, session, token: issued.token, issued };
}

async function newMember(token, extra = {}) {
  const code = unique('u');
  const user = await expectRequest(201, '/directory/users', { method: 'POST', token, body: {
    email: code + '@example.test', loginName: code, displayName: 'User ' + code, password: PASSWORD, ...extra,
  } });
  return user;
}

async function audit(tenantId, action) {
  return sql('SELECT actor_id, target_id, detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = $2 ORDER BY created_at, id', [tenantId, action]);
}

test('B2B-S2-01 directory token: separate credential, shown once, fixed scopes, closed route mapping', async () => {
  const { admin, session, token, issued } = await setup();
  assert.match(token, /^sbd1_[A-Za-z0-9_-]{43}$/);
  const list = await expectRequest(200, '/tenant/directory-tokens', { token: session });
  assert.equal(list.tokens.length, 1);
  assert.equal(list.tokens[0].token, undefined, 'the secret is never listed');
  assert.deepEqual(list.tokens[0].scopes, ALL_SCOPES);
  const [stored] = await sql('SELECT secret_hash FROM authentication.directory_tokens WHERE tenant_id = $1', [admin.tenantId]);
  assert.notEqual(stored.secret_hash, token, 'only the lookup hash is stored');
  // Usable on directory routes, and stamped as used.
  await expectRequest(200, '/directory/users', { token });
  const [used] = await sql('SELECT last_used_at FROM authentication.directory_tokens WHERE id = $1', [issued.id]);
  assert.ok(used.last_used_at);
  // Refused everywhere else: tenant administration, app routes, and it can
  // never mint or list directory tokens itself.
  await expectRequest(401, '/tenant/directory', { token });
  await expectRequest(401, '/tenant/directory-tokens', { token });
  await expectRequest(401, '/tenant/directory-tokens', { method: 'POST', token, body: { label: 'x', scopes: ALL_SCOPES } });
  const app = await createApp(session, 'dirapp');
  await expectRequest(401, '/apps/' + app.id + '/records', { token });
  // Unknown scope strings are rejected at issuance.
  await expectRequest(400, '/tenant/directory-tokens', { method: 'POST', token: session, body: { label: 'x', scopes: ['directory.admin.write'] } });
  // Revocation is immediate.
  await expectRequest(201, '/tenant/directory-tokens/' + issued.id + '/revoke', { method: 'POST', token: session });
  await expectRequest(401, '/directory/users', { token });
  assert.equal((await audit(admin.tenantId, 'directory_token.issued')).length, 1);
  assert.equal((await audit(admin.tenantId, 'directory_token.revoked')).length, 1);
});

test('B2B-S2-02 scope-escalation counter-examples: an application token can never act as a directory token', async () => {
  const { admin, session } = await setup();
  const app = await createApp(session, 'escalate');
  const appToken = await expectRequest(201, '/apps/' + app.id + '/tokens', { method: 'POST', token: session, body: { label: 'app', actions: ['view'] } });
  // 1. The application token is refused on every directory route.
  await expectRequest(401, '/directory/users', { token: appToken.token });
  await expectRequest(401, '/directory/compat/v1/users.json', { token: appToken.token });
  // 2. Directory scopes cannot be requested for an application token.
  await expectRequest(400, '/apps/' + app.id + '/tokens', { method: 'POST', token: session, body: { label: 'x', actions: ['directory.users.read'] } });
  // 3. Rewriting the scope / prefix of the token string does not help.
  await expectRequest(401, '/directory/users', { token: appToken.token.replace(/^sb1_/, 'sbd1_') });
  // 4. Rewriting the stored scopes / actions is impossible for the runtime role.
  await assert.rejects(sql("UPDATE authentication.api_tokens SET actions = '[\"directory.users.write\"]'::jsonb WHERE id = $1", [appToken.id], process.env.DATABASE_URL));
  await assert.rejects(sql("UPDATE authentication.directory_tokens SET scopes = '[\"directory.users.write\"]'::jsonb WHERE tenant_id = $1", [admin.tenantId], process.env.DATABASE_URL));
  // 5. A directory token only serves the scopes fixed at issuance.
  const readOnly = await expectRequest(201, '/tenant/directory-tokens', { method: 'POST', token: session, body: { label: 'ro', scopes: ['directory.users.read'] } });
  await expectRequest(200, '/directory/users', { token: readOnly.token });
  const denied = await expectRequest(403, '/directory/users', { method: 'POST', token: readOnly.token, body: {
    email: unique('x') + '@example.test', loginName: unique('x'), displayName: 'X', password: PASSWORD } });
  assert.equal(denied.code, 'directory_scope_required');
  await expectRequest(403, '/directory/organizations', { token: readOnly.token });
  // 6. The token lives only while its issuer is an active tenant administrator.
  await sql('UPDATE tenant_members SET is_admin = false WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, admin.userId]);
  await expectRequest(401, '/directory/users', { token: readOnly.token });
});

test('B2B-S2-03 high-privilege isolation: no administrator elevation, administrators untouchable by directory tokens', async () => {
  const { admin, session, token } = await setup();
  const other = await provision({ tenantId: admin.tenantId, isAdmin: true });
  const member = await newMember(token);
  // The service set has no administrator flag; unknown keys are rejected.
  await expectRequest(400, '/directory/users/' + member.id + '/services', { method: 'PUT', token, body: { isAdmin: true } });
  const services = await expectRequest(200, '/directory/users/' + member.id + '/services', { method: 'PUT', token, body: { canCreateApps: true } });
  assert.equal(services.services.canCreateApps, true);
  const [row] = await sql('SELECT is_admin FROM tenant_members WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, member.id]);
  assert.equal(row.is_admin, false);
  // Administrators: no deactivation / change through a directory token.
  for (const [method, path, body] of [
    ['DELETE', '/directory/users/' + other.userId], ['POST', '/directory/users/' + other.userId + '/deactivate'],
    ['PATCH', '/directory/users/' + other.userId, { displayName: 'Renamed' }],
    ['PUT', '/directory/users/' + other.userId + '/services', { canCreateApps: false }],
    ['PUT', '/directory/users/' + other.userId + '/groups', { groupIds: [] }],
  ]) {
    const refused = await expectRequest(403, path, { method, token, body });
    assert.equal(refused.code, 'directory_admin_target_reserved', method + ' ' + path);
  }
  const [still] = await sql('SELECT status FROM tenant_members WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, other.userId]);
  assert.equal(still.status, 'active');
  // An interactive administrator session keeps that ability.
  await expectRequest(200, '/directory/users/' + other.userId, { method: 'PATCH', token: session, body: { displayName: 'Renamed' } });
});

test('B2B-S2-04 internal id axis + code locators; dedicated code change with uniqueness, concurrency guard and audit', async () => {
  const { admin, session, token, issued } = await setup();
  const sales = await expectRequest(201, '/directory/organizations', { method: 'POST', token, body: { name: 'Sales', parentId: null, code: 'sales' } });
  await expectRequest(201, '/directory/organizations', { method: 'POST', token, body: { name: 'Ops', parentId: null, code: 'ops' } });
  const dup = await expectRequest(409, '/directory/organizations', { method: 'POST', token, body: { name: 'Again', parentId: null, code: 'sales' } });
  assert.equal(dup.code, 'directory_code_duplicate');
  const member = await newMember(token, { organizationId: sales.id });
  assert.deepEqual(member.primaryOrganization, { id: sales.id, code: 'sales' });
  // Code locator on the list endpoint.
  const byCode = await expectRequest(200, '/directory/organizations?codes=sales', { token });
  assert.deepEqual(byCode.organizations.map(({ id }) => id), [sales.id]);
  // Stale expected code -> 409, duplicate -> 409, nothing changed.
  const stale = await expectRequest(409, '/directory/organizations/' + sales.id + '/code', { method: 'PUT', token, body: { expectedCode: 'old', newCode: 'sales-jp' } });
  assert.equal(stale.code, 'directory_code_conflict');
  assert.equal(stale.currentCode, 'sales');
  const taken = await expectRequest(409, '/directory/organizations/' + sales.id + '/code', { method: 'PUT', token, body: { expectedCode: 'sales', newCode: 'ops' } });
  assert.equal(taken.code, 'directory_code_duplicate');
  // Concurrent changes: exactly one wins, the other sees the stale code.
  const attempts = await Promise.all(['sales-a', 'sales-b'].map((newCode) => request('/directory/organizations/' + sales.id + '/code',
    { method: 'PUT', token, body: { expectedCode: 'sales', newCode } })));
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [200, 409]);
  const winner = attempts.find(({ status }) => status === 200).body.code;
  // Membership follows the immutable id, not the code.
  const after = await expectRequest(200, '/directory/users/' + member.id, { token });
  assert.deepEqual(after.primaryOrganization, { id: sales.id, code: winner });
  const events = await audit(admin.tenantId, 'organization.code_changed');
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.from, 'sales');
  assert.equal(events[0].detail.credential.kind, 'directory-token');
  assert.equal(events[0].detail.credential.tokenId, issued.id);
  // User code (login name) change: login works with the new code only.
  const newCode = unique('renamed');
  await expectRequest(200, '/directory/users/' + member.id + '/code', { method: 'PUT', token, body: { expectedCode: member.code, newCode } });
  await expectRequest(200, '/auth/login', { method: 'POST', body: { loginName: newCode, password: PASSWORD } });
  await expectRequest(401, '/auth/login', { method: 'POST', body: { loginName: member.code, password: PASSWORD } });
  // Group code change through the session path too (same rule).
  const group = await expectRequest(201, '/directory/groups', { method: 'POST', token: session, body: { name: 'Approvers', code: 'approvers' } });
  await expectRequest(200, '/directory/groups/' + group.id + '/code', { method: 'PUT', token: session, body: { expectedCode: 'approvers', newCode: 'approvers-2' } });
  assert.equal((await audit(admin.tenantId, 'group.code_changed')).length, 1);
});

test('B2B-S2-05 DELETE = deactivation (seg1 chain), deactivate / reactivate, OpenAPI states it', async () => {
  const { admin, session, token, issued } = await setup();
  const member = await newMember(token);
  const memberSession = await login({ email: member.email, password: PASSWORD });
  const result = await expectRequest(200, '/directory/users/' + member.id, { method: 'DELETE', token });
  assert.equal(result.disabled, true);
  assert.equal(result.status, 'inactive');
  assert.ok(result.revoked, 'phase-1 revocation receipt');
  // Not deleted: the user row and membership stay, access is gone.
  const [row] = await sql('SELECT m.status, u.id FROM users u JOIN tenant_members m ON m.tenant_id = u.tenant_id AND m.user_id = u.id WHERE u.tenant_id = $1 AND u.id = $2',
    [admin.tenantId, member.id]);
  assert.equal(row.status, 'inactive');
  await expectRequest(401, '/auth/profile', { token: memberSession });
  await expectRequest(401, '/auth/login', { method: 'POST', body: { email: member.email, password: PASSWORD } });
  const listed = await expectRequest(200, '/directory/users?ids=' + member.id, { token });
  assert.equal(listed.users[0].valid, false);
  // Reactivate restores access for new sign-ins.
  await expectRequest(201, '/directory/users/' + member.id + '/reactivate', { method: 'POST', token });
  await login({ email: member.email, password: PASSWORD });
  await expectRequest(201, '/directory/users/' + member.id + '/deactivate', { method: 'POST', token });
  // The compatibility DELETE users.json has the same semantics.
  const second = await newMember(token);
  const compat = await expectRequest(200, '/directory/compat/v1/users.json', { method: 'DELETE', token, body: { codes: [second.code] } });
  assert.equal(compat.semantics, 'deactivation');
  assert.deepEqual(compat.users, [{ code: second.code, status: 'inactive' }]);
  assert.equal((await sql('SELECT count(*)::int AS n FROM users WHERE tenant_id = $1 AND id = $2', [admin.tenantId, second.id]))[0].n, 1);
  // The deactivation chain also revokes directory tokens of a departing issuer.
  const issuer = await provision({ tenantId: admin.tenantId, isAdmin: true });
  const issuerSession = await login(issuer);
  const own = await expectRequest(201, '/tenant/directory-tokens', { method: 'POST', token: issuerSession, body: { label: 'leaver', scopes: ['directory.users.read'] } });
  const disabled = await expectRequest(201, '/tenant/users/' + issuer.userId + '/disable', { method: 'POST', token: session });
  assert.equal(disabled.revoked.directoryTokens, 1);
  await expectRequest(401, '/directory/users', { token: own.token });
  assert.ok(issued.id);
  // OpenAPI makes the DELETE semantics explicit.
  const docs = await (await fetch(new URL('/docs-json', apiUrl))).json();
  assert.match(docs.paths['/directory/users/{id}'].delete.description, /DELETE = DEACTIVATION, NOT DELETION/);
  assert.match(docs.paths['/directory/compat/v1/users.json'].delete.description, /DEACTIVATION, NOT DELETION/);
});

test('B2B-S2-06 relationships: organization membership, role (group) assignment, service permissions, group members', async () => {
  const { admin, token } = await setup();
  const org = await expectRequest(201, '/directory/organizations', { method: 'POST', token, body: { name: 'Dev', parentId: null, code: 'dev' } });
  const g1 = await expectRequest(201, '/directory/groups', { method: 'POST', token, body: { name: 'Leads', code: 'leads' } });
  const g2 = await expectRequest(201, '/directory/groups', { method: 'POST', token, body: { name: 'Reviewers', code: 'reviewers' } });
  const a = await newMember(token);
  const b = await newMember(token);
  await expectRequest(200, '/directory/users/' + a.id + '/organization', { method: 'PUT', token, body: { organizationId: org.id } });
  assert.deepEqual((await expectRequest(200, '/directory/organizations/' + org.id + '/users', { token })).users.map(({ id }) => id), [a.id]);
  const roles = await expectRequest(200, '/directory/users/' + a.id + '/groups', { method: 'PUT', token, body: { groupIds: [g1.id, g2.id] } });
  assert.deepEqual(roles.groups.map(({ code }) => code).sort(), ['leads', 'reviewers']);
  await expectRequest(200, '/directory/users/' + a.id + '/groups', { method: 'PUT', token, body: { groupIds: [g2.id] } });
  assert.deepEqual((await expectRequest(200, '/directory/users/' + a.id + '/groups', { token })).groups.map(({ code }) => code), ['reviewers']);
  await expectRequest(400, '/directory/users/' + a.id + '/groups', { method: 'PUT', token, body: { groupIds: [randomUUID()] } });
  const members = await expectRequest(200, '/directory/groups/' + g1.id + '/users', { method: 'PUT', token, body: { userIds: [a.id, b.id] } });
  assert.deepEqual(members.userIds, [a.id, b.id].sort());
  assert.equal((await expectRequest(200, '/directory/groups/' + g1.id + '/users', { token })).users.length, 2);
  const services = await expectRequest(200, '/directory/users/' + b.id + '/services', { method: 'PUT', token, body: { canManageRecycleBin: true } });
  assert.deepEqual(services.services, { canCreateApps: false, canManageRecycleBin: true, canReadArchivedFields: false });
  // Compatibility adapter: the same relationships by code.
  const compatGroups = await expectRequest(200, '/directory/compat/v1/user/groups.json', { method: 'PUT', token, body: { code: b.code, groups: [{ code: 'reviewers' }] } });
  assert.deepEqual(compatGroups.groups.map(({ code }) => code), ['reviewers']);
  const compatOrg = await expectRequest(200, '/directory/compat/v1/user/organizations.json?code=' + a.code, { token });
  assert.deepEqual(compatOrg.organizations.map(({ code }) => code), ['dev']);
  await expectRequest(200, '/directory/compat/v1/user/organizations.json', { method: 'PUT', token, body: { code: b.code, organizations: [{ code: 'dev' }] } });
  const services2 = await expectRequest(200, '/directory/compat/v1/user/services.json?code=' + b.code, { token });
  assert.equal(services2.services.canManageRecycleBin, true);
  const unknown = await expectRequest(404, '/directory/compat/v1/user/groups.json', { method: 'PUT', token, body: { code: b.code, groups: [{ code: 'nope' }] } });
  assert.equal(unknown.code, 'directory_unknown_code');
  // Compat batch create is atomic: one bad organization code writes nothing.
  const before = (await sql('SELECT count(*)::int AS n FROM users WHERE tenant_id = $1', [admin.tenantId]))[0].n;
  await expectRequest(404, '/directory/compat/v1/users.json', { method: 'POST', token, body: { users: [
    { code: unique('c'), name: 'C1', email: unique('c') + '@example.test', password: PASSWORD },
    { code: unique('c'), name: 'C2', email: unique('c') + '@example.test', password: PASSWORD, primaryOrganization: 'missing' },
  ] } });
  assert.equal((await sql('SELECT count(*)::int AS n FROM users WHERE tenant_id = $1', [admin.tenantId]))[0].n, before);
  const okCode = unique('c');
  await expectRequest(201, '/directory/compat/v1/users.json', { method: 'POST', token, body: { users: [
    { code: okCode, name: 'C3', email: okCode + '@example.test', password: PASSWORD, primaryOrganization: 'dev' }] } });
  const got = await expectRequest(200, '/directory/compat/v1/users.json?codes=' + okCode, { token });
  assert.equal(got.users[0].primaryOrganization, 'dev');
  // Every write is audited with the directory-token attribution.
  const groupsSet = await audit(admin.tenantId, 'member.groups_set');
  assert.ok(groupsSet.length >= 2 && groupsSet.every(({ detail }) => detail.credential?.kind === 'directory-token'));
});

async function preflight(token, target, content, extra = {}) {
  return expectRequest(201, '/directory/csv/preflight', { method: 'POST', token, body: { target, content, ...extra } });
}

test('B2B-S2-07 CSV atomic default: a hard error in the middle rolls back the whole file and returns row errors', async () => {
  const { admin, token } = await setup();
  const [u1, u2, u3] = [unique('csv'), unique('csv'), unique('csv')];
  // Row 3 passes preflight but fails at write time (password policy): the
  // already-written row 2 must be rolled back too.
  const content = 'code,email,name,password\n'
    + `${u1},${u1}@example.test,One,${PASSWORD}\n`
    + `${u2},${u2}@example.test,Two,Short1!\n`
    + `${u3},${u3}@example.test,Three,${PASSWORD}\n`;
  const job = await preflight(token, 'users', content);
  assert.equal(job.status, 'previewed');
  assert.deepEqual({ create: job.preview.counts.create, error: job.preview.counts.error }, { create: 3, error: 0 });
  const rejected = await expectRequest(422, '/directory/csv/jobs/' + job.jobId + '/execute', { method: 'POST', token,
    body: { content, impactDigest: job.impactDigest } });
  assert.equal(rejected.code, 'csv_atomic_rejected');
  assert.deepEqual(rejected.errors.map(({ line }) => line), [3]);
  const written = await sql('SELECT count(*)::int AS n FROM users WHERE tenant_id = $1 AND login_name = ANY($2)', [admin.tenantId, [u1, u2, u3]]);
  assert.equal(written[0].n, 0, 'nothing of the file was written');
  assert.equal((await audit(admin.tenantId, 'member.created')).length, 0);
  const state = await expectRequest(200, '/directory/csv/jobs/' + job.jobId, { token });
  assert.equal(state.status, 'failed');
  const download = await raw('/directory/csv/jobs/' + job.jobId + '/errors', token);
  assert.equal(download.status, 200);
  assert.match(download.type, /text\/csv/);
  assert.match(download.text, /^line,column,code,message\n3,/);
  // Validation errors also block the whole file by default.
  const bad = 'code,email,name,password,organization_code\n'
    + `${u1},${u1}@example.test,One,${PASSWORD},\n`
    + `${u3},${u3}@example.test,Three,${PASSWORD},no-such-org\n`;
  const badJob = await preflight(token, 'users', bad);
  assert.deepEqual(badJob.errors.map(({ line, code }) => [line, code]), [[3, 'unknown_organization']]);
  const again = await expectRequest(422, '/directory/csv/jobs/' + badJob.jobId + '/execute', { method: 'POST', token, body: { content: bad, impactDigest: badJob.impactDigest } });
  assert.equal(again.errors.length, 1);
  assert.equal((await sql('SELECT count(*)::int AS n FROM users WHERE tenant_id = $1 AND login_name = $2', [admin.tenantId, u1]))[0].n, 0);
});

test('B2B-S2-08 CSV partial mode is explicit; each row atomic; dependants of a failed row are not written', async () => {
  const { admin, token } = await setup();
  // child depends on "broken" (invalid: unknown parent); "grandchild" depends on child.
  const content = 'code,name,parent_code\n'
    + 'root-a,Root A,\n'
    + 'broken,Broken,nowhere\n'
    + 'child,Child,broken\n'
    + 'leaf,Leaf,root-a\n';
  const job = await preflight(token, 'organizations', content);
  assert.deepEqual(job.errors.map(({ line, code }) => [line, code]), [[3, 'unknown_parent']]);
  // Default (atomic) refuses.
  await expectRequest(422, '/directory/csv/jobs/' + job.jobId + '/execute', { method: 'POST', token, body: { content, impactDigest: job.impactDigest } });
  const partialJob = await preflight(token, 'organizations', content);
  const done = await expectRequest(200, '/directory/csv/jobs/' + partialJob.jobId + '/execute', { method: 'POST', token,
    body: { content, impactDigest: partialJob.impactDigest, mode: 'partial' } });
  assert.equal(done.status, 'completed_with_errors');
  assert.equal(done.mode, 'partial');
  assert.deepEqual(done.errors.map(({ line, code }) => [line, code]), [[3, 'unknown_parent'], [4, 'dependency_failed']]);
  const orgs = await sql('SELECT code, parent_id FROM organizations WHERE tenant_id = $1 ORDER BY code', [admin.tenantId]);
  assert.deepEqual(orgs.map(({ code }) => code), ['leaf', 'root-a']);
  // Parent created in the same file before the child (order independent).
  const reversed = 'code,name,parent_code\nz-child,Z child,z-parent\nz-parent,Z parent,\n';
  const rJob = await preflight(token, 'organizations', reversed);
  await expectRequest(200, '/directory/csv/jobs/' + rJob.jobId + '/execute', { method: 'POST', token, body: { content: reversed, impactDigest: rJob.impactDigest } });
  const [link] = await sql(`SELECT p.code FROM organizations c JOIN organizations p ON p.tenant_id = c.tenant_id AND p.id = c.parent_id
    WHERE c.tenant_id = $1 AND c.code = 'z-child'`, [admin.tenantId]);
  assert.equal(link.code, 'z-parent');
  // Cycles are rejected before anything is written.
  const cycle = 'code,name,parent_code\nc1,C1,c2\nc2,C2,c1\n';
  const cJob = await preflight(token, 'organizations', cycle);
  assert.deepEqual(cJob.errors.map(({ code }) => code), ['organization_cycle', 'organization_cycle']);
});

test('B2B-S2-09 CSV preflight preview, duplicate-submission guard, idempotent retry, stale-preview protection', async () => {
  const { admin, session, token } = await setup();
  const group = await expectRequest(201, '/directory/groups', { method: 'POST', token, body: { name: 'Old', code: 'g-existing' } });
  const content = 'code,name\ng-existing,Renamed\ng-new,New\n';
  const requestKey = 'req-' + randomUUID();
  const job = await preflight(token, 'groups', content, { requestKey });
  assert.deepEqual(job.preview.rows.map(({ kind }) => kind), ['update', 'create']);
  // Same key + same content -> the same job; same key + other content -> 409.
  const again = await preflight(token, 'groups', content, { requestKey });
  assert.equal(again.jobId, job.jobId);
  assert.equal(again.replayed, true);
  const reused = await expectRequest(409, '/directory/csv/preflight', { method: 'POST', token, body: { target: 'groups', content: content + 'g-x,X\n', requestKey } });
  assert.equal(reused.code, 'csv_request_key_reused');
  // Execution must confirm the previewed impact and the same content.
  const unconfirmed = await expectRequest(409, '/directory/csv/jobs/' + job.jobId + '/execute', { method: 'POST', token, body: { content, impactDigest: '0'.repeat(64) } });
  assert.equal(unconfirmed.code, 'csv_preview_not_confirmed');
  await expectRequest(409, '/directory/csv/jobs/' + job.jobId + '/execute', { method: 'POST', token, body: { content: content + '\n', impactDigest: job.impactDigest } });
  // Executing twice (retry) writes once and replays the stored result.
  const first = await expectRequest(200, '/directory/csv/jobs/' + job.jobId + '/execute', { method: 'POST', token, body: { content, impactDigest: job.impactDigest } });
  const second = await expectRequest(200, '/directory/csv/jobs/' + job.jobId + '/execute', { method: 'POST', token, body: { content, impactDigest: job.impactDigest } });
  assert.equal(first.status, 'completed');
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  assert.deepEqual(second.result, first.result);
  assert.equal((await audit(admin.tenantId, 'group.created')).length, 2, 'g-existing + g-new, never twice');
  assert.equal((await sql('SELECT name FROM member_groups WHERE tenant_id = $1 AND id = $2', [admin.tenantId, group.id]))[0].name, 'Renamed');
  // Data changed after the preview -> the preview is stale.
  const staleContent = 'code,name\ng-new,Newer\n';
  const staleJob = await preflight(token, 'groups', staleContent);
  const [gNew] = await sql("SELECT id FROM member_groups WHERE tenant_id = $1 AND code = 'g-new'", [admin.tenantId]);
  await expectRequest(200, '/directory/groups/' + gNew.id, { method: 'PATCH', token: session, body: { name: 'Newer' } });
  const stale = await expectRequest(409, '/directory/csv/jobs/' + staleJob.jobId + '/execute', { method: 'POST', token, body: { content: staleContent, impactDigest: staleJob.impactDigest } });
  assert.equal(stale.code, 'csv_preview_stale');
  // Relationship targets + export round trip.
  const user = await newMember(token);
  const rel = `user_code,group_codes\n${user.code},g-existing;g-new\n`;
  const relJob = await preflight(token, 'user_groups', rel);
  await expectRequest(200, '/directory/csv/jobs/' + relJob.jobId + '/execute', { method: 'POST', token, body: { content: rel, impactDigest: relJob.impactDigest } });
  const exported = await raw('/directory/csv/export?target=user_groups', token);
  assert.equal(exported.status, 200);
  assert.ok(exported.text.split('\n').some((line) => line === `${user.code},g-existing;g-new`), exported.text);
  const usersCsv = await raw('/directory/csv/export?target=users', token);
  assert.match(usersCsv.text, /^code,email,name,password,organization_code\n/);
  assert.ok(!usersCsv.text.includes(PASSWORD));
  // csv scopes are separate: a users-only token cannot import.
  const narrow = await expectRequest(201, '/tenant/directory-tokens', { method: 'POST', token: session, body: { label: 'n', scopes: ['directory.users.write'] } });
  await expectRequest(403, '/directory/csv/preflight', { method: 'POST', token: narrow.token, body: { target: 'groups', content } });
  assert.equal((await raw('/directory/csv/export?target=groups', narrow.token)).status, 403);
});

test('B2B-S2-10 authentication order (U-06): token > password (not replicated) > session; SessionGuard merge point', async () => {
  const { admin, session, token } = await setup();
  const password = 'Basic ' + Buffer.from(admin.email + ':' + admin.password).toString('base64');
  const refused = await expectRequest(401, '/directory/users', { headers: { 'X-Cybozu-Authorization': password } });
  assert.equal(refused.code, 'password_auth_not_supported');
  // Token takes precedence when both are sent.
  await expectRequest(200, '/directory/users', { token, headers: { 'X-Cybozu-Authorization': password } });
  // Administrator session works; an ordinary member session does not.
  await expectRequest(200, '/directory/users', { token: session });
  const member = await provision({ tenantId: admin.tenantId });
  await expectRequest(403, '/directory/users', { token: await login(member) });
  // Tenant isolation: another tenant's token sees only its own directory.
  const other = await setup();
  const mine = await newMember(token);
  const theirs = await expectRequest(200, '/directory/users?ids=' + mine.id, { token: other.token });
  assert.deepEqual(theirs.users, []);
  await expectRequest(404, '/directory/users/' + mine.id, { token: other.token });
  // IP policy is enforced for directory tokens too (deny-before-business).
  await sql('INSERT INTO tenant_ip_policies (tenant_id, enabled, version, updated_by) VALUES ($1, true, 1, $2)', [admin.tenantId, admin.userId]);
  await sql("INSERT INTO tenant_ip_rules (tenant_id, cidr, created_by) VALUES ($1, '203.0.113.0/24', $2)", [admin.tenantId, admin.userId]);
  await expectRequest(403, '/directory/users', { token });
});
