'use strict';
// R7-J T7: OAuth 2.0 authorization server (frozen spec
// suzubase-r7-t7-spec-r1-final-freeze-20261201). Covers the brief's hard
// gates: full chain, PKCE failure without consumption, code expiry /
// replay / concurrent exchange, inexact redirect, refresh reuse family
// revocation, concurrent refresh, scope and app overreach, client
// disable and secret rotation invalidating tokens, sessionVersion
// change, guest/system subject refusal, consent CSRF, deny redirecting
// only to the verified URI, unknown-token revoke success semantics,
// audit-failure rollback, and revocation races.
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { after, before, describe, it } = require('node:test');
const { addField, configureRuntime, createApp, expectRequest, login, provision, request } = require('./support.cjs');

configureRuntime();
const apiUrl = process.env.TEST_API_URL ?? 'http://127.0.0.1:13000';
const REDIRECT = 'https://client.example/callback';
const ALL_SCOPES = ['records:view', 'records:add', 'records:edit', 'records:delete', 'comments:view', 'comments:add', 'files:view', 'schema:view', 'workflow:execute'];

const s256 = (verifier) => createHash('sha256').update(verifier, 'ascii').digest('base64url');
const basic = (clientId, secret) => 'Basic ' + Buffer.from(clientId + ':' + secret, 'utf8').toString('base64');

let admin; let adminToken; let appId; let app2Id; let fieldId;
let clientCounter = 0;

async function adminQuery(sql, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(sql, params)).rows; } finally { await client.end(); }
}

async function registerClient(scopes = ALL_SCOPES, type = 'confidential') {
  clientCounter += 1;
  return expectRequest(201, '/tenant/oauth-clients', {
    method: 'POST', token: adminToken,
    body: { name: 'Client ' + clientCounter, clientType: type, redirectUris: [REDIRECT], allowedScopes: scopes },
  });
}

async function authorize(token, client, { scopes, apps, verifier, state } = {}) {
  const useVerifier = verifier ?? randomBytes(32).toString('base64url');
  const params = new URLSearchParams({
    client_id: client.clientId, redirect_uri: REDIRECT, response_type: 'code',
    code_challenge: s256(useVerifier), code_challenge_method: 'S256',
  });
  if (scopes) params.set('scope', scopes.join(' '));
  if (apps) params.set('app_ids', apps.join(','));
  if (state) params.set('state', state);
  const consent = await expectRequest(200, '/oauth/authorize?' + params.toString(), { token });
  return { consent, verifier: useVerifier };
}

async function decide(token, consent, approve = true, appIds) {
  return request('/oauth/authorize/decision', {
    method: 'POST', token, headers: { 'x-consent-mode': 'json' },
    body: {
      transactionId: consent.transactionId, csrfToken: consent.csrfToken,
      approve, appIds: appIds ?? consent.apps.map((app) => app.id),
    },
  });
}

async function approveFlow(token, client, options = {}) {
  const { consent, verifier } = await authorize(token, client, options);
  const decision = await decide(token, consent, true, options.apps);
  assert.equal(decision.status, 200, JSON.stringify(decision.body));
  const location = new URL(decision.body.location);
  const code = location.searchParams.get('code');
  assert.ok(code, 'expected an authorization code in the redirect');
  return { code, verifier, location };
}

async function exchange(client, code, verifier, redirectUri = REDIRECT) {
  return request('/oauth/token', {
    method: 'POST', headers: { Authorization: basic(client.clientId, client.clientSecret) },
    body: { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier },
  });
}

async function fullFlow(token, client, options = {}) {
  const { code, verifier } = await approveFlow(token, client, options);
  const tokens = await exchange(client, code, verifier);
  assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
  return tokens.body;
}

async function refresh(client, refreshToken) {
  return request('/oauth/token', {
    method: 'POST', headers: { Authorization: basic(client.clientId, client.clientSecret) },
    body: { grant_type: 'refresh_token', refresh_token: refreshToken },
  });
}

describe('R7 T7 OAuth authorization server', () => {
  before(async () => {
    admin = await provision({ isAdmin: true, canCreateApps: true });
    adminToken = await login(admin);
    const app = await createApp(adminToken, 't7orders');
    appId = app.id;
    const app2 = await createApp(adminToken, 't7other');
    app2Id = app2.id;
    await addField(adminToken, appId, 'title', 'text');
    await expectRequest(201, '/apps/' + appId + '/publish', { method: 'POST', token: adminToken });
    const detail = await expectRequest(200, '/apps/' + appId, { token: adminToken });
    fieldId = detail.fields[0].fieldId;
    await expectRequest(201, '/apps/' + appId + '/records', {
      method: 'POST', token: adminToken, body: { data: { [fieldId]: 'seed record' } },
    });
  });

  it('T7-01 full chain: consent, code exchange, scoped resource access', async () => {
    const client = await registerClient();
    const tokens = await fullFlow(adminToken, client, { apps: [appId] });
    assert.equal(tokens.token_type, 'Bearer');
    assert.equal(tokens.expires_in, 3600);
    const list = await expectRequest(200, '/apps/' + appId + '/records', { token: tokens.access_token });
    assert.equal(list.items.length, 1);
    const schema = await expectRequest(200, '/apps/' + appId, { token: tokens.access_token });
    assert.equal(schema.id, appId);
    const created = await expectRequest(201, '/apps/' + appId + '/records', {
      method: 'POST', token: tokens.access_token, body: { data: { [fieldId]: 'via oauth' } },
    });
    assert.ok(created.id);
  });

  it('T7-02 scope and app overreach are refused at the resource', async () => {
    const client = await registerClient();
    const tokens = await fullFlow(adminToken, client, { scopes: ['records:view'], apps: [appId] });
    const denied = await request('/apps/' + appId + '/records', {
      method: 'POST', token: tokens.access_token, body: { data: { [fieldId]: 'nope' } },
    });
    assert.equal(denied.status, 401, JSON.stringify(denied.body));
    const otherApp = await request('/apps/' + app2Id + '/records', { token: tokens.access_token });
    assert.equal(otherApp.status, 401, JSON.stringify(otherApp.body));
    // A route outside the closed tagged set refuses OAuth credentials.
    const untagged = await request('/tenant/usage', { token: tokens.access_token });
    assert.equal(untagged.status, 401, JSON.stringify(untagged.body));
  });

  it('T7-03 wrong PKCE verifier fails without consuming the code', async () => {
    const client = await registerClient();
    const { code, verifier } = await approveFlow(adminToken, client, { apps: [appId] });
    const wrong = await exchange(client, code, 'x'.repeat(43) === verifier ? 'y'.repeat(43) : 'x'.repeat(43));
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error, 'invalid_grant');
    const retry = await exchange(client, code, verifier);
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
  });

  it('T7-04 replaying a consumed code revokes everything it issued', async () => {
    const client = await registerClient();
    const { code, verifier } = await approveFlow(adminToken, client, { apps: [appId] });
    const first = await exchange(client, code, verifier);
    assert.equal(first.status, 200);
    const alive = await request('/apps/' + appId + '/records', { token: first.body.access_token });
    assert.equal(alive.status, 200);
    const replay = await exchange(client, code, verifier);
    assert.equal(replay.status, 400);
    const dead = await request('/apps/' + appId + '/records', { token: first.body.access_token });
    assert.equal(dead.status, 401, JSON.stringify(dead.body));
    const deadRefresh = await refresh(client, first.body.refresh_token);
    assert.equal(deadRefresh.status, 400);
  });

  it('T7-05 inexact redirect URIs are refused at authorize and token time', async () => {
    const client = await registerClient();
    const params = new URLSearchParams({
      client_id: client.clientId, redirect_uri: 'https://client.example:8443/callback',
      response_type: 'code', code_challenge: s256('v'.repeat(43)), code_challenge_method: 'S256',
    });
    const refused = await request('/oauth/authorize?' + params.toString(), { token: adminToken });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    const { code, verifier } = await approveFlow(adminToken, client, { apps: [appId] });
    const mismatch = await exchange(client, code, verifier, 'https://client.example/callback/');
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.body.error, 'invalid_grant');
  });

  it('T7-06 refresh rotation works once; reuse revokes the whole family', async () => {
    const client = await registerClient();
    const tokens = await fullFlow(adminToken, client, { apps: [appId] });
    const rotated = await refresh(client, tokens.refresh_token);
    assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
    assert.notEqual(rotated.body.refresh_token, tokens.refresh_token);
    const reuse = await refresh(client, tokens.refresh_token);
    assert.equal(reuse.status, 400);
    const deadAccess = await request('/apps/' + appId + '/records', { token: rotated.body.access_token });
    assert.equal(deadAccess.status, 401, JSON.stringify(deadAccess.body));
    const deadRefresh = await refresh(client, rotated.body.refresh_token);
    assert.equal(deadRefresh.status, 400);
  });

  it('T7-07 concurrent code exchange yields exactly one success', async () => {
    const client = await registerClient();
    const { code, verifier } = await approveFlow(adminToken, client, { apps: [appId] });
    const results = await Promise.all([exchange(client, code, verifier), exchange(client, code, verifier)]);
    const successes = results.filter((result) => result.status === 200);
    assert.equal(successes.length, 1, JSON.stringify(results.map((result) => result.status)));
  });

  it('T7-08 disabling a client kills its live tokens immediately', async () => {
    const client = await registerClient();
    const tokens = await fullFlow(adminToken, client, { apps: [appId] });
    await expectRequest(200, '/apps/' + appId + '/records', { token: tokens.access_token });
    await expectRequest(201, '/tenant/oauth-clients/' + client.id + '/disable', { method: 'POST', token: adminToken });
    const dead = await request('/apps/' + appId + '/records', { token: tokens.access_token });
    assert.equal(dead.status, 401);
    const tokenCall = await refresh(client, tokens.refresh_token);
    assert.equal(tokenCall.status, 401);
  });

  it('T7-09 secret rotation revokes grants and rejects the old secret', async () => {
    const client = await registerClient();
    const tokens = await fullFlow(adminToken, client, { apps: [appId] });
    const rotated = await expectRequest(201, '/tenant/oauth-clients/' + client.id + '/rotate-secret', { method: 'POST', token: adminToken });
    const dead = await request('/apps/' + appId + '/records', { token: tokens.access_token });
    assert.equal(dead.status, 401);
    const oldSecret = await refresh(client, tokens.refresh_token);
    assert.equal(oldSecret.status, 401);
    const fresh = await fullFlow(adminToken, { ...client, clientSecret: rotated.clientSecret }, { apps: [appId] });
    assert.ok(fresh.access_token);
  });

  it('T7-10 a sessionVersion change invalidates the grant', async () => {
    const client = await registerClient();
    const tokens = await fullFlow(adminToken, client, { apps: [appId] });
    await expectRequest(200, '/apps/' + appId + '/records', { token: tokens.access_token });
    // Password changes and TOTP changes increment session_version in
    // tenant_members; bumping the column is the same state change.
    await adminQuery('UPDATE tenant_members SET session_version = session_version + 1 WHERE tenant_id = $1 AND user_id = $2', [admin.tenantId, admin.userId]);
    const dead = await request('/apps/' + appId + '/records', { token: tokens.access_token });
    assert.equal(dead.status, 401, JSON.stringify(dead.body));
    // The bump also ends the admin's own session; sign back in for the
    // remaining tests.
    adminToken = await login(admin);
  });

  it('T7-11 non-member subjects cannot authorize', async () => {
    const guest = await provision({ tenantId: admin.tenantId });
    const guestToken = await login(guest);
    // Flip the membership kind after sign-in: the session stays valid,
    // so the refusal must come from the consent-time member-kind gate.
    await adminQuery("UPDATE tenant_members SET member_kind = 'guest', can_create_apps = false, is_admin = false, organization_id = NULL WHERE tenant_id = $1 AND user_id = $2", [guest.tenantId, guest.userId]);
    const client = await registerClient();
    const params = new URLSearchParams({
      client_id: client.clientId, redirect_uri: REDIRECT, response_type: 'code',
      code_challenge: s256('v'.repeat(43)), code_challenge_method: 'S256',
    });
    const refused = await request('/oauth/authorize?' + params.toString(), { token: guestToken });
    // Two layers refuse: the platform guest gate answers 403 for
    // non-guest routes; if a guest-kind session ever reached the
    // consent handler, its member-kind gate answers 400. Either way no
    // consent transaction may be created for a guest.
    assert.ok([400, 403].includes(refused.status), JSON.stringify(refused.body));
    const transactions = await adminQuery(
      'SELECT COUNT(*)::int AS count FROM oauth_consent_transactions WHERE tenant_id = $1 AND user_id = $2',
      [guest.tenantId, guest.userId]);
    assert.equal(transactions[0].count, 0);
  });

  it('T7-12 consent CSRF mismatch and deny semantics', async () => {
    const client = await registerClient();
    const { consent } = await authorize(adminToken, client, { apps: [appId], state: 'state-123' });
    const forged = await request('/oauth/authorize/decision', {
      method: 'POST', token: adminToken, headers: { 'x-consent-mode': 'json' },
      body: { transactionId: consent.transactionId, csrfToken: 'csrf_' + 'z'.repeat(40), approve: true, appIds: [appId] },
    });
    assert.equal(forged.status, 400, JSON.stringify(forged.body));
    const denied = await decide(adminToken, consent, false);
    assert.equal(denied.status, 200);
    const location = new URL(denied.body.location);
    assert.equal(location.origin + location.pathname, REDIRECT);
    assert.equal(location.searchParams.get('error'), 'access_denied');
    assert.equal(location.searchParams.get('state'), 'state-123');
    assert.equal(location.searchParams.get('code'), null);
  });

  it('T7-13 revoke: own access dies, refresh revokes the family, unknown tokens still succeed', async () => {
    const client = await registerClient();
    const tokens = await fullFlow(adminToken, client, { apps: [appId] });
    const unknown = await request('/oauth/revoke', {
      method: 'POST', headers: { Authorization: basic(client.clientId, client.clientSecret) },
      body: { token: 'sbo1_' + 'u'.repeat(40) },
    });
    assert.equal(unknown.status, 200);
    assert.deepEqual(unknown.body, { revoked: true });
    const revokeAccess = await request('/oauth/revoke', {
      method: 'POST', headers: { Authorization: basic(client.clientId, client.clientSecret) },
      body: { token: tokens.access_token },
    });
    assert.equal(revokeAccess.status, 200);
    const dead = await request('/apps/' + appId + '/records', { token: tokens.access_token });
    assert.equal(dead.status, 401);
    // The refresh token still works after its access token was revoked.
    const rotated = await refresh(client, tokens.refresh_token);
    assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
    const revokeRefresh = await request('/oauth/revoke', {
      method: 'POST', headers: { Authorization: basic(client.clientId, client.clientSecret) },
      body: { token: rotated.body.refresh_token },
    });
    assert.equal(revokeRefresh.status, 200);
    const familyDead = await request('/apps/' + appId + '/records', { token: rotated.body.access_token });
    assert.equal(familyDead.status, 401);
  });

  it('T7-14 an audit failure rolls the consent decision back', async () => {
    const client = await registerClient();
    const { consent } = await authorize(adminToken, client, { apps: [appId] });
    await adminQuery('REVOKE INSERT ON tenant_audit_events FROM suzubase_runtime');
    try {
      const failed = await decide(adminToken, consent, true);
      assert.equal(failed.status, 500, JSON.stringify(failed.body));
    } finally {
      await adminQuery('GRANT INSERT ON tenant_audit_events TO suzubase_runtime');
    }
    const grants = await adminQuery(
      'SELECT COUNT(*)::int AS count FROM oauth_grants WHERE tenant_id = $1 AND client_row_id = $2',
      [admin.tenantId, client.id]);
    assert.equal(grants[0].count, 0);
    // The transaction survived undecided: deciding again now succeeds.
    const retried = await decide(adminToken, consent, true);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
  });

  it('T7-15 refresh tokens are not Bearer credentials and access tokens are not refresh tokens', async () => {
    const client = await registerClient();
    const tokens = await fullFlow(adminToken, client, { apps: [appId] });
    const asBearer = await request('/apps/' + appId + '/records', { token: tokens.refresh_token });
    assert.equal(asBearer.status, 401);
    const asRefresh = await refresh(client, tokens.access_token);
    assert.equal(asRefresh.status, 400);
  });

  it('T7-16 authorize validation: unknown client, excess scope, missing PKCE', async () => {
    const unknown = await request('/oauth/authorize?client_id=sboc_unknown&redirect_uri=' + encodeURIComponent(REDIRECT)
      + '&response_type=code&code_challenge=' + s256('v'.repeat(43)) + '&code_challenge_method=S256', { token: adminToken });
    assert.equal(unknown.status, 400);
    const narrow = await registerClient(['records:view']);
    const params = new URLSearchParams({
      client_id: narrow.clientId, redirect_uri: REDIRECT, response_type: 'code',
      scope: 'records:view records:delete', code_challenge: s256('v'.repeat(43)), code_challenge_method: 'S256',
    });
    const excess = await request('/oauth/authorize?' + params.toString(), { token: adminToken });
    assert.equal(excess.status, 400, JSON.stringify(excess.body));
    const noPkce = await request('/oauth/authorize?client_id=' + narrow.clientId + '&redirect_uri='
      + encodeURIComponent(REDIRECT) + '&response_type=code', { token: adminToken });
    assert.equal(noPkce.status, 400);
  });

  it('T7-17 the member grant list shows and revokes authorizations', async () => {
    const client = await registerClient();
    const tokens = await fullFlow(adminToken, client, { apps: [appId] });
    const list = await expectRequest(200, '/oauth/grants', { token: adminToken });
    const mine = list.grants.find((grant) => grant.clientId === client.clientId);
    assert.ok(mine);
    await expectRequest(201, '/oauth/grants/' + mine.id + '/revoke', { method: 'POST', token: adminToken });
    const dead = await request('/apps/' + appId + '/records', { token: tokens.access_token });
    assert.equal(dead.status, 401);
  });

  it('T7-18 a foreign client cannot replay a consumed refresh token to revoke its family', async () => {
    const owner = await registerClient();
    const other = await registerClient();
    const tokens = await fullFlow(adminToken, owner, { apps: [appId] });
    const rotated = await refresh(owner, tokens.refresh_token);
    assert.equal(rotated.status, 200);

    const foreignReplay = await refresh(other, tokens.refresh_token);
    assert.equal(foreignReplay.status, 400);
    assert.equal((await request('/apps/' + appId + '/records', { token: rotated.body.access_token })).status, 200);
    assert.equal((await refresh(owner, rotated.body.refresh_token)).status, 200);
  });

  it('T7-19 a foreign client cannot replay a consumed authorization code to revoke its tokens', async () => {
    const owner = await registerClient();
    const other = await registerClient();
    const { code, verifier } = await approveFlow(adminToken, owner, { apps: [appId] });
    const issued = await exchange(owner, code, verifier);
    assert.equal(issued.status, 200);

    const foreignReplay = await exchange(other, code, verifier);
    assert.equal(foreignReplay.status, 400);
    assert.equal((await request('/apps/' + appId + '/records', { token: issued.body.access_token })).status, 200);
  });

  it('T7-20 concurrent refresh replay commits family revocation before returning invalid_grant', async () => {
    const client = await registerClient();
    const tokens = await fullFlow(adminToken, client, { apps: [appId] });
    const auditBefore = await adminQuery(
      "SELECT COUNT(*)::int AS count FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'oauth.refresh.replay'",
      [admin.tenantId]);
    const results = await Promise.all([
      refresh(client, tokens.refresh_token),
      refresh(client, tokens.refresh_token),
    ]);
    const success = results.find((result) => result.status === 200);
    const failure = results.find((result) => result.status !== 200);
    assert.ok(success, JSON.stringify(results.map((result) => result.status)));
    assert.equal(failure.status, 400, JSON.stringify(failure.body));
    assert.equal((await request('/apps/' + appId + '/records', { token: success.body.access_token })).status, 401);
    const auditAfter = await adminQuery(
      "SELECT COUNT(*)::int AS count FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'oauth.refresh.replay'",
      [admin.tenantId]);
    assert.equal(auditAfter[0].count, auditBefore[0].count + 1);
    assert.equal((await refresh(client, success.body.refresh_token)).status, 400);
  });

  it('T7-21 client authentication failures return 429 with Retry-After after the limit', async () => {
    const unknown = { clientId: 'sboc_t7_unknown_rate_limit_' + randomBytes(8).toString('hex'), clientSecret: 'wrong' };
    for (let attempt = 0; attempt < 10; attempt += 1) {
      assert.equal((await exchange(unknown, 'unused', 'v'.repeat(43))).status, 401);
    }
    const unknownLimited = await exchange(unknown, 'unused', 'v'.repeat(43));
    assert.equal(unknownLimited.status, 429);
    assert.ok(Number(unknownLimited.headers.get('retry-after')) > 0);

    const known = await registerClient();
    const wrongSecret = { ...known, clientSecret: 'wrong-secret' };
    for (let attempt = 0; attempt < 10; attempt += 1) {
      assert.equal((await exchange(wrongSecret, 'unused', 'v'.repeat(43))).status, 401);
    }
    const knownLimited = await exchange(wrongSecret, 'unused', 'v'.repeat(43));
    assert.equal(knownLimited.status, 429);
    assert.ok(Number(knownLimited.headers.get('retry-after')) > 0);
  });

  it('T7-22 invalid authorization codes return 429 with Retry-After after the limit', async () => {
    const client = await registerClient();
    for (let attempt = 0; attempt < 20; attempt += 1) {
      assert.equal((await exchange(client, 'sbac_t7_invalid_rate_limit', 'v'.repeat(43))).status, 400);
    }
    const limited = await exchange(client, 'sbac_t7_invalid_rate_limit', 'v'.repeat(43));
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
  });

  after(async () => {
    // Leave the shared test database as found for other suites.
    await adminQuery('GRANT INSERT ON tenant_audit_events TO suzubase_runtime').catch(() => {});
  });
});
