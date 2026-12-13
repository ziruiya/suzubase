'use strict';
// J3-P3-3 (hygiene batch 2026-12-14): issuer-invalidation negatives
// for the MCP gateway, the closing conditions the J3 review verdict
// (exceed-evidence/j3/REVIEW-VERDICT-20261213.md, point 6) named:
//
//   1. When a member is disabled, credentials they ISSUED stop
//      working at the gateway: both their sb1_ API token and their
//      OAuth access token answer 401 -- after both provably worked
//      while the member was active. (The disable flow itself is
//      covered by the B2-B suites; here the member row is disabled
//      directly, which is the state that flow produces.)
//   2. An sb1_ token ISSUED BY A GUEST is refused at the gateway.
//      Guests cannot mint tokens over REST at all (asserted below),
//      so the fixture token is inserted directly -- the gateway must
//      refuse it on the issuer's member kind, not on its shape. A
//      member-issued token over the same surface is the control.
//
// The file spawns its own gateway instance on a private port, like
// the seg1/seg3 spawn-pattern suites.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { resolve } = require('node:path');
const { Client } = require('pg');
const { after, before, describe, it } = require('node:test');
const {
  configureRuntime, createApp, expectRequest, login, provision, publish, request, stopChildProcess,
} = require('./support.cjs');

configureRuntime();
const PORT = 13107;
const MCP_URL = `http://127.0.0.1:${PORT}/mcp`;
const REDIRECT = 'https://client.example/callback';
const ALL_SCOPES = ['records:view', 'records:add', 'records:edit', 'records:delete',
  'comments:view', 'comments:add', 'files:view', 'schema:view', 'workflow:execute'];

let child;
let admin; let adminToken; let victim; let victimToken;
let appId; let victimSb1; let victimOauth;

const s256 = (verifier) => createHash('sha256').update(verifier, 'ascii').digest('base64url');
const basic = (clientId, secret) => 'Basic ' + Buffer.from(clientId + ':' + secret, 'utf8').toString('base64');
const tokenHash = (token) => createHash('sha256').update(token, 'ascii').digest('hex');

async function adminQuery(sql, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(sql, params)).rows; } finally { await client.end(); }
}

async function mcp(token, method, params) {
  const response = await fetch(MCP_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'x-forwarded-for': '127.0.0.1',
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
}

async function fullFlow(token, client, { scopes, apps } = {}) {
  const verifier = randomBytes(32).toString('base64url');
  const params = new URLSearchParams({
    client_id: client.clientId, redirect_uri: REDIRECT, response_type: 'code',
    code_challenge: s256(verifier), code_challenge_method: 'S256',
  });
  if (scopes) params.set('scope', scopes.join(' '));
  if (apps) params.set('app_ids', apps.join(','));
  const consent = await expectRequest(200, '/oauth/authorize?' + params.toString(), { token });
  const decision = await request('/oauth/authorize/decision', {
    method: 'POST', token, headers: { 'x-consent-mode': 'json' },
    body: { transactionId: consent.transactionId, csrfToken: consent.csrfToken, approve: true, appIds: apps ?? consent.apps.map((app) => app.id) },
  });
  assert.equal(decision.status, 200, JSON.stringify(decision.body));
  const code = new URL(decision.body.location).searchParams.get('code');
  assert.ok(code);
  const tokens = await request('/oauth/token', {
    method: 'POST', headers: { Authorization: basic(client.clientId, client.clientSecret) },
    body: { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier },
  });
  assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
  return tokens.body.access_token;
}

describe('J3-P3-3 MCP gateway: issuer invalidation negatives', () => {
  before(async () => {
    child = spawn(process.execPath, ['apps/api/dist/mcp.js'], {
      cwd: resolve(__dirname, '../../..'),
      env: { ...process.env, PORT: String(PORT) },
      stdio: 'ignore',
    });
    const deadline = Date.now() + 60000;
    for (;;) {
      try {
        const health = await fetch(`http://127.0.0.1:${PORT}/health`);
        if (health.ok) break;
      } catch { /* not up yet */ }
      assert.ok(Date.now() < deadline, 'spawned MCP gateway did not come up');
      await new Promise((done) => setTimeout(done, 500));
    }

    admin = await provision({ isAdmin: true, canCreateApps: true });
    adminToken = await login(admin);
    victim = await provision({ tenantId: admin.tenantId, isAdmin: false, canCreateApps: false });
    victimToken = await login(victim);

    const app = await createApp(adminToken, 'j3negatives');
    appId = app.id;
    // The victim needs app 'manage' to mint their own sb1_ token,
    // and app 'view' for the app to be visible to them at the OAuth
    // consent (the authorize step lists the member's visible apps).
    await expectRequest(200, '/apps/' + appId + '/draft/acl', {
      method: 'PUT', token: adminToken,
      body: {
        app: [
          { action: 'view', subject: { kind: 'user', id: victim.userId } },
          { action: 'manage', subject: { kind: 'user', id: victim.userId } },
        ],
        record: [], field: [],
      },
    });
    await publish(adminToken, appId);

    await expectRequest(200, '/tenant/feature-gates/j3-mcp', {
      method: 'PUT', token: adminToken, body: { state: 'available' },
    });

    victimSb1 = (await expectRequest(201, '/apps/' + appId + '/tokens', {
      method: 'POST', token: victimToken,
      body: { label: 'j3neg victim', actions: ['view'] },
    })).token;

    const client = await expectRequest(201, '/tenant/oauth-clients', {
      method: 'POST', token: adminToken,
      body: {
        name: 'J3 negatives client ' + randomBytes(4).toString('hex'),
        clientType: 'confidential', redirectUris: [REDIRECT], allowedScopes: ALL_SCOPES,
      },
    });
    victimOauth = await fullFlow(victimToken, client, { scopes: ALL_SCOPES, apps: [appId] });
  });

  after(async () => { await stopChildProcess(child); });

  it('both issuer credentials work while the member is active (control)', async () => {
    assert.equal((await mcp(victimSb1, 'tools/list')).status, 200, 'sb1_ issued by the member');
    assert.equal((await mcp(victimOauth, 'tools/list')).status, 200, 'OAuth token of the member');
  });

  it('disabling the issuer invalidates both the sb1_ token and the OAuth token', async () => {
    // The state the disable flow produces (migration 0096): the
    // status column and disabled_at must agree, so both move.
    await adminQuery(
      "UPDATE tenant_members SET disabled_at = now(), status = 'inactive' WHERE tenant_id = $1 AND user_id = $2",
      [admin.tenantId, victim.userId]);
    assert.equal((await mcp(victimSb1, 'tools/list')).status, 401,
      'sb1_ of a disabled issuer must be refused');
    assert.equal((await mcp(victimOauth, 'tools/list')).status, 401,
      'OAuth token of a disabled member must be refused');
  });

  it('an sb1_ token issued by a guest is refused, and a guest cannot mint one over REST', async () => {
    // A guest of a space in this tenant (the gate1-acl invitation flow).
    const space = await expectRequest(201, '/spaces', {
      method: 'POST', token: adminToken, body: { name: 'J3 negatives space' },
    });
    await expectRequest(200, `/spaces/${space.id}/guests/access`, {
      method: 'PATCH', token: adminToken, body: { enabled: true },
    });
    const guestEmail = `j3neg-${randomUUID()}@example.test`;
    const invitation = await expectRequest(201, `/spaces/${space.id}/guests/invitations`, {
      method: 'POST', token: adminToken, body: { email: guestEmail },
    });
    const guestPassword = 'J3-Guest-Pass-123!';
    await expectRequest(201, '/guest-invitations/accept', {
      method: 'POST', body: { token: invitation.token, displayName: 'J3 Guest', password: guestPassword },
    });
    const guestSession = await login({ email: guestEmail, password: guestPassword });

    // Guests cannot mint tokens over REST.
    const mint = await request('/apps/' + appId + '/tokens', {
      method: 'POST', token: guestSession, body: { label: 'guest mint attempt', actions: ['view'] },
    });
    assert.equal(mint.status, 403, 'guest mint attempt must not succeed: ' + JSON.stringify(mint.body));

    // A token that nevertheless names the guest as issuer (inserted
    // directly -- the only way such a row can exist) is refused at
    // the gateway on the issuer's member kind.
    const [guestRow] = await adminQuery(
      "SELECT user_id FROM tenant_members WHERE tenant_id = $1 AND member_kind = 'guest'",
      [admin.tenantId]);
    assert.ok(guestRow, 'the guest membership row exists');
    const guestToken = 'sb1_' + randomBytes(32).toString('base64url');
    await adminQuery(
      `INSERT INTO authentication.api_tokens (tenant_id, app_id, issued_by, label, secret_hash, actions)
       VALUES ($1, $2, $3, 'guest-issued fixture (J3-P3-3)', $4, $5::jsonb)`,
      [admin.tenantId, appId, guestRow.user_id, tokenHash(guestToken), JSON.stringify(['view'])]);
    assert.equal((await mcp(guestToken, 'tools/list')).status, 401,
      'guest-issued sb1_ must be refused at the gateway');

    // Control: the tenant admin's own sb1_ over the same surface works.
    const adminSb1 = (await expectRequest(201, '/apps/' + appId + '/tokens', {
      method: 'POST', token: adminToken,
      body: { label: 'j3neg admin control', actions: ['view'] },
    })).token;
    assert.equal((await mcp(adminSb1, 'tools/list')).status, 200, 'member-issued control token');
  });
});
