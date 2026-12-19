// B2-G N2-F1 (plan C): tenant-scoped global-search tokens (sbg1_).
// Closed route mapping, per-request DB verification, visibility
// re-derived from the issuing member's CURRENT ACL (incl. the N1-20
// index exclusion), admin-only audited issue/revoke.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Client } = require('pg');
const { configureRuntime, expectRequest, login, provision, publish, request } = require('./support.cjs');

configureRuntime();

async function db(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function makeSearchableApp(token, code, needle) {
  const app = await expectRequest(201, '/apps', { method: 'POST', token, body: { code, name: 'App ' + code } });
  const field = await expectRequest(201, '/apps/' + app.id + '/fields', {
    method: 'POST', token, body: { name: 'name', code: 'name', type: 'text', searchMode: 'name' },
  });
  // CORE-B1: new apps start shared with the workspace; this suite crafts
  // ACLs from the pre-B1 restricted baseline, so the creator removes the
  // creation preset before the first publish.
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', {
    method: 'PUT', token: token, body: { app: [], record: [], field: [] },
  });
  await publish(token, app.id);
  const record = await expectRequest(201, '/apps/' + app.id + '/records', {
    method: 'POST', token, body: { data: { [field.fieldId]: needle } },
  });
  return { app, field, record };
}

async function sync(token) {
  return expectRequest(200, '/search/admin/sync', { method: 'POST', token, body: {} });
}

async function search(token, q) {
  return request('/search/global?' + new URLSearchParams({ q }).toString(), { token });
}

test('B2G-S2 search token: issue, closed mapping, ACL re-derivation, N1-20 exclusion, revoke', async () => {
  const admin = await provision({ isAdmin: true });
  const admin2 = await provision({ tenantId: admin.tenantId, isAdmin: true });
  const member = await provision({ tenantId: admin.tenantId });
  const adminToken = await login(admin);
  const admin2Token = await login(admin2);
  const memberToken = await login(member);

  const mine = await makeSearchableApp(adminToken, 'b2g-search-mine', 'quixotic-needle-alpha');
  await sync(adminToken);

  // Issue: administrators only, audited, secret returned exactly once.
  const denied = await request('/search/admin/tokens', { method: 'POST', token: memberToken, body: { label: 'member try' } });
  assert.equal(denied.status, 403);
  const issued = await expectRequest(201, '/search/admin/tokens', {
    method: 'POST', token: adminToken, body: { label: 'B2G probe token' },
  });
  assert.match(issued.token, /^sbg1_[A-Za-z0-9_-]{43}$/);
  assert.equal(issued.searchToken.label, 'B2G probe token');
  const searchToken = issued.token;
  await db(async (client) => {
    const { rows } = await client.query(
      "SELECT detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'search_token.issued'", [admin.tenantId]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].detail.label, 'B2G probe token');
    const stored = await client.query('SELECT secret_hash FROM authentication.search_tokens WHERE tenant_id = $1', [admin.tenantId]);
    assert.equal(stored.rows.length, 1);
    assert.ok(!stored.rows[0].secret_hash.includes(searchToken), 'only the hash is stored');
  });

  // The token searches as its issuer.
  const found = await search(searchToken, 'quixotic-needle-alpha');
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.ok(found.body.items.some((item) => item.recordId === mine.record.id));
  await db(async (client) => {
    const { rows } = await client.query(
      'SELECT last_used_at FROM authentication.search_tokens WHERE tenant_id = $1', [admin.tenantId]);
    assert.ok(rows[0].last_used_at, 'verification stamps last_used_at');
  });

  // Closed mapping in both directions.
  assert.equal((await request('/apps', { token: searchToken })).status, 401);
  assert.equal((await request('/search/admin/status', { token: searchToken })).status, 401);
  assert.equal((await request('/search/admin/tokens', { token: searchToken })).status, 401);
  assert.equal((await search('sbg1_' + 'A'.repeat(43), 'quixotic-needle-alpha')).status, 401);

  // ACL re-derivation. Tenant administrators bypass app ACLs in this
  // product (authorization.ts record scope), so while the issuer is an
  // admin the token legitimately sees every app — that IS the issuer's
  // current ACL. Demote the issuer: the SAME token now follows the
  // demoted member's plain ACL (the design difference from the SIEM
  // family — the token follows the ACL, not the admin bit).
  await db((client) => client.query(
    'UPDATE tenant_members SET is_admin = false WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, admin.userId]));
  const demoted = await search(searchToken, 'quixotic-needle-alpha');
  assert.equal(demoted.status, 200, 'demoted issuer: token follows ACL, not admin status');
  assert.ok(demoted.body.items.some((item) => item.recordId === mine.record.id),
    'the issuer still sees its own app as creator');

  // An app the ISSUER cannot view is invisible to the token; granting
  // the issuer view makes it appear — same token, no re-issue.
  const memberApp = await makeSearchableApp(memberToken, 'b2g-search-member', 'quixotic-needle-beta');
  await sync(admin2Token);
  const before = await search(searchToken, 'quixotic-needle-beta');
  assert.equal(before.status, 200);
  assert.ok(!before.body.items.some((item) => item.recordId === memberApp.record.id),
    "the admin-issued token must not see the member's private app");
  const acl = {
    app: [{ action: 'view', subject: { kind: 'user', id: admin.userId } }],
    record: [{ action: 'view', subject: { kind: 'user', id: admin.userId }, conditions: [] }],
    field: [],
  };
  await expectRequest(200, '/apps/' + memberApp.app.id + '/draft/acl', { method: 'PUT', token: memberToken, body: acl });
  await publish(memberToken, memberApp.app.id);
  await sync(admin2Token);
  const after = await search(searchToken, 'quixotic-needle-beta');
  assert.ok(after.body.items.some((item) => item.recordId === memberApp.record.id),
    'after the issuer gains view, the same token sees the app');

  // N1-20 linkage: excluding the app at the index layer removes it from
  // token results (and from session results — one foundation).
  await expectRequest(200, '/apps/' + mine.app.id + '/settings', {
    method: 'PATCH', token: admin2Token, body: { searchExcluded: true },
  });
  await sync(admin2Token);
  const excluded = await search(searchToken, 'quixotic-needle-alpha');
  assert.equal(excluded.status, 200);
  assert.ok(!excluded.body.items.some((item) => item.recordId === mine.record.id),
    'searchExcluded apps never enter token results');
  await expectRequest(200, '/apps/' + mine.app.id + '/settings', {
    method: 'PATCH', token: admin2Token, body: { searchExcluded: false },
  });
  await sync(admin2Token);

  // ...but disabling the issuer kills the token at verification.
  await db((client) => client.query(
    'UPDATE tenant_members SET is_admin = true WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, admin.userId]));
  await db((client) => client.query(
    "UPDATE tenant_members SET disabled_at = now(), status = 'inactive' WHERE tenant_id = $1 AND user_id = $2", [admin.tenantId, admin.userId]));
  assert.equal((await search(searchToken, 'quixotic-needle-alpha')).status, 401);
  await db((client) => client.query(
    "UPDATE tenant_members SET disabled_at = NULL, status = 'active', is_admin = true WHERE tenant_id = $1 AND user_id = $2", [admin.tenantId, admin.userId]));

  // Revoke: audited, immediate.
  const listed = await expectRequest(200, '/search/admin/tokens', { token: adminToken });
  assert.equal(listed.searchTokens.length, 1);
  await expectRequest(200, '/search/admin/tokens/' + issued.searchToken.id, { method: 'DELETE', token: adminToken });
  assert.equal((await search(searchToken, 'quixotic-needle-alpha')).status, 401);
  await db(async (client) => {
    const { rows } = await client.query(
      "SELECT count(*)::int AS n FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'search_token.revoked'", [admin.tenantId]);
    assert.equal(rows[0].n, 1);
  });
});
