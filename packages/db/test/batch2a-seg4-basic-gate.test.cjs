'use strict';
// Batch2-A seg4: X-S2 BASIC perimeter gate (shared-secret access gate in
// front of the human ingress; NOT user authentication). Permanent
// regression. Every case drives the live API over HTTP. As in seg3, the
// trusted reverse proxy is simulated exactly as the API sees it: the test
// client connects over loopback (a TRUSTED_PROXY_IPS peer) and sends the
// forwarded client IP / certificate fingerprint the proxy would inject; the
// browser's cached Basic credential is sent as the Authorization header.
// Certificates for the X-S1 interplay cases are generated per run with the
// system openssl CLI (fictitious test PKI). Direct DB access (admin role) is
// used only to arrange edge states and read back ground truth.
//
// TEST_API_LOG=<path of the API's stdout/stderr log> enables the
// XS2-12 log scan (standing assertion, B2A-P3-3): when the variable
// is set the scan must run -- a missing file fails the case instead
// of silently skipping the only log-side secret evidence. CI always
// sets it; a run without it reports the gap as a test diagnostic.
const assert = require('node:assert/strict');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { randomBytes, randomUUID, X509Certificate } = require('node:crypto');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Client } = require('pg');
const { describe, it, before, after } = require('node:test');
const { createApp, login, provision } = require('./support.cjs');

const API = process.env.TEST_API_URL ?? 'http://api:3000';
const FP_HEADER = 'x-suzubase-client-cert-fingerprint';
const TRUSTED_CIDR = '10.98.0.0/16';
const TRUSTED_IP = '10.98.0.5';
const CHALLENGE = 'Basic realm="SuzuBase", charset="UTF-8"';
let ipCounter = 0;
/** A fresh "outside" client IP per use, so per-IP failure windows never collide. */
const outsideIp = () => `198.18.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`;

// ---------------------------------------------------------------------------
// fictitious test PKI (X-S1 interplay)
// ---------------------------------------------------------------------------
let pkiDir;
function ossl(args) { execFileSync('openssl', args, { cwd: pkiDir, stdio: ['ignore', 'pipe', 'pipe'] }); }
const ecKey = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
let ca;
function makeDevice() {
  const name = `dev-${randomBytes(4).toString('hex')}`;
  ossl(['req', ...ecKey, '-keyout', `${name}-key.pem`, '-out', `${name}.csr`, '-subj', `/CN=${name}/O=SB2A test`]);
  writeFileSync(join(pkiDir, `${name}.ext`), 'basicConstraints=CA:FALSE\nextendedKeyUsage=clientAuth\n');
  ossl(['x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca-key.pem',
    '-set_serial', '0x' + randomBytes(8).toString('hex'), '-out', `${name}.pem`, '-days', '400', '-extfile', `${name}.ext`]);
  const pem = readFileSync(join(pkiDir, `${name}.pem`), 'utf8');
  return { name, pem, fingerprint: new X509Certificate(pem).fingerprint256.replace(/:/g, '').toLowerCase() };
}
before(() => {
  pkiDir = mkdtempSync(join(tmpdir(), 'sb2a-xs2-'));
  ossl(['req', '-x509', ...ecKey, '-keyout', 'ca-key.pem', '-out', 'ca.pem', '-days', '3650', '-subj', '/CN=xs2-ca',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
  ca = { pem: readFileSync(join(pkiDir, 'ca.pem'), 'utf8') };
});
after(() => { if (pkiDir) rmSync(pkiDir, { recursive: true, force: true }); });

// ---------------------------------------------------------------------------
// HTTP. Every response is kept, so XS2-12 can scan all of them for secrets.
// ---------------------------------------------------------------------------
const seen = [];
const basicHeader = (secret, user = 'suzubase') => 'Basic ' + Buffer.from(`${user}:${secret}`, 'utf8').toString('base64');
function call(path, { method = 'GET', token, basic, authorization, body, ip = '127.0.0.1', fp, headers = {} } = {}) {
  const url = new URL(path, API);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const auth = authorization ?? (token ? `Bearer ${token}` : basic !== undefined ? basicHeader(basic) : undefined);
  return new Promise((resolvePromise, reject) => {
    const req = http.request(url, {
      method,
      headers: {
        ...(ip && { 'x-forwarded-for': ip }),
        ...(fp && { [FP_HEADER]: fp }),
        ...(auth && { authorization: auth }),
        ...(payload && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
        ...headers,
      },
      timeout: 15000,
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let parsed = text;
        try { parsed = JSON.parse(text); } catch { /* not json */ }
        const result = { status: res.statusCode, body: parsed, headers: res.headers };
        seen.push({ path, method, raw: text + JSON.stringify(res.headers) });
        resolvePromise(result);
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}
async function expectCall(status, path, options) {
  const result = await call(path, options);
  assert.equal(result.status, status, `${options?.method ?? 'GET'} ${path}: ${JSON.stringify(result.body)}`);
  return result;
}
async function adminQuery(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}
const auditRows = (tenantId, action) => adminQuery(
  'SELECT detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = $2 ORDER BY created_at', [tenantId, action]);
const probe = (ctx, options = {}) => call(`/auth/perimeter/${ctx.tenantId}`, options);
const passwordLogin = (identity, options = {}) => call('/auth/login', {
  method: 'POST', body: { email: identity.email, password: options.password ?? identity.password }, ...options,
});
function assertChallenge(result, label) {
  assert.equal(result.status, 401, `${label}: ${JSON.stringify(result.body)}`);
  assert.equal(result.headers['www-authenticate'], CHALLENGE, label);
  assert.equal(result.body.code, 'basic_auth_required', label);
}

// ---------------------------------------------------------------------------
// tenant fixtures
// ---------------------------------------------------------------------------
async function gateView(ctx) { return (await expectCall(200, '/tenant/basic-gate', { token: ctx.token })).body; }
async function issue(ctx, reason) {
  const view = await gateView(ctx);
  const result = await expectCall(201, '/tenant/basic-gate/secret', { method: 'POST', token: ctx.token,
    body: { expectedVersion: view.version, ...(reason && { reason }) } });
  ctx.secret = result.body.secret;
  ctx.issuedRaw = (ctx.issuedRaw ?? []).concat(seen.length - 1);
  return result.body;
}
async function setEnabled(ctx, enabled, status = 200) {
  const view = await gateView(ctx);
  return (await expectCall(status, '/tenant/basic-gate', { method: 'PUT', token: ctx.token, body: { enabled, expectedVersion: view.version } })).body;
}
async function setSecureAccess(ctx, { mode = 'off', cidrs = [TRUSTED_CIDR] } = {}) {
  const view = (await expectCall(200, '/tenant/secure-access', { token: ctx.token, ip: TRUSTED_IP })).body;
  return expectCall(200, '/tenant/secure-access', { method: 'PUT', token: ctx.token, ip: TRUSTED_IP, body: {
    mode, trustedCidrs: cidrs, maxCertificatesPerUser: 5, expectedVersion: view.version,
  } });
}
async function gateTenant({ enable = true, cidrs = [TRUSTED_CIDR] } = {}) {
  const admin = await provision({ isAdmin: true });
  const ctx = { admin, token: await login(admin), tenantId: admin.tenantId };
  if (cidrs) await setSecureAccess(ctx, { cidrs });
  await issue(ctx);
  if (enable) await setEnabled(ctx, true);
  return ctx;
}
async function member(ctx) {
  return provision({ tenantId: ctx.tenantId, email: `${randomUUID().slice(0, 12)}@example.test` });
}

describe('Batch2-A seg4 X-S2 BASIC perimeter gate', () => {
  it('XS2-01 gate on / off: off admits without credentials; on challenges; enabling needs a secret; all audited', async () => {
    const admin = await provision({ isAdmin: true });
    const ctx = { admin, token: await login(admin), tenantId: admin.tenantId };
    const fresh = await gateView(ctx);
    assert.deepEqual({ enabled: fresh.enabled, configured: fresh.configured, realm: fresh.realm, limit: fresh.failureLimitPerMinute },
      { enabled: false, configured: false, realm: 'SuzuBase', limit: 10 });
    // Gate off (never configured): nothing is asked.
    const ip = outsideIp();
    assert.equal((await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip })).body.admitted, true);
    assert.equal((await passwordLogin(admin, { ip })).status, 200);
    // Enabling without a secret is refused.
    const missing = await call('/tenant/basic-gate', { method: 'PUT', token: ctx.token, body: { enabled: true, expectedVersion: fresh.version } });
    assert.equal(missing.status, 409);
    assert.equal(missing.body.code, 'basic_gate_secret_missing');
    // A generated but not yet enabled secret changes nothing.
    await issue(ctx);
    await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip });
    // On: challenged.
    const on = await setEnabled(ctx, true);
    assert.equal(on.enabled, true);
    assertChallenge(await probe(ctx, { ip }), 'gate on, no credential');
    await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip, basic: ctx.secret });
    // Off again: open again.
    assert.equal((await setEnabled(ctx, false)).enabled, false);
    await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip });
    assert.equal((await auditRows(ctx.tenantId, 'tenant.basic_gate.enabled')).length, 1);
    assert.equal((await auditRows(ctx.tenantId, 'tenant.basic_gate.disabled')).length, 1);
    assert.equal((await auditRows(ctx.tenantId, 'tenant.basic_gate.secret_generated')).length, 1);
    // Stale version: optimistic conflict.
    const stale = await call('/tenant/basic-gate', { method: 'PUT', token: ctx.token, body: { enabled: true, expectedVersion: 0 } });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'basic_gate_version_conflict');
    // Administration is for tenant administrators only.
    const user = await member(ctx);
    const userToken = await login(user);
    await expectCall(403, '/tenant/basic-gate', { token: userToken });
    await expectCall(403, '/tenant/basic-gate/secret', { method: 'POST', token: userToken, body: { expectedVersion: 0 } });
    // Another tenant's gate is independent (tenant-level).
    const other = await gateTenant();
    assertChallenge(await probe(other, { ip }), 'other tenant gate on');
    await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip });
    // Another tenant's secret does not open this tenant's gate.
    await setEnabled(ctx, true);
    assertChallenge(await probe(ctx, { ip, basic: other.secret }), 'foreign secret');
  });

  it('XS2-02 trusted IPs (the shared X-S1 CIDR list) are exempt from Basic, with or without X-S1 enabled', async () => {
    const ctx = await gateTenant();
    const user = await member(ctx);
    // X-S1 mode off, CIDRs configured: trusted IP passes without Basic.
    await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip: TRUSTED_IP });
    assert.equal((await passwordLogin(user, { ip: TRUSTED_IP })).status, 200);
    await expectCall(404, `/auth/saml/${ctx.tenantId}/login`, { ip: TRUSTED_IP }); // past the gate: no SAML configured
    // Outside the list: challenged.
    assertChallenge(await probe(ctx, { ip: outsideIp() }), 'outside trusted list');
    // X-S1 mode on: trusted IP still exempt from both.
    await setSecureAccess(ctx, { mode: 'ip_or_certificate' });
    await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip: TRUSTED_IP });
    assert.equal((await passwordLogin(user, { ip: TRUSTED_IP })).status, 200);
    // No trusted list at all: nobody is exempt.
    const bare = await gateTenant({ cidrs: null });
    assertChallenge(await probe(bare, { ip: TRUSTED_IP }), 'no trusted list');
  });

  it('XS2-03 outside the trusted IPs without Basic: 401 challenge on every gated entry; login refuses indistinguishably', async () => {
    const ctx = await gateTenant();
    const user = await member(ctx);
    const ip = outsideIp();
    assertChallenge(await probe(ctx, { ip }), 'perimeter probe');
    assertChallenge(await call(`/auth/saml/${ctx.tenantId}/login`, { ip }), 'SAML login');
    assertChallenge(await call(`/auth/saml/${ctx.tenantId}/acs`, { method: 'POST', ip, body: {} }), 'SAML ACS');
    assertChallenge(await call('/auth/saml/exchange', { method: 'POST', ip,
      body: { tenantId: ctx.tenantId, code: 'A'.repeat(43) } }), 'SAML exchange');
    // Another Authorization scheme is not a Basic credential.
    assertChallenge(await probe(ctx, { ip, authorization: 'Bearer not-a-basic-credential' }), 'bearer on probe');
    assertChallenge(await probe(ctx, { ip, authorization: 'Basic' }), 'empty basic');
    // Past the gate with the secret, each entry reaches its own logic.
    await expectCall(404, `/auth/saml/${ctx.tenantId}/login`, { ip, basic: ctx.secret });
    const exchange = await call('/auth/saml/exchange', { method: 'POST', ip, basic: ctx.secret,
      body: { tenantId: ctx.tenantId, code: 'A'.repeat(43) } });
    assert.equal(exchange.status, 401);
    assert.equal(exchange.headers['www-authenticate'], undefined);
    // Guest invitation acceptance signs a session: gated after the lookup, before anything is written.
    const space = (await expectCall(201, '/spaces', { method: 'POST', token: ctx.token, body: { name: 'XS2 space', visibility: 'public' } })).body;
    await expectCall(200, `/spaces/${space.id}/guests/access`, { method: 'PATCH', token: ctx.token, body: { enabled: true } });
    const guestEmail = `xs2-${randomUUID()}@example.test`;
    const invitation = (await expectCall(201, `/spaces/${space.id}/guests/invitations`, { method: 'POST', token: ctx.token,
      body: { email: guestEmail } })).body;
    const acceptBody = { token: invitation.token, displayName: 'XS2 Guest', password: 'Xs2-Guest-Password-1!' };
    assertChallenge(await call('/guest-invitations/accept', { method: 'POST', ip, body: acceptBody }), 'guest acceptance');
    const [pending] = await adminQuery('SELECT status FROM guest_invitations WHERE tenant_id = $1 AND email = $2', [ctx.tenantId, guestEmail]);
    assert.equal(pending.status, 'pending');
    const accepted = await expectCall(201, '/guest-invitations/accept', { method: 'POST', ip, basic: ctx.secret, body: acceptBody });
    assert.ok(accepted.body.accessToken);
    // Password login: correct password, no Basic -> the generic credential failure (no challenge, no oracle).
    const refused = await passwordLogin(user, { ip });
    assert.equal(refused.status, 401);
    assert.equal(refused.body.message, 'Invalid credentials');
    assert.equal(refused.headers['www-authenticate'], undefined);
    const wrongPassword = await passwordLogin(user, { ip, password: 'definitely-not-the-password' });
    assert.deepEqual([wrongPassword.status, wrongPassword.body.message, wrongPassword.headers['www-authenticate']],
      [refused.status, refused.body.message, undefined]);
    const [denied] = await auditRows(ctx.tenantId, 'auth.basic_gate_denied');
    assert.deepEqual(denied.detail, { ip, method: 'password', reason: 'missing' });
    // Recorded as a failed login in the login history.
    const [{ failures }] = await adminQuery('SELECT count(*)::int AS failures FROM login_events WHERE tenant_id = $1 AND user_id = $2 AND success = false',
      [ctx.tenantId, user.userId]);
    assert.equal(failures, 2); // the gate refusal + the wrong password
  });

  it('XS2-04 wrong secret: 401 challenge, then 429 after 10 failures per tenant + IP (even with the right secret); audited', async () => {
    const ctx = await gateTenant();
    const ip = outsideIp();
    for (let i = 0; i < 10; i += 1) {
      assertChallenge(await probe(ctx, { ip, basic: `wrong-${i}` }), `wrong secret ${i}`);
    }
    for (const secret of ['wrong-again', ctx.secret]) {
      const limited = await probe(ctx, { ip, basic: secret });
      assert.equal(limited.status, 429, JSON.stringify(limited.body));
      assert.equal(limited.body.code, 'basic_auth_rate_limited');
      assert.equal(limited.headers['retry-after'], '60');
      assert.equal(limited.headers['www-authenticate'], undefined);
    }
    // The login path is limited too, and stays indistinguishable.
    const user = await member(ctx);
    const loginLimited = await passwordLogin(user, { ip, basic: ctx.secret });
    assert.equal(loginLimited.status, 401);
    assert.equal(loginLimited.body.message, 'Invalid credentials');
    // Another IP is not affected; neither is the same IP on another tenant.
    await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip: outsideIp(), basic: ctx.secret });
    const other = await gateTenant();
    await expectCall(200, `/auth/perimeter/${other.tenantId}`, { ip, basic: other.secret });
    // A missing credential is a challenge, never counted as a failure.
    const quiet = outsideIp();
    for (let i = 0; i < 12; i += 1) assertChallenge(await probe(ctx, { ip: quiet }), `no credential ${i}`);
    await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip: quiet, basic: ctx.secret });
    const [trip] = await auditRows(ctx.tenantId, 'auth.basic_gate_rate_limited');
    assert.deepEqual(trip.detail, { ip, limit: 10, windowSeconds: 60 });
    assert.equal((await auditRows(ctx.tenantId, 'auth.basic_gate_rate_limited')).length, 1);
  });

  it('XS2-05 the right secret only opens the perimeter: Basic issues no session and sign-in is still required', async () => {
    const ctx = await gateTenant();
    const user = await member(ctx);
    const ip = outsideIp();
    const passed = await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip, basic: ctx.secret });
    assert.deepEqual(passed.body, { admitted: true });
    assert.equal(passed.headers['set-cookie'], undefined);
    // The user name is irrelevant (shared secret, identifies nobody).
    await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip, authorization: basicHeader(ctx.secret, user.email) });
    // A Basic credential is not a session anywhere.
    await expectCall(401, '/auth/profile', { ip, basic: ctx.secret });
    await expectCall(401, '/tenant/basic-gate', { ip, basic: ctx.secret });
    // Past the gate, the normal sign-in still decides.
    const wrong = await passwordLogin(user, { ip, basic: ctx.secret, password: 'definitely-not-the-password' });
    assert.equal(wrong.status, 401);
    const ok = await passwordLogin(user, { ip, basic: ctx.secret });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.ok(ok.body.accessToken);
    await expectCall(200, '/auth/profile', { ip, token: ok.body.accessToken });
    assert.equal((await auditRows(ctx.tenantId, 'auth.basic_gate_denied')).length, 0);
  });

  it('XS2-06 no mutual downgrade with X-S1: a certificate refusal stays 403 (never a Basic challenge, Basic does not rescue it); Basic does not waive X-S1', async () => {
    const ctx = await gateTenant();
    await expectCall(201, '/tenant/secure-access/anchors', { method: 'POST', token: ctx.token, ip: TRUSTED_IP,
      body: { label: 'xs2-ca', certificatePem: ca.pem } });
    const user = await member(ctx);
    const device = makeDevice();
    await expectCall(201, '/tenant/secure-access/certificates', { method: 'POST', token: ctx.token, ip: TRUSTED_IP,
      body: { userId: user.userId, deviceLabel: device.name, certificatePem: device.pem } });
    await setSecureAccess(ctx, { mode: 'ip_or_certificate' });
    const ip = outsideIp();
    // No trusted IP, no certificate: 403 whether Basic is absent, wrong or right.
    for (const [label, options] of [['no basic', {}], ['wrong basic', { basic: 'wrong' }], ['right basic', { basic: ctx.secret }]]) {
      for (const [entry, request] of [
        ['probe', () => probe(ctx, { ip, ...options })],
        ['saml login', () => call(`/auth/saml/${ctx.tenantId}/login`, { ip, ...options })],
      ]) {
        const refused = await request();
        assert.equal(refused.status, 403, `${entry} / ${label}: ${JSON.stringify(refused.body)}`);
        assert.equal(refused.body.code, 'secure_access_denied', `${entry} / ${label}`);
        assert.equal(refused.headers['www-authenticate'], undefined, `${entry} / ${label}`);
      }
    }
    // Password login: refused; the audited reason is the certificate gate, not Basic.
    const login = await passwordLogin(user, { ip, basic: ctx.secret });
    assert.equal(login.status, 401);
    assert.equal(login.headers['www-authenticate'], undefined);
    assert.equal((await auditRows(ctx.tenantId, 'auth.basic_gate_denied')).length, 0);
    const [xs1] = await auditRows(ctx.tenantId, 'auth.secure_access_denied');
    assert.equal(xs1.detail.reason, 'no_certificate');
    // Valid certificate but no Basic: the certificate does not waive Basic.
    assertChallenge(await probe(ctx, { ip, fp: device.fingerprint }), 'certificate without basic');
    const certNoBasic = await passwordLogin(user, { ip, fp: device.fingerprint });
    assert.equal(certNoBasic.status, 401);
    assert.equal((await auditRows(ctx.tenantId, 'auth.basic_gate_denied')).length, 1);
    // Both: admitted, and the session works with the certificate.
    await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip, fp: device.fingerprint, basic: ctx.secret });
    const signedIn = await passwordLogin(user, { ip, fp: device.fingerprint, basic: ctx.secret });
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
    await expectCall(200, '/auth/profile', { ip, fp: device.fingerprint, token: signedIn.body.accessToken });
    // Passing Basic earlier does not exempt a later session request from X-S1.
    const noCert = await expectCall(403, '/auth/profile', { ip, token: signedIn.body.accessToken });
    assert.equal(noCert.body.code, 'secure_access_denied');
  });

  it('XS2-07 requests that carry a valid session are not challenged for Basic again (one credential per Authorization header)', async () => {
    const ctx = await gateTenant({ enable: false });
    const user = await member(ctx);
    const ip = outsideIp();
    const session = (await passwordLogin(user, { ip })).body.accessToken;
    await setEnabled(ctx, true);
    // Entries are gated now ...
    assertChallenge(await probe(ctx, { ip }), 'probe after enabling');
    // ... but the session's own requests (Authorization: Bearer) are not challenged.
    for (const path of ['/auth/profile', '/notifications']) {
      const ok = await expectCall(200, path, { ip, token: session });
      assert.equal(ok.headers['www-authenticate'], undefined, path);
    }
    // Rotation does not end existing sessions either (the gate never issued them).
    await issue(ctx, 'rotation');
    await expectCall(200, '/auth/profile', { ip, token: ctx.token });
    await expectCall(200, '/auth/profile', { ip, token: session });
    // An invalid session is an ordinary 401 without a Basic challenge.
    const invalid = await call('/auth/profile', { ip, token: 'not.a.session' });
    assert.equal(invalid.status, 401);
    assert.equal(invalid.headers['www-authenticate'], undefined);
  });

  it('XS2-08 machine paths are outside the Basic gate', async () => {
    const ctx = await gateTenant();
    const app = await createApp(ctx.token);
    await expectCall(201, `/apps/${app.id}/records`, { method: 'POST', token: ctx.token, body: { data: {} } });
    const issued = (await expectCall(201, `/apps/${app.id}/tokens`, { method: 'POST', token: ctx.token,
      body: { label: 'integration', actions: ['view'] } })).body;
    const ip = outsideIp();
    assertChallenge(await probe(ctx, { ip }), 'human entry is gated');
    const viaToken = await expectCall(200, `/apps/${app.id}/records`, { ip, token: issued.token });
    assert.equal(viaToken.body.items.length, 1);
    const exchange = await call('/oauth/token', { method: 'POST', ip,
      body: { grant_type: 'authorization_code', code: 'nope', redirect_uri: 'https://client.example.test/cb', code_verifier: 'v'.repeat(43), client_id: 'none' } });
    assert.notEqual(exchange.body?.code, 'basic_auth_required', JSON.stringify(exchange.body));
    assert.equal(exchange.headers['www-authenticate'], undefined);
    const delivered = await call('/notifications/system/deliver', { method: 'POST', ip,
      headers: { 'x-suzubase-system-secret': process.env.SUZUBASE_SYSTEM_NOTIFICATION_SECRET },
      body: { tenantId: ctx.tenantId, sourceEventId: randomUUID(), dedupKey: `xs2-${randomUUID()}`, eventType: 'BACKUP_FAILED',
        occurredAt: new Date().toISOString(), targetRole: 'TENANT_ADMIN', payload: { operation: 'create', status: 'failed' } } });
    assert.equal(delivered.status, 201, JSON.stringify(delivered.body));
  });

  it('XS2-09 rotation (routine and forced after a leak) invalidates the old secret immediately; audited without the secret', async () => {
    const ctx = await gateTenant();
    const ip = outsideIp();
    const first = ctx.secret;
    // Verified (and cached) right before the rotation ...
    await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip, basic: first });
    const rotated = await issue(ctx, 'rotation');
    assert.notEqual(rotated.secret, first);
    assert.equal(rotated.enabled, true);
    // ... still refused right after it.
    assertChallenge(await probe(ctx, { ip, basic: first }), 'old secret after rotation');
    await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip, basic: ctx.secret });
    const second = ctx.secret;
    await issue(ctx, 'compromised');
    assertChallenge(await probe(ctx, { ip, basic: second }), 'leaked secret after forced replacement');
    await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip, basic: ctx.secret });
    const audits = await auditRows(ctx.tenantId, 'tenant.basic_gate.secret_rotated');
    assert.deepEqual(audits.map(({ detail }) => detail.reason), ['rotation', 'compromised']);
    assert.ok(audits.every(({ detail }) => detail.secretId && detail.previousSecretId && detail.secretId !== detail.previousSecretId));
    assert.equal(audits[1].detail.previousSecretId, audits[0].detail.secretId);
  });

  it('XS2-10 revocation erases the secret and switches the gate off', async () => {
    const ctx = await gateTenant();
    const ip = outsideIp();
    const revokedSecret = ctx.secret;
    const view = await gateView(ctx);
    const revoked = (await expectCall(200, '/tenant/basic-gate/revoke', { method: 'POST', token: ctx.token, body: { expectedVersion: view.version } })).body;
    assert.deepEqual([revoked.enabled, revoked.configured, revoked.secretCreatedAt], [false, false, null]);
    const [row] = await adminQuery('SELECT enabled, secret_hash, secret_id FROM tenant_basic_gates WHERE tenant_id = $1', [ctx.tenantId]);
    assert.deepEqual(row, { enabled: false, secret_hash: null, secret_id: null });
    // Gate off: open without credentials.
    await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip });
    const user = await member(ctx);
    assert.equal((await passwordLogin(user, { ip })).status, 200);
    // Cannot be re-enabled with the revoked secret, nor revoked twice.
    const reenable = await call('/tenant/basic-gate', { method: 'PUT', token: ctx.token, body: { enabled: true, expectedVersion: revoked.version } });
    assert.equal(reenable.body.code, 'basic_gate_secret_missing');
    await expectCall(409, '/tenant/basic-gate/revoke', { method: 'POST', token: ctx.token, body: { expectedVersion: revoked.version } });
    // A new secret + enable: the revoked one stays dead.
    await issue(ctx);
    await setEnabled(ctx, true);
    assertChallenge(await probe(ctx, { ip, basic: revokedSecret }), 'revoked secret');
    const [audit] = await auditRows(ctx.tenantId, 'tenant.basic_gate.secret_revoked');
    assert.equal(audit.detail.gateDisabled, true);
  });

  it('XS2-11 fail-closed: an unreadable gate state refuses (503), never admits', async () => {
    const ctx = await gateTenant();
    const ip = outsideIp();
    await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip, basic: ctx.secret });
    await adminQuery('REVOKE SELECT ON tenant_basic_gates FROM suzubase_runtime');
    try {
      const refused = await probe(ctx, { ip, basic: ctx.secret });
      assert.equal(refused.status, 503, JSON.stringify(refused.body));
      assert.equal(refused.body.code, 'perimeter_check_failed');
      const user = await member(ctx);
      assert.equal((await passwordLogin(user, { ip, basic: ctx.secret })).status, 401);
    } finally {
      await adminQuery('GRANT SELECT ON tenant_basic_gates TO suzubase_runtime');
    }
    await expectCall(200, `/auth/perimeter/${ctx.tenantId}`, { ip, basic: ctx.secret });
  });

  it('XS2-12 the secret appears only in its one-time generation response: never in other responses, audits, storage or logs', async (t) => {
    const ctx = await gateTenant();
    const ip = outsideIp();
    const secret = ctx.secret;
    const user = await member(ctx);
    // A spread of traffic carrying the secret, the failures included.
    await probe(ctx, { ip, basic: secret });
    await probe(ctx, { ip, basic: secret + 'x' });
    await passwordLogin(user, { ip, basic: secret });
    await passwordLogin(user, { ip: outsideIp(), basic: 'wrong' });
    await call(`/auth/saml/${ctx.tenantId}/login`, { ip, basic: secret });
    await gateView(ctx);
    await issue(ctx, 'rotation');
    await setEnabled(ctx, false);
    // Responses: the plaintext and its Basic encoding only in generation responses.
    const generation = new Set(ctx.issuedRaw);
    const encoded = Buffer.from(`suzubase:${secret}`).toString('base64');
    seen.forEach(({ raw, path, method }, index) => {
      if (generation.has(index)) return;
      assert.ok(!raw.includes(secret) && !raw.includes(encoded), `secret leaked in ${method} ${path}`);
    });
    const generated = seen[ctx.issuedRaw[0]];
    assert.ok(generated.raw.includes(secret));
    assert.match(generated.raw, /"cache-control":"no-store"/);
    // Audit trail and storage.
    const [{ audit }] = await adminQuery('SELECT coalesce(string_agg(action || detail::text, \'\n\'), \'\') AS audit FROM tenant_audit_events WHERE tenant_id = $1', [ctx.tenantId]);
    assert.ok(audit.includes('tenant.basic_gate.secret_generated'));
    assert.ok(!audit.includes(secret) && !audit.includes(encoded));
    const [row] = await adminQuery('SELECT row_to_json(g)::text AS stored, secret_hash FROM tenant_basic_gates g WHERE tenant_id = $1', [ctx.tenantId]);
    assert.ok(!row.stored.includes(ctx.secret) && !row.stored.includes(secret));
    assert.match(row.secret_hash, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
    // The database refuses anything but the strong-hash encoding.
    await assert.rejects(adminQuery('UPDATE tenant_basic_gates SET secret_hash = $2 WHERE tenant_id = $1', [ctx.tenantId, ctx.secret]),
      /tenant_basic_gates_hash_check/);
    await assert.rejects(adminQuery("UPDATE tenant_basic_gates SET enabled = true, secret_hash = NULL, secret_id = NULL, secret_created_at = NULL WHERE tenant_id = $1",
      [ctx.tenantId]), /tenant_basic_gates_enabled_check/);
    // API log scan (standing assertion, B2A-P3-3 -- see header).
    const logPath = process.env.TEST_API_LOG;
    if (!logPath) {
      t.diagnostic('TEST_API_LOG not set: XS2-12 API-log secret scan did not run in this environment');
    } else {
      assert.ok(existsSync(logPath), 'TEST_API_LOG is set but the file does not exist: ' + logPath);
      const log = readFileSync(logPath, 'utf8');
      for (const value of [secret, encoded, ctx.secret]) assert.ok(!log.includes(value), 'secret found in the API log');
    }
  });
});
