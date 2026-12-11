'use strict';
// B2-B segment 3 -- X-S6 SCIM 2.0 (frozen closure ①-⑤, contracts ①/②).
// Local standard SCIM request set (create / query / filter / paging / PATCH /
// deactivate / conflict) against the real API. This is protocol
// interoperability evidence only: it is NOT the Microsoft Entra acceptance
// (closure ⑤), which needs a real Entra tenant and stays open.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { createApp, expectRequest, login, provision, request } = require('./support.cjs');

const apiUrl = process.env.TEST_API_URL ?? 'http://api:3000';
const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';
const PASSWORD = 'Valid-Passw0rd!x';

async function sql(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

async function scim(method, path, token, body, headers = {}) {
  const response = await fetch(new URL('/scim/v2' + path, apiUrl), {
    method,
    headers: { 'x-forwarded-for': '127.0.0.1', ...(token && { Authorization: 'Bearer ' + token }),
      ...(body !== undefined && { 'Content-Type': 'application/scim+json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const text = await response.text();
  return { status: response.status, type: response.headers.get('content-type'), requestId: response.headers.get('x-request-id'),
    location: response.headers.get('location'), body: text ? JSON.parse(text) : null };
}

const unique = (prefix) => prefix + randomUUID().slice(0, 8);

async function setup() {
  const admin = await provision({ isAdmin: true });
  const session = await login(admin);
  await expectRequest(200, '/tenant/users/' + admin.userId + '/provisioning-permission', { method: 'PUT', token: session, body: { granted: true } });
  const created = await expectRequest(201, '/tenant/scim-connectors', { method: 'POST', token: session, body: { name: unique('Entra ') } });
  return { admin, session, connector: created.connector, token: created.token.secret, tokenId: created.token.id };
}

function scimUser(extra = {}) {
  const code = unique('u');
  return { schemas: [USER], userName: code + '@Contoso.example', externalId: 'oid-' + code, active: true, displayName: 'User ' + code,
    name: { givenName: 'Given', familyName: 'Family' }, emails: [{ value: code + '@contoso.example', type: 'work', primary: true }], ...extra };
}

async function createScim(token, extra) {
  const result = await scim('POST', '/Users', token, scimUser(extra));
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body;
}

const patch = (...Operations) => ({ schemas: [PATCH], Operations });
const filterPath = (expression, extra = '') => '/Users?filter=' + encodeURIComponent(expression) + extra;

function assertScimError(result, status, scimType) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.match(result.type, /^application\/scim\+json/);
  assert.deepEqual(result.body.schemas, [ERROR]);
  assert.equal(result.body.status, String(status));
  if (scimType !== undefined) assert.equal(result.body.scimType, scimType);
}

async function auditRows(tenantId, action) {
  return sql('SELECT actor_id, target_id, detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = $2 ORDER BY created_at, id', [tenantId, action]);
}

function state(code, name, props = {}) {
  return { id: randomUUID(), code, name, initial: false, terminal: false, assignees: [], ...props };
}

async function assignedRecord(adminToken, assigneeId) {
  const app = await createApp(adminToken, unique('wf'));
  const base = '/apps/' + app.id;
  const send = (path, body, method = 'POST', status = 201) => expectRequest(status, path, { token: adminToken, method, body });
  const assigned = state('assigned', 'Assigned', { initial: true, assignees: [{ kind: 'user', id: assigneeId }] });
  await send(base + '/workflow/draft', { states: [assigned], actions: [] }, 'PUT', 200);
  await send(base + '/workflow/publish');
  await send(base + '/workflow/enabled', { enabled: true }, 'PATCH', 200);
  const record = await send(base + '/records', { data: {} });
  return { app, record };
}

async function activeAssignees(tenantId, recordId) {
  return (await sql('SELECT user_id FROM workflow_assignments WHERE tenant_id = $1 AND record_id = $2 AND active ORDER BY user_id',
    [tenantId, recordId])).map(({ user_id: id }) => id);
}

// Closure ① (frozen X-S6 scope): Users only, truthful discovery documents.
test('B2B-S3-01 discovery declares Users only; Groups / Bulk / .search answer an explicit SCIM "not supported"', async () => {
  const { token } = await setup();
  const config = await scim('GET', '/ServiceProviderConfig', token);
  assert.equal(config.status, 200);
  assert.match(config.type, /^application\/scim\+json/);
  assert.equal(config.body.patch.supported, true);
  assert.equal(config.body.filter.supported, true);
  assert.equal(config.body.filter.maxResults, 200);
  assert.equal(config.body.bulk.supported, false);
  assert.equal(config.body.changePassword.supported, false);
  assert.equal(config.body.etag.supported, false);
  assert.equal(config.body.sort.supported, true);
  assert.equal(config.body.authenticationSchemes[0].type, 'oauthbearertoken');
  const types = await scim('GET', '/ResourceTypes', token);
  assert.equal(types.body.totalResults, 1);
  assert.deepEqual(types.body.Resources.map(({ id, endpoint, schema }) => [id, endpoint, schema]), [['User', '/Users', USER]]);
  assertScimError(await scim('GET', '/ResourceTypes/Group', token), 404);
  const schemas = await scim('GET', '/Schemas', token);
  assert.deepEqual(schemas.body.Resources.map(({ id }) => id), [USER], 'no Group schema is declared');
  const names = schemas.body.Resources[0].attributes.map(({ name }) => name);
  for (const absent of ['password', 'groups', 'phoneNumbers', 'roles', 'x509Certificates']) assert.ok(!names.includes(absent), absent + ' is not declared');
  for (const present of ['userName', 'name', 'displayName', 'active', 'emails']) assert.ok(names.includes(present), present);
  // Counter-examples: capability outside the declaration is refused explicitly.
  for (const [method, path, body] of [['GET', '/Groups'], ['POST', '/Groups', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], displayName: 'g' }],
    ['GET', '/Groups/' + randomUUID()], ['PATCH', '/Groups/' + randomUUID(), patch({ op: 'add', path: 'members', value: [] })],
    ['POST', '/Bulk', { schemas: ['urn:ietf:params:scim:api:messages:2.0:BulkRequest'], Operations: [] }],
    ['POST', '/Users/.search', { schemas: ['urn:ietf:params:scim:api:messages:2.0:SearchRequest'] }], ['GET', '/Me']]) {
    const result = await scim(method, path, token, body);
    assertScimError(result, 501);
    assert.match(result.body.detail, /not supported/);
  }
});

// Closure ③: independent SCIM credential, permission-gated, machine entrance.
test('B2B-S3-02 SCIM token: provisioning permission, shown once, hash only, closed route mapping both ways', async () => {
  const admin = await provision({ isAdmin: true });
  const session = await login(admin);
  // An administrator without the explicit permission cannot manage connectors.
  const refused = await request('/tenant/scim-connectors', { method: 'POST', token: session, body: { name: 'Entra' } });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code ?? refused.body.message?.code, 'provisioning_permission_required');
  // Only an active administrator can hold the permission.
  const member = await provision({ tenantId: admin.tenantId });
  await expectRequest(400, '/tenant/users/' + member.userId + '/provisioning-permission', { method: 'PUT', token: session, body: { granted: true } });
  await expectRequest(200, '/tenant/users/' + admin.userId + '/provisioning-permission', { method: 'PUT', token: session, body: { granted: true } });
  const created = await expectRequest(201, '/tenant/scim-connectors', { method: 'POST', token: session, body: { name: 'Entra prod' } });
  const secret = created.token.secret;
  assert.match(secret, /^sbs1_[A-Za-z0-9_-]{43}$/);
  const listed = await expectRequest(200, '/tenant/scim-connectors', { token: session });
  assert.equal(listed.connectors.length, 1);
  assert.equal(JSON.stringify(listed).includes(secret), false, 'the secret is never listed');
  assert.equal(listed.connectors[0].tokens[0].lastUsedAt, null);
  const [stored] = await sql('SELECT secret_hash, expires_at FROM authentication.scim_tokens WHERE tenant_id = $1', [admin.tenantId]);
  assert.match(stored.secret_hash, /^[a-f0-9]{64}$/);
  assert.notEqual(stored.secret_hash, secret);
  assert.ok(stored.expires_at, 'every SCIM token expires');
  assert.equal((await scim('GET', '/Users', secret)).status, 200);
  const [used] = await sql('SELECT last_used_at FROM authentication.scim_tokens WHERE id = $1', [created.token.id]);
  assert.ok(used.last_used_at, 'last use is recorded');
  // Machine entrance: a browser session, an application token or a directory
  // management token is refused on SCIM routes ...
  assertScimError(await scim('GET', '/Users', session), 401);
  assertScimError(await scim('GET', '/Users', undefined), 401);
  const directory = await expectRequest(201, '/tenant/directory-tokens', { method: 'POST', token: session, body: { label: 'dir', scopes: ['directory.users.read', 'directory.users.write'] } });
  assertScimError(await scim('GET', '/Users', directory.token), 401);
  const app = await createApp(session, unique('a'));
  const appToken = await expectRequest(201, '/apps/' + app.id + '/tokens', { method: 'POST', token: session, body: { label: 'app', actions: ['view'] } });
  assertScimError(await scim('GET', '/Users', appToken.token), 401);
  // ... and a SCIM token is refused everywhere else (User API, tenant
  // administration incl. its own management, application routes).
  await expectRequest(401, '/directory/users', { token: secret });
  await expectRequest(401, '/tenant/directory', { token: secret });
  await expectRequest(401, '/tenant/scim-connectors', { token: secret });
  await expectRequest(401, '/apps/' + app.id + '/records', { token: secret });
  // A directory token can neither manage connectors nor grant the permission.
  await expectRequest(401, '/tenant/scim-connectors', { method: 'POST', token: directory.token, body: { name: 'x' } });
  await expectRequest(401, '/tenant/users/' + admin.userId + '/provisioning-permission', { method: 'PUT', token: directory.token, body: { granted: true } });
  // Issuance is audited without the secret.
  const [issued] = await auditRows(admin.tenantId, 'scim_token.issued');
  assert.equal(issued.detail.tokenId, created.token.id);
  assert.equal(issued.detail.connector.name, 'Entra prod');
});

test('B2B-S3-03 SCIM token lifecycle: rotation overlap, immediate rotation, revoke, expiry, disable, permission loss, issuer deactivation', async () => {
  const { admin, session, connector, token, tokenId } = await setup();
  const base = '/tenant/scim-connectors/' + connector.id;
  // Rotation with a 2 hour overlap: both tokens work, the old one now
  // expires within the window (shortened, never lengthened).
  const rotated = await expectRequest(201, base + '/rotate', { method: 'POST', token: session, body: { overlapHours: 2 } });
  assert.deepEqual(rotated.previousTokenIds, [tokenId]);
  const second = rotated.token.secret;
  assert.notEqual(second, token);
  assert.equal((await scim('GET', '/Users', token)).status, 200, 'old token valid inside the overlap window');
  assert.equal((await scim('GET', '/Users', second)).status, 200);
  const [old] = await sql("SELECT expires_at <= now() + interval '2 hours 1 minute' AS shortened, rotated_from FROM authentication.scim_tokens WHERE id = $1", [tokenId]);
  assert.equal(old.shortened, true);
  const [fresh] = await sql('SELECT rotated_from FROM authentication.scim_tokens WHERE id = $1', [rotated.token.id]);
  assert.equal(fresh.rotated_from, tokenId);
  // Expiry can never be lengthened (DB guard), and an expired token is dead.
  await assert.rejects(sql("UPDATE authentication.scim_tokens SET expires_at = now() + interval '10 years' WHERE id = $1", [tokenId]), /only be shortened/);
  await sql("UPDATE authentication.scim_tokens SET expires_at = now() - interval '1 second' WHERE id = $1", [tokenId]);
  assertScimError(await scim('GET', '/Users', token), 401);
  // overlapHours 0 = revoke the previous token at once.
  const third = await expectRequest(201, base + '/rotate', { method: 'POST', token: session, body: { overlapHours: 0 } });
  assertScimError(await scim('GET', '/Users', second), 401);
  assert.equal((await scim('GET', '/Users', third.token.secret)).status, 200);
  // Explicit revoke.
  await expectRequest(201, base + '/tokens/' + third.token.id + '/revoke', { method: 'POST', token: session });
  assertScimError(await scim('GET', '/Users', third.token.secret), 401);
  // Permission withdrawal stops the issuer's tokens on the next request.
  const fourth = await expectRequest(201, base + '/rotate', { method: 'POST', token: session, body: {} });
  await expectRequest(200, '/tenant/users/' + admin.userId + '/provisioning-permission', { method: 'PUT', token: session, body: { granted: false } });
  assertScimError(await scim('GET', '/Users', fourth.token.secret), 401);
  await expectRequest(403, base + '/rotate', { method: 'POST', token: session, body: {} });
  await expectRequest(200, '/tenant/users/' + admin.userId + '/provisioning-permission', { method: 'PUT', token: session, body: { granted: true } });
  assert.equal((await scim('GET', '/Users', fourth.token.secret)).status, 200);
  // Connector disable revokes every token of the connector.
  const disabled = await expectRequest(201, base + '/disable', { method: 'POST', token: session });
  // The live token plus the expired (never revoked) first token.
  assert.equal(disabled.revokedTokens, 2);
  assert.equal((await sql('SELECT count(*)::int AS n FROM authentication.scim_tokens WHERE connector_id = $1 AND revoked_at IS NULL', [connector.id]))[0].n, 0);
  assertScimError(await scim('GET', '/Users', fourth.token.secret), 401);
  await expectRequest(409, base + '/rotate', { method: 'POST', token: session, body: {} });
  // Issuer deactivation (same seg1 merge point) revokes SCIM tokens it issued.
  const other = await provision({ tenantId: admin.tenantId, isAdmin: true });
  const otherSession = await login(other);
  await expectRequest(200, '/tenant/users/' + other.userId + '/provisioning-permission', { method: 'PUT', token: session, body: { granted: true } });
  const owned = await expectRequest(201, '/tenant/scim-connectors', { method: 'POST', token: otherSession, body: { name: unique('Other ') } });
  const receipt = await expectRequest(201, '/tenant/users/' + other.userId + '/disable', { method: 'POST', token: session });
  assert.equal(receipt.revoked.scimTokens, 1);
  assertScimError(await scim('GET', '/Users', owned.token.secret), 401);
  // Audit trail of the lifecycle never contains a secret.
  const rows = await sql("SELECT detail::text AS detail FROM tenant_audit_events WHERE tenant_id = $1 AND action LIKE 'scim%'", [admin.tenantId]);
  assert.ok(rows.length >= 6);
  for (const secret of [token, second, third.token.secret, fourth.token.secret, owned.token.secret]) {
    assert.ok(rows.every(({ detail }) => !detail.includes(secret)), 'no token secret in audit');
  }
  assert.ok(rows.every(({ detail }) => !detail.includes('sbs1_')));
});

// Closure ②: externally managed account without a local password.
test('B2B-S3-04 create: no local password, never returns or accepts one; binding by immutable id + connector externalId; audited', async () => {
  const { admin, connector, token } = await setup();
  const input = scimUser();
  const created = await scim('POST', '/Users', token, input, { 'client-request-id': 'entra-req-1' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.match(created.type, /^application\/scim\+json/);
  assert.equal(created.location, '/scim/v2/Users/' + created.body.id);
  assert.equal(created.body.userName, input.userName, 'client spelling of userName is preserved');
  assert.equal(created.body.externalId, input.externalId);
  assert.equal(created.body.active, true);
  assert.equal(created.body.password, undefined);
  assert.ok(created.body.meta.created && created.body.meta.lastModified);
  // The SCIM id is the immutable internal member id.
  const [user] = await sql('SELECT login_name, email FROM users WHERE tenant_id = $1 AND id = $2', [admin.tenantId, created.body.id]);
  assert.equal(user.login_name, input.userName.toLowerCase());
  const [binding] = await sql('SELECT connector_id, external_id, user_name FROM scim_users WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, created.body.id]);
  assert.deepEqual(binding, { connector_id: connector.id, external_id: input.externalId, user_name: input.userName });
  // No credential row at all: no default password exists, login is impossible.
  assert.equal((await sql('SELECT 1 FROM authentication.login_credentials WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, created.body.id])).length, 0);
  assert.equal((await request('/auth/login', { method: 'POST', body: { email: input.emails[0].value, password: 'anything-at-all' } })).status, 401);
  const [memberCreated] = (await auditRows(admin.tenantId, 'member.created')).filter(({ target_id: id }) => id === created.body.id);
  assert.equal(memberCreated.detail.externallyManaged, true);
  assert.equal(memberCreated.detail.localPassword, false);
  assert.equal(memberCreated.detail.credential.kind, 'scim-token');
  // Audit: connector identity, operation, target, result, correlated request id.
  const [audit] = await auditRows(admin.tenantId, 'scim.user.create');
  assert.equal(audit.actor_id, admin.userId);
  assert.equal(audit.target_id, created.body.id);
  assert.equal(audit.detail.result, 'success');
  assert.equal(audit.detail.connector.id, connector.id);
  assert.equal(audit.detail.connector.name, connector.name);
  assert.equal(audit.detail.requestId, created.requestId);
  assert.equal(audit.detail.clientRequestId, 'entra-req-1');
  assert.equal(audit.detail.credential.kind, 'scim-token');
  assert.equal(JSON.stringify(audit.detail).includes(token), false);
  // Counter-examples: a password is never accepted through SCIM.
  assertScimError(await scim('POST', '/Users', token, scimUser({ password: 'P@ssw0rd-from-idp' })), 400, 'invalidValue');
  assertScimError(await scim('PATCH', '/Users/' + created.body.id, token, patch({ op: 'replace', path: 'password', value: 'P@ssw0rd-1' })), 400, 'invalidValue');
  assertScimError(await scim('PATCH', '/Users/' + created.body.id, token, patch({ op: 'replace', value: { password: 'P@ssw0rd-1' } })), 400, 'invalidValue');
  assertScimError(await scim('PUT', '/Users/' + created.body.id, token, { ...input, password: 'P@ssw0rd-1' }), 400, 'invalidValue');
  assert.equal((await sql('SELECT 1 FROM authentication.login_credentials WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, created.body.id])).length, 0);
  // Missing e-mail / invalid userName are explicit invalidValue errors.
  assertScimError(await scim('POST', '/Users', token, { schemas: [USER], userName: unique('n') }), 400, 'invalidValue');
  assertScimError(await scim('POST', '/Users', token, scimUser({ userName: 'has space' })), 400, 'invalidValue');
});

// Closure ④: conflict and idempotency semantics.
test('B2B-S3-05 conflicts are 409 uniqueness (audited as failures); repeated PUT / PATCH / DELETE are idempotent', async () => {
  const { admin, session, token } = await setup();
  const first = await createScim(token);
  const again = scimUser();
  // Same userName with different case -> uniqueness (userName is case-insensitive).
  assertScimError(await scim('POST', '/Users', token, { ...again, userName: first.userName.toUpperCase() }), 409, 'uniqueness');
  // Same externalId on the same connector -> uniqueness.
  assertScimError(await scim('POST', '/Users', token, { ...again, externalId: first.externalId }), 409, 'uniqueness');
  // Same e-mail -> uniqueness.
  assertScimError(await scim('POST', '/Users', token, { ...again, emails: [{ value: first.emails[0].value.toUpperCase(), type: 'work' }] }), 409, 'uniqueness');
  // A pre-existing local member: conflict, and it is not exposed to SCIM.
  const local = await expectRequest(201, '/tenant/users', { method: 'POST', token: session, body: {
    email: unique('l') + '@example.test', loginName: unique('local'), displayName: 'Local', password: PASSWORD } });
  assertScimError(await scim('POST', '/Users', token, { ...again, userName: local.loginName }), 409, 'uniqueness');
  assert.equal((await scim('GET', filterPath('userName eq "' + local.loginName + '"'), token)).body.totalResults, 0);
  assertScimError(await scim('GET', '/Users/' + local.id, token), 404);
  const failures = (await auditRows(admin.tenantId, 'scim.user.create')).filter(({ detail }) => detail.result === 'failure');
  assert.equal(failures.length, 4);
  assert.ok(failures.every(({ detail }) => detail.status === 409 && detail.scimType === 'uniqueness' && detail.requestId && detail.connector.id));
  assert.equal((await sql('SELECT count(*)::int AS n FROM scim_users WHERE tenant_id = $1', [admin.tenantId]))[0].n, 1, 'nothing half-written');
  // PUT of the same representation twice: same result, no attribute change.
  const representation = { schemas: [USER], userName: first.userName, externalId: first.externalId, active: true,
    displayName: first.displayName, name: first.name, emails: first.emails };
  const put1 = await scim('PUT', '/Users/' + first.id, token, representation);
  const put2 = await scim('PUT', '/Users/' + first.id, token, representation);
  assert.equal(put1.status, 200);
  assert.deepEqual(put2.body, put1.body);
  const puts = await auditRows(admin.tenantId, 'scim.user.replace');
  assert.deepEqual(puts.map(({ detail }) => detail.changes), [[], []]);
  // PATCH active=false twice: the deactivation chain runs once.
  const off = patch({ op: 'replace', path: 'active', value: false });
  assert.equal((await scim('PATCH', '/Users/' + first.id, token, off)).body.active, false);
  assert.equal((await scim('PATCH', '/Users/' + first.id, token, off)).body.active, false);
  assert.equal((await auditRows(admin.tenantId, 'member.access_revoked')).filter(({ target_id: id }) => id === first.id).length, 1);
  // DELETE twice: first 204, then the resource is gone (404).
  assert.equal((await scim('DELETE', '/Users/' + first.id, token)).status, 204);
  assertScimError(await scim('DELETE', '/Users/' + first.id, token), 404);
  // Unknown and malformed ids are simply not found.
  assertScimError(await scim('GET', '/Users/' + randomUUID(), token), 404);
  assertScimError(await scim('PATCH', '/Users/not-an-id"', token, off), 404);
});

// Closure ④: standard filter and pagination; connector isolation.
test('B2B-S3-06 query: filters (case rules, and/or/not, value paths), invalid filters, paging, sorting, connector isolation', async () => {
  const { session, token } = await setup();
  const users = [];
  for (let index = 0; index < 5; index += 1) users.push(await createScim(token, { displayName: 'Paged ' + index }));
  const [a, b] = users;
  const total = async (expression) => {
    const result = await scim('GET', filterPath(expression), token);
    assert.equal(result.status, 200, expression + ' ' + JSON.stringify(result.body));
    return result.body.totalResults;
  };
  assert.equal(await total('userName eq "' + a.userName.toUpperCase() + '"'), 1, 'userName is case-insensitive');
  assert.equal(await total('externalId eq "' + a.externalId + '"'), 1);
  assert.equal(await total('externalId eq "' + a.externalId.toUpperCase() + '"'), 0, 'externalId is case-exact');
  assert.equal(await total('userName eq "' + a.userName + '" or userName eq "' + b.userName + '"'), 2);
  assert.equal(await total('userName eq "' + a.userName + '" and active eq true'), 1);
  assert.equal(await total('not (userName eq "' + a.userName + '")'), 4);
  assert.equal(await total('emails[type eq "work"].value eq "' + a.emails[0].value + '"'), 1);
  assert.equal(await total('emails.value co "contoso"'), 5);
  assert.equal(await total('displayName sw "paged"'), 5);
  assert.equal(await total('name.familyName eq "family"'), 5);
  assert.equal(await total('meta.created gt "2000-01-01T00:00:00Z"'), 5);
  assert.equal(await total('id eq "' + a.id + '"'), 1);
  assertScimError(await scim('GET', filterPath('title eq "boss"'), token), 400, 'invalidFilter');
  assertScimError(await scim('GET', filterPath('userName xx "a"'), token), 400, 'invalidFilter');
  assertScimError(await scim('GET', filterPath('userName eq'), token), 400, 'invalidFilter');
  assertScimError(await scim('GET', filterPath('(userName eq "a"'), token), 400, 'invalidFilter');
  // Pagination (1-based startIndex, count) with stable totals.
  const page1 = await scim('GET', '/Users?startIndex=1&count=2', token);
  const page3 = await scim('GET', '/Users?startIndex=5&count=2', token);
  assert.deepEqual([page1.body.totalResults, page1.body.itemsPerPage, page1.body.startIndex, page1.body.Resources.length], [5, 2, 1, 2]);
  assert.deepEqual([page3.body.totalResults, page3.body.startIndex, page3.body.Resources.length], [5, 5, 1]);
  const seen = new Set();
  for (let start = 1; start <= 5; start += 2) {
    for (const user of (await scim('GET', '/Users?startIndex=' + start + '&count=2', token)).body.Resources) seen.add(user.id);
  }
  assert.equal(seen.size, 5, 'paging visits every user exactly once');
  const zero = await scim('GET', '/Users?count=0', token);
  assert.deepEqual([zero.body.totalResults, zero.body.Resources.length], [5, 0]);
  assert.ok((await scim('GET', '/Users?count=5000', token)).body.itemsPerPage <= 200, 'count is capped at maxResults');
  assertScimError(await scim('GET', '/Users?count=abc', token), 400, 'invalidValue');
  const sorted = await scim('GET', '/Users?sortBy=displayName&sortOrder=descending', token);
  assert.deepEqual(sorted.body.Resources.map(({ displayName }) => displayName), ['Paged 4', 'Paged 3', 'Paged 2', 'Paged 1', 'Paged 0']);
  const projected = await scim('GET', '/Users/' + a.id + '?attributes=userName', token);
  assert.equal(projected.body.userName, a.userName);
  assert.equal(projected.body.displayName, undefined);
  // Connector isolation: another connector of the same tenant sees nothing.
  const otherConnector = await expectRequest(201, '/tenant/scim-connectors', { method: 'POST', token: session, body: { name: unique('Second ') } });
  const other = otherConnector.token.secret;
  assert.equal((await scim('GET', '/Users', other)).body.totalResults, 0);
  assertScimError(await scim('GET', '/Users/' + a.id, other), 404);
  assertScimError(await scim('PATCH', '/Users/' + a.id, other, patch({ op: 'replace', path: 'active', value: false })), 404);
  // externalId uniqueness is per connector: the second connector may reuse it
  // only for a different account (userName / e-mail still tenant-unique).
  const reuse = await scim('POST', '/Users', other, scimUser({ externalId: a.externalId }));
  assert.equal(reuse.status, 201, JSON.stringify(reuse.body));
});

// Closure ④: PATCH, including Microsoft Entra's operation spellings.
test('B2B-S3-07 PATCH: Entra-style ops, value paths, userName / e-mail change through the shared rules, admin targets reserved', async () => {
  const { admin, session, token } = await setup();
  const user = await createScim(token);
  const path = '/Users/' + user.id;
  const newMail = unique('m') + '@contoso.example';
  const newName = unique('renamed') + '@Contoso.example';
  const patched = await scim('PATCH', path, token, patch(
    { op: 'Replace', path: 'displayName', value: 'Renamed' },
    { op: 'Replace', path: 'emails[type eq "work"].value', value: newMail },
    { op: 'Replace', path: 'name.givenName', value: 'Neo' },
    { op: 'Add', path: 'externalId', value: 'oid-new-' + user.id },
    { op: 'Replace', path: 'userName', value: newName },
  ));
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.displayName, 'Renamed');
  assert.equal(patched.body.emails[0].value, newMail);
  assert.equal(patched.body.name.givenName, 'Neo');
  assert.equal(patched.body.name.familyName, 'Family');
  assert.equal(patched.body.externalId, 'oid-new-' + user.id);
  assert.equal(patched.body.userName, newName);
  assert.equal(patched.body.id, user.id, 'the SCIM id never changes');
  const [row] = await sql('SELECT login_name, email, display_name FROM users WHERE tenant_id = $1 AND id = $2', [admin.tenantId, user.id]);
  assert.deepEqual(row, { login_name: newName.toLowerCase(), email: newMail, display_name: 'Renamed' });
  // Written through TenantAdminService (its own audit events, SCIM-attributed).
  for (const action of ['member.code_changed', 'member.email_changed', 'member.updated']) {
    const [event] = (await auditRows(admin.tenantId, action)).filter(({ target_id: id }) => id === user.id);
    assert.ok(event, action);
    assert.equal(event.detail.credential.kind, 'scim-token');
  }
  const [patchAudit] = await auditRows(admin.tenantId, 'scim.user.patch');
  assert.deepEqual(patchAudit.detail.changes.sort(), ['displayName', 'emails', 'externalId', 'name', 'userName']);
  // Entra sends boolean values as strings in some configurations.
  const off = await scim('PATCH', path, token, patch({ op: 'Replace', path: 'active', value: 'False' }));
  assert.equal(off.body.active, false);
  const on = await scim('PATCH', path, token, { schemas: [PATCH], Operations: [{ op: 'replace', value: { active: 'True' } }] });
  assert.equal(on.body.active, true);
  // Removing the required userName is a SCIM error, not a silent change.
  const removal = await scim('PATCH', path, token, patch({ op: 'remove', path: 'userName' }));
  assert.equal(removal.status, 400, JSON.stringify(removal.body));
  assert.equal((await scim('GET', path, token)).body.userName, newName);
  // A tenant administrator is never changed through SCIM (closure ⑤ of X-S5).
  await sql('UPDATE tenant_members SET is_admin = true WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, user.id]);
  assertScimError(await scim('PATCH', path, token, patch({ op: 'replace', path: 'active', value: false })), 403);
  assertScimError(await scim('DELETE', path, token), 403);
  const [member] = await sql('SELECT status FROM tenant_members WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, user.id]);
  assert.equal(member.status, 'active');
  void session;
});

// Closure ① (U-01): active=false / DELETE run the segment 1 chain.
test('B2B-S3-08 deactivation through SCIM: access revoked first, preset transferee, exception queue, reactivate, DELETE keeps the member', async () => {
  const { admin, session, token } = await setup();
  // A SCIM account with local sign-in enabled through an invitation, so a
  // live session exists to be revoked.
  const leaver = await createScim(token);
  const invite = await expectRequest(201, '/tenant/users/' + leaver.id + '/local-login-invitation', { method: 'POST', token: session });
  await expectRequest(200, '/auth/local-login/accept', { method: 'POST', body: { token: invite.token, password: PASSWORD } });
  const leaverSession = await login({ email: leaver.emails[0].value, password: PASSWORD });
  await expectRequest(200, '/auth/profile', { token: leaverSession });
  // With a preset transferee the pending work moves automatically.
  const transferee = await provision({ tenantId: admin.tenantId });
  await expectRequest(200, '/tenant/users/' + leaver.id + '/transferee', { method: 'PUT', token: session, body: { transfereeUserId: transferee.userId } });
  const { record } = await assignedRecord(session, leaver.id);
  const off = await scim('PATCH', '/Users/' + leaver.id, token, patch({ op: 'Replace', path: 'active', value: 'False' }));
  assert.equal(off.status, 200);
  assert.equal(off.body.active, false);
  assert.equal((await request('/auth/profile', { token: leaverSession })).status, 401, 'session revoked at once');
  assert.equal((await request('/auth/login', { method: 'POST', body: { email: leaver.emails[0].value, password: PASSWORD } })).status, 401);
  assert.deepEqual(await activeAssignees(admin.tenantId, record.id), [transferee.userId]);
  const [settled] = await sql('SELECT status FROM tenant_members WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, leaver.id]);
  assert.equal(settled.status, 'inactive');
  const [receipt] = (await auditRows(admin.tenantId, 'scim.user.patch')).filter(({ detail }) => detail.deactivation);
  assert.equal(receipt.detail.deactivation.revoked.clientCertificates, 0, 'X-S1 merged: real revoked count (none held)');
  assert.equal(receipt.detail.deactivation.transfer.transferred, 1);
  // Reactivation through SCIM restores access for new sign-ins.
  const on = await scim('PATCH', '/Users/' + leaver.id, token, patch({ op: 'replace', path: 'active', value: true }));
  assert.equal(on.body.active, true);
  await login({ email: leaver.emails[0].value, password: PASSWORD });
  // Without a preset transferee: exception queue + administrator notice, no
  // default recipient, the task is kept with its original owner.
  const second = await createScim(token);
  const pending = await assignedRecord(session, second.id);
  const deleted = await scim('DELETE', '/Users/' + second.id, token);
  assert.equal(deleted.status, 204);
  assert.deepEqual(await activeAssignees(admin.tenantId, pending.record.id), [second.id], 'workflow task neither deleted nor given to an administrator');
  const [member] = await sql('SELECT status, disabled_at FROM tenant_members WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, second.id]);
  assert.equal(member.status, 'deactivation_pending_transfer');
  assert.ok(member.disabled_at);
  const queue = await expectRequest(200, '/tenant/member-transfer-exceptions?userId=' + second.id, { token: session });
  assert.equal(queue.items.length, 1);
  assert.equal(queue.items[0].reason, 'no_preset_transferee');
  const notices = await sql("SELECT user_id FROM notifications WHERE tenant_id = $1 AND rule_key = 'MEMBER_TRANSFER_EXCEPTION' AND payload->>'userId' = $2", [admin.tenantId, second.id]);
  assert.deepEqual(notices.map(({ user_id: id }) => id), [admin.userId]);
  // DELETE never removes the member or its history; SCIM just answers 404.
  assert.equal((await sql('SELECT 1 FROM users WHERE tenant_id = $1 AND id = $2', [admin.tenantId, second.id])).length, 1);
  assertScimError(await scim('GET', '/Users/' + second.id, token), 404);
  const [binding] = await sql('SELECT deprovisioned_at FROM scim_users WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, second.id]);
  assert.ok(binding.deprovisioned_at);
  const [deleteAudit] = await auditRows(admin.tenantId, 'scim.user.delete');
  assert.equal(deleteAudit.target_id, second.id);
  assert.equal(deleteAudit.detail.result, 'success');
  assert.equal(deleteAudit.detail.deactivation.transfer.queued, 1);
});

// Closure ②: local sign-in only by explicit administrator enablement.
test('B2B-S3-09 local sign-in: explicit admin invitation, member sets own password, one-time, never via tokens', async () => {
  const { admin, session, token } = await setup();
  const user = await createScim(token);
  const invite = await expectRequest(201, '/tenant/users/' + user.id + '/local-login-invitation', { method: 'POST', token: session });
  assert.match(invite.token, /^sbi1_[A-Za-z0-9_-]{43}$/);
  const [stored] = await sql('SELECT token_hash, status FROM member_local_login_invitations WHERE tenant_id = $1 AND id = $2', [admin.tenantId, invite.invitationId]);
  assert.notEqual(stored.token_hash, invite.token);
  assert.equal(stored.status, 'pending');
  // Re-issuing supersedes the earlier invitation.
  const reissued = await expectRequest(201, '/tenant/users/' + user.id + '/local-login-invitation', { method: 'POST', token: session });
  await expectRequest(404, '/auth/local-login/accept', { method: 'POST', body: { token: invite.token, password: PASSWORD } });
  // Tenant password policy applies to the member's own choice.
  await expectRequest(400, '/auth/local-login/accept', { method: 'POST', body: { token: reissued.token, password: 'short' } });
  await expectRequest(200, '/auth/local-login/accept', { method: 'POST', body: { token: reissued.token, password: PASSWORD } });
  await login({ email: user.emails[0].value, password: PASSWORD });
  await expectRequest(404, '/auth/local-login/accept', { method: 'POST', body: { token: reissued.token, password: PASSWORD } });
  await expectRequest(409, '/tenant/users/' + user.id + '/local-login-invitation', { method: 'POST', token: session });
  // SCIM still never shows a password.
  assert.equal((await scim('GET', '/Users/' + user.id, token)).body.password, undefined);
  // Machine credentials cannot enable local sign-in.
  const second = await createScim(token);
  await expectRequest(401, '/tenant/users/' + second.id + '/local-login-invitation', { method: 'POST', token });
  const directory = await expectRequest(201, '/tenant/directory-tokens', { method: 'POST', token: session, body: { label: 'dir', scopes: ['directory.users.write'] } });
  await expectRequest(401, '/tenant/users/' + second.id + '/local-login-invitation', { method: 'POST', token: directory.token });
  const [enabled] = await auditRows(admin.tenantId, 'member.local_login_enabled');
  assert.equal(enabled.target_id, user.id);
  const rows = await sql('SELECT detail::text AS detail FROM tenant_audit_events WHERE tenant_id = $1', [admin.tenantId]);
  assert.ok(rows.every(({ detail }) => !detail.includes(reissued.token) && !detail.includes(PASSWORD)), 'no invitation secret or password in audit');
});
