'use strict';
// Batch2-A seg2: W3 SAML SSO. Permanent regression. Every case drives the
// live API over fetch; the IdP side is the test helper in
// apps/api/test-support/saml-idp.cjs (signs with the API package's own
// node-saml / xml-crypto). Direct DB access (admin role) is used only to
// arrange TOTP secrets and to read back ground truth (audit rows,
// notifications, users, request / handoff state).
const assert = require('node:assert/strict');
const http = require('node:http');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { describe, it, before } = require('node:test');
const { configureRuntime, expectRequest, login, provision, request } = require('./support.cjs');
const idp = require('../../../apps/api/test-support/saml-idp.cjs');

configureRuntime();

const API = process.env.TEST_API_URL ?? 'http://api:3000';
const WEB = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5174';
const IDP_ENTITY = 'https://idp.example.test/saml/entity';
const IDP_SSO = 'https://idp.example.test/saml/sso';

let keyA; let keyB;
before(() => {
  keyA = idp.createIdpKeyPair('idp-current');
  keyB = idp.createIdpKeyPair('idp-rotation');
});

async function adminQuery(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

// Distinct client IPs (honoured from the loopback trusted proxy) keep the
// per-IP SAML endpoint limiter out of the way of this suite.
const testIp = () => `10.${randomBytes(1)[0]}.${randomBytes(1)[0]}.${1 + (randomBytes(1)[0] % 250)}`;

async function samlTenant({ format = 'emailAddress', enforce = false, cidrs = [], slots = { current: () => keyA },
  postLogoutRedirectUrl = null } = {}) {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  for (const [slot, pair] of Object.entries(slots)) {
    await expectRequest(200, '/tenant/saml/certificates', { method: 'PUT', token, body: { slot, certificatePem: pair().certificate } });
  }
  const view = await expectRequest(200, '/tenant/saml', { method: 'PUT', token, body: {
    enabled: true, idpEntityId: IDP_ENTITY, idpSsoUrl: IDP_SSO, nameIdFormat: format, enforceSamlOnly: enforce,
    publicBaseUrl: WEB, postLogoutRedirectUrl, breakGlassAllowedCidrs: cidrs, securityContactUserId: null, expectedVersion: 0,
  } });
  return { admin, token, tenantId: admin.tenantId, sp: view.serviceProvider, view };
}

async function startLogin(tenantId) {
  const response = await fetch(new URL(`/auth/saml/${tenantId}/login`, API),
    { redirect: 'manual', headers: { 'x-forwarded-for': testIp() } });
  assert.equal(response.status, 302);
  const started = idp.decodeAuthnRequest(response.headers.get('location'));
  assert.equal(started.url.origin + started.url.pathname, IDP_SSO);
  assert.ok(started.id && started.relayState);
  // Login CSRF defence: /login binds the request to this browser with an
  // HttpOnly / Secure / SameSite=None nonce cookie that ACS requires.
  const setCookie = response.headers.get('set-cookie') ?? '';
  const cookie = /^(__Host-suzubase_saml_binding=[A-Za-z0-9_-]{43});/.exec(setCookie);
  assert.ok(cookie, setCookie);
  for (const attribute of ['HttpOnly', 'Secure', 'SameSite=None', 'Path=/']) {
    assert.ok(setCookie.split(';').map((part) => part.trim()).includes(attribute), `${attribute} in ${setCookie}`);
  }
  started.binding = cookie[1];
  return started;
}

const handoffCount = async (tenantId) =>
  (await adminQuery('SELECT count(*)::int AS n FROM saml_login_handoffs WHERE tenant_id = $1', [tenantId]))[0].n;

/** `binding` is the browser's SAML binding cookie (omitted = another browser context). */
async function postAcs(tenantId, SAMLResponse, RelayState, binding) {
  const handoffsBefore = await handoffCount(tenantId);
  const response = await fetch(new URL(`/auth/saml/${tenantId}/acs`, API), {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': testIp(),
      ...(binding && { cookie: binding }) },
    body: new URLSearchParams({ SAMLResponse, RelayState }),
  });
  return { status: response.status, location: response.headers.get('location') ?? '', handoffsBefore };
}

function responseOptions(ctx, started, nameId, overrides = {}) {
  return {
    issuer: IDP_ENTITY, audience: ctx.sp.entityId, destination: ctx.sp.acsUrl, recipient: ctx.sp.acsUrl,
    inResponseTo: started.id, nameId, ...overrides,
  };
}

function handoffOf(location) {
  const match = /#saml-handoff=([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(location);
  return match ? { tenantId: match[1], code: match[2] } : undefined;
}

/** Full SP-initiated round trip up to the ACS redirect. */
async function samlAcs(ctx, nameId, overrides = {}, pair = keyA) {
  const started = await startLogin(ctx.tenantId);
  const SAMLResponse = idp.buildResponse(responseOptions(ctx, started, nameId, overrides), pair);
  return { started, SAMLResponse, ...(await postAcs(ctx.tenantId, SAMLResponse, started.relayState, started.binding)) };
}

async function exchange(handoff, factor) {
  return request('/auth/saml/exchange', { method: 'POST', body: { ...handoff, ...(factor && { factor }) } });
}

async function samlSession(ctx, nameId, overrides, pair) {
  const acs = await samlAcs(ctx, nameId, overrides, pair);
  assert.equal(acs.status, 303);
  const handoff = handoffOf(acs.location);
  assert.ok(handoff, acs.location);
  assert.ok(acs.location.startsWith(WEB + '/#saml-handoff='));
  const result = await exchange(handoff);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return { ...result.body, handoff };
}

async function assertAcsRejected(ctx, acs, reason) {
  assert.equal(acs.status, 303);
  assert.equal(acs.location, WEB + '/#saml-error=sign_in_failed');
  const rows = await adminQuery(`SELECT detail->>'reason' AS reason FROM tenant_audit_events
    WHERE tenant_id = $1 AND action = 'auth.saml.login_failed'`, [ctx.tenantId]);
  assert.ok(rows.some((row) => row.reason === reason), `expected audit reason ${reason}, got ${JSON.stringify(rows)}`);
  assert.equal(await handoffCount(ctx.tenantId), acs.handoffsBefore, 'no handoff may be issued for a rejected response');
}

async function member(ctx, extra = {}) {
  return provision({ tenantId: ctx.tenantId, email: `${randomUUID().slice(0, 12)}@example.test`, ...extra });
}

const base32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function codeAt(secret, step) {
  const keyBits = [...secret].map((char) => base32.indexOf(char).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(keyBits.match(/.{8}/g).map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', key).update(counter).digest();
  return String((mac.readUInt32BE(mac.at(-1) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
async function enableTotp(identity) {
  const secret = Array.from(randomBytes(32), (byte) => base32[byte % 32]).join('');
  await adminQuery(`UPDATE authentication.login_credentials SET totp_secret = $3, totp_pending_until = NULL,
    totp_last_step = NULL, totp_failures = 0, totp_retry_after = NULL WHERE tenant_id = $1 AND user_id = $2`,
  [identity.tenantId, identity.userId, secret]);
  return () => codeAt(secret, Math.floor(Date.now() / 30_000));
}
const wrongCode = (code) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

async function passwordLogin(identity, ip, factor) {
  return request('/auth/login', { method: 'POST', headers: { 'x-forwarded-for': ip },
    body: { email: identity.email, password: identity.password, ...(factor && { factor }) } });
}

describe('Batch2-A seg2 W3 SAML SSO', () => {
  it('SAML-01 SP metadata / login URLs come from tenant configuration, never from the request Host', async () => {
    const ctx = await samlTenant();
    assert.deepEqual(ctx.sp, {
      entityId: `${WEB}/api/auth/saml/${ctx.tenantId}/metadata`, acsUrl: `${WEB}/api/auth/saml/${ctx.tenantId}/acs`,
      loginUrl: `${WEB}/api/auth/saml/${ctx.tenantId}/login`, metadataUrl: `${WEB}/api/auth/saml/${ctx.tenantId}/metadata`,
    });
    const api = new URL(API);
    const xml = await new Promise((resolve, reject) => {
      http.get({ host: api.hostname, port: api.port, path: `/auth/saml/${ctx.tenantId}/metadata`,
        headers: { Host: 'evil.example.test', 'X-Forwarded-Host': 'evil.example.test', 'x-forwarded-for': testIp() } }, (response) => {
        let body = '';
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, type: response.headers['content-type'], body }));
      }).on('error', reject);
    });
    assert.equal(xml.status, 200);
    assert.match(xml.type, /application\/samlmetadata\+xml/);
    assert.ok(xml.body.includes(`entityID="${ctx.sp.entityId}"`), xml.body);
    assert.ok(xml.body.includes(`Location="${ctx.sp.acsUrl}"`), xml.body);
    assert.ok(!xml.body.includes('evil.example.test'));
    // The AuthnRequest names the same ACS and SP issuer.
    const started = await startLogin(ctx.tenantId);
    assert.ok(started.xml.includes(`AssertionConsumerServiceURL="${ctx.sp.acsUrl}"`), started.xml);
    assert.ok(started.xml.includes(`>${ctx.sp.entityId}</saml:Issuer>`), started.xml);
    // The request id is stored server-side, bound to a hashed RelayState.
    const rows = await adminQuery('SELECT relay_state_hash, consumed_at FROM saml_authn_requests WHERE tenant_id = $1 AND request_id = $2',
      [ctx.tenantId, started.id]);
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].relay_state_hash, started.relayState);
    assert.equal(rows[0].consumed_at, null);
  });

  it('SAML-02 normal SAML sign-in (emailAddress NameID) yields a working session; handoff is one-time', async () => {
    const ctx = await samlTenant();
    const user = await member(ctx);
    const session = await samlSession(ctx, user.email);
    assert.equal(session.expiresIn, 3600);
    assert.equal(session.passwordChangeRequired, undefined);
    const profile = await expectRequest(200, '/auth/profile', { token: session.accessToken });
    assert.equal(profile.userId, user.userId);
    assert.equal(profile.authMethod, 'saml');
    await expectRequest(200, '/apps', { token: session.accessToken });
    // The handoff code cannot be exchanged twice.
    assert.equal((await exchange(session.handoff)).status, 401);
    const audit = await adminQuery(`SELECT action FROM tenant_audit_events WHERE tenant_id = $1 AND actor_id = $2
      AND action IN ('auth.saml.assertion_accepted', 'auth.saml.login')`, [ctx.tenantId, user.userId]);
    assert.deepEqual(audit.map((row) => row.action).sort(), ['auth.saml.assertion_accepted', 'auth.saml.login']);
  });

  it('SAML-03 wrong Issuer is rejected', async () => {
    const ctx = await samlTenant();
    const user = await member(ctx);
    const acs = await samlAcs(ctx, user.email, { issuer: 'https://evil-idp.example.test/entity' });
    await assertAcsRejected(ctx, acs, 'issuer');
  });

  it('SAML-04 wrong Audience is rejected', async () => {
    const ctx = await samlTenant();
    const user = await member(ctx);
    const acs = await samlAcs(ctx, user.email, { audience: 'https://other-sp.example.test/metadata' });
    await assertAcsRejected(ctx, acs, 'audience');
  });

  it('SAML-05 wrong Destination is rejected', async () => {
    const ctx = await samlTenant();
    const user = await member(ctx);
    const acs = await samlAcs(ctx, user.email, { destination: 'https://other-sp.example.test/acs' });
    await assertAcsRejected(ctx, acs, 'destination');
  });

  it('SAML-06 wrong Recipient is rejected', async () => {
    const ctx = await samlTenant();
    const user = await member(ctx);
    const acs = await samlAcs(ctx, user.email, { recipient: 'https://other-sp.example.test/acs' });
    await assertAcsRejected(ctx, acs, 'recipient');
  });

  it('SAML-07 missing InResponseTo (unsolicited response) is rejected', async () => {
    const ctx = await samlTenant();
    const user = await member(ctx);
    const acs = await samlAcs(ctx, user.email, { omitInResponseTo: true });
    await assertAcsRejected(ctx, acs, 'in_response_to');
  });

  it('SAML-08 replayed response is rejected (same RelayState, and re-bound to a new request)', async () => {
    const ctx = await samlTenant();
    const user = await member(ctx);
    const first = await samlAcs(ctx, user.email);
    assert.ok(handoffOf(first.location));
    // 1) Same response + same RelayState again: request already consumed.
    const again = await postAcs(ctx.tenantId, first.SAMLResponse, first.started.relayState, first.started.binding);
    await assertAcsRejected(ctx, again, 'replayed_request');
    // 2) Same response under a fresh request's RelayState: InResponseTo
    //    names the consumed request, not the fresh one.
    const fresh = await startLogin(ctx.tenantId);
    const rebound = await postAcs(ctx.tenantId, first.SAMLResponse, fresh.relayState, fresh.binding);
    await assertAcsRejected(ctx, rebound, 'in_response_to');
    const consumed = await adminQuery('SELECT request_id, consumed_at FROM saml_authn_requests WHERE tenant_id = $1', [ctx.tenantId]);
    assert.equal(consumed.length, 2);
    assert.ok(consumed.every((row) => row.consumed_at !== null), 'every request is single-use');
  });

  it('SAML-09 expired assertion is rejected (library clock-skew convention: 0 ms)', async () => {
    const ctx = await samlTenant();
    assert.equal(ctx.view.clockSkewMs, 0);
    const user = await member(ctx);
    const now = Date.now();
    const acs = await samlAcs(ctx, user.email, { issueInstantMs: now - 10 * 60_000, notOnOrAfterMs: now - 1000 });
    await assertAcsRejected(ctx, acs, 'assertion_time');
  });

  it('SAML-10 tampered RelayState is rejected', async () => {
    const ctx = await samlTenant();
    const user = await member(ctx);
    const started = await startLogin(ctx.tenantId);
    const SAMLResponse = idp.buildResponse(responseOptions(ctx, started, user.email), keyA);
    const tampered = started.relayState.slice(0, -2) + (started.relayState.endsWith('AA') ? 'BB' : 'AA');
    const acs = await postAcs(ctx.tenantId, SAMLResponse, tampered, started.binding);
    await assertAcsRejected(ctx, acs, 'relay_state');
  });

  it('SAML-11 malicious XML: XXE DOCTYPE refused; post-signature tampering fails signature verification', async () => {
    const ctx = await samlTenant();
    const user = await member(ctx);
    const started = await startLogin(ctx.tenantId);
    const xxe = idp.xxeResponse(responseOptions(ctx, started, user.email));
    const acs = await postAcs(ctx.tenantId, xxe, started.relayState, started.binding);
    await assertAcsRejected(ctx, acs, 'malicious_xml');
    assert.ok(!acs.location.includes('root:'));
    // Behind the DOCTYPE refusal, the library's own parsers (the ones the
    // SP uses) never resolve the external entity either.
    const libraryXml = require(require.resolve('@node-saml/node-saml/lib/xml',
      { paths: [require('node:path').join(__dirname, '../../../apps/api')] }));
    const decoded = Buffer.from(xxe, 'base64').toString('utf8');
    await assert.rejects(libraryXml.parseDomFromString(decoded), /entity not found/);
    await assert.rejects(libraryXml.parseXml2JsFromString(decoded));
    // Signed for one user, NameID swapped to another after signing.
    const victim = await member(ctx);
    const next = await startLogin(ctx.tenantId);
    const signed = Buffer.from(idp.buildResponse(responseOptions(ctx, next, user.email), keyA), 'base64').toString('utf8');
    const swapped = Buffer.from(signed.replace(`>${user.email}<`, `>${victim.email}<`), 'utf8').toString('base64');
    const forged = await postAcs(ctx.tenantId, swapped, next.relayState, next.binding);
    await assertAcsRejected(ctx, forged, 'signature');
  });

  it('SAML-12 persistent NameID maps only through the stored IdP identity <-> user_id binding', async () => {
    const ctx = await samlTenant({ format: 'persistent' });
    const user = await member(ctx);
    const persistentId = 'pid-' + randomBytes(8).toString('hex');
    // Unbound persistent id: no login, even though nothing else differs.
    const unbound = await samlAcs(ctx, persistentId, { nameIdFormat: idp.FORMATS.persistent });
    await assertAcsRejected(ctx, unbound, 'no_matching_user');
    await expectRequest(200, '/tenant/saml/identity-links', { method: 'PUT', token: ctx.token,
      body: { userId: user.userId, nameId: persistentId } });
    const stored = await adminQuery('SELECT user_id, idp_entity_id FROM saml_identity_links WHERE tenant_id = $1 AND name_id = $2',
      [ctx.tenantId, persistentId]);
    assert.deepEqual(stored, [{ user_id: user.userId, idp_entity_id: IDP_ENTITY }]);
    const session = await samlSession(ctx, persistentId, { nameIdFormat: idp.FORMATS.persistent });
    assert.equal((await expectRequest(200, '/auth/profile', { token: session.accessToken })).userId, user.userId);
    // The user's email as a persistent id does not fall back to email matching.
    const byEmail = await samlAcs(ctx, user.email, { nameIdFormat: idp.FORMATS.persistent });
    assert.equal(handoffOf(byEmail.location), undefined);
    // A different NameID format than configured is refused.
    const wrongFormat = await samlAcs(ctx, persistentId, { nameIdFormat: idp.FORMATS.emailAddress });
    assert.equal(handoffOf(wrongFormat.location), undefined);
    const reasons = (await adminQuery(`SELECT detail->>'reason' AS reason FROM tenant_audit_events
      WHERE tenant_id = $1 AND action = 'auth.saml.login_failed'`, [ctx.tenantId])).map((row) => row.reason).sort();
    assert.deepEqual(reasons, ['name_id_format', 'no_matching_user', 'no_matching_user']);
  });

  it('SAML-13 unspecified NameID format maps by exact login name (email)', async () => {
    const ctx = await samlTenant({ format: 'unspecified' });
    const user = await member(ctx);
    const session = await samlSession(ctx, user.email, { nameIdFormat: idp.FORMATS.unspecified });
    assert.equal((await expectRequest(200, '/auth/profile', { token: session.accessToken })).userId, user.userId);
    // No Format attribute is "unspecified" too.
    const bare = await samlSession(ctx, user.email, { nameIdFormat: null });
    assert.equal((await expectRequest(200, '/auth/profile', { token: bare.accessToken })).userId, user.userId);
  });

  it('SAML-14 no matching user fails, is audited, and creates no account', async () => {
    const ctx = await samlTenant();
    const before = await adminQuery('SELECT count(*)::int AS n FROM users WHERE tenant_id = $1', [ctx.tenantId]);
    const stranger = `nobody-${randomUUID().slice(0, 8)}@example.test`;
    const acs = await samlAcs(ctx, stranger);
    await assertAcsRejected(ctx, acs, 'no_matching_user');
    // Near-miss (fuzzy) identifiers do not match an existing user either.
    const user = await member(ctx);
    const nearMiss = await samlAcs(ctx, ' ' + user.email);
    assert.equal(handoffOf(nearMiss.location), undefined);
    const after = await adminQuery('SELECT count(*)::int AS n FROM users WHERE tenant_id = $1', [ctx.tenantId]);
    assert.equal(after[0].n, before[0].n + 1, 'only the test-provisioned member was added');
    const created = await adminQuery('SELECT count(*)::int AS n FROM users WHERE tenant_id = $1 AND email = $2', [ctx.tenantId, stranger]);
    assert.equal(created[0].n, 0);
  });

  it('SAML-15 enforce_saml_only refuses password login for ordinary users and ordinary administrators', async () => {
    const ctx = await samlTenant({ enforce: true });
    const user = await member(ctx);
    const otherAdmin = await member(ctx, { isAdmin: true });
    for (const identity of [user, otherAdmin, ctx.admin]) {
      const result = await passwordLogin(identity, testIp());
      assert.equal(result.status, 401, JSON.stringify(result.body));
      assert.equal(result.body.accessToken, undefined);
    }
    const refused = await adminQuery(`SELECT actor_id FROM tenant_audit_events WHERE tenant_id = $1
      AND action = 'auth.password_login_refused' AND detail->>'reason' = 'saml_enforced'`, [ctx.tenantId]);
    assert.equal(refused.length, 3);
    // SAML sign-in is the way in.
    const session = await samlSession(ctx, user.email);
    await expectRequest(200, '/auth/profile', { token: session.accessToken });
  });

  describe('break-glass emergency administrator under enforce_saml_only', () => {
    async function breakGlassTenant() {
      const ctx = await samlTenant({ enforce: true, cidrs: ['198.51.100.0/24'] });
      const emergency = await member(ctx, { isAdmin: true });
      await expectRequest(200, `/tenant/saml/break-glass/${emergency.userId}`, { method: 'PUT', token: ctx.token, body: { breakGlass: true } });
      return { ctx, emergency };
    }
    const events = (tenantId, action) => adminQuery(`SELECT detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = $2`, [tenantId, action]);
    const notices = (tenantId, eventType) => adminQuery(`SELECT user_id, priority, payload FROM notifications
      WHERE tenant_id = $1 AND event_type = $2`, [tenantId, eventType]);

    it('SAML-16 break-glass signs in with local TOTP from an allowed source network (audited high + notified)', async () => {
      const { ctx, emergency } = await breakGlassTenant();
      const code = await enableTotp(emergency);
      const challenge = await passwordLogin(emergency, '198.51.100.7');
      assert.equal(challenge.status, 200);
      assert.deepEqual(challenge.body, { secondFactorRequired: true });
      const signedIn = await passwordLogin(emergency, '198.51.100.7', code());
      assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
      await expectRequest(200, '/auth/profile', { token: signedIn.body.accessToken });
      const audit = await events(ctx.tenantId, 'auth.break_glass.login_succeeded');
      assert.equal(audit.length, 1);
      assert.equal(audit[0].detail.priority, 'high');
      assert.equal(audit[0].detail.ip, '198.51.100.7');
      const sent = await notices(ctx.tenantId, 'BREAK_GLASS_LOGIN_SUCCEEDED');
      assert.deepEqual(sent.map((row) => row.user_id).sort(), [ctx.admin.userId, emergency.userId].sort());
      assert.ok(sent.every((row) => row.priority === 3));
    });

    it('SAML-17 break-glass from outside the allowed source network is refused (audited + notified)', async () => {
      const { ctx, emergency } = await breakGlassTenant();
      const code = await enableTotp(emergency);
      const result = await passwordLogin(emergency, '203.0.113.9', code());
      assert.equal(result.status, 401);
      assert.equal(result.body.accessToken, undefined);
      const audit = await events(ctx.tenantId, 'auth.break_glass.login_failed');
      assert.deepEqual(audit.map((row) => [row.detail.reason, row.detail.priority, row.detail.ip]), [['source_ip', 'high', '203.0.113.9']]);
      assert.equal((await notices(ctx.tenantId, 'BREAK_GLASS_LOGIN_FAILED')).length, 2);
      // A wrong password is a (failed) use of the account too.
      const wrong = await request('/auth/login', { method: 'POST', headers: { 'x-forwarded-for': '198.51.100.8' },
        body: { email: emergency.email, password: 'definitely-not-the-password' } });
      assert.equal(wrong.status, 401);
      const reasons = (await events(ctx.tenantId, 'auth.break_glass.login_failed')).map((row) => row.detail.reason).sort();
      assert.deepEqual(reasons, ['credentials', 'source_ip']);
    });

    it('SAML-18 break-glass without local TOTP is refused, and a wrong factor is refused', async () => {
      const { ctx, emergency } = await breakGlassTenant();
      const noTotp = await passwordLogin(emergency, '198.51.100.7');
      assert.equal(noTotp.status, 401);
      assert.equal(noTotp.body.secondFactorRequired, undefined);
      const code = await enableTotp(emergency);
      const wrong = await passwordLogin(emergency, '198.51.100.7', wrongCode(code()));
      assert.equal(wrong.status, 401);
      const reasons = (await events(ctx.tenantId, 'auth.break_glass.login_failed')).map((row) => row.detail.reason).sort();
      assert.deepEqual(reasons, ['factor', 'totp_not_enrolled']);
    });
  });

  it('SAML-19 dual certificate slots: rotation slot verifies; a revoked slot is refused', async () => {
    const ctx = await samlTenant({ slots: { current: () => keyA, next: () => keyB } });
    // Fingerprint / validity are parsed from the certificate itself.
    const { X509Certificate } = require('node:crypto');
    const expected = new X509Certificate(keyB.certificate);
    const next = ctx.view.certificates.find((slot) => slot.slot === 'next');
    assert.equal(next.fingerprintSha256, expected.fingerprint256.toUpperCase());
    assert.equal(Date.parse(next.notAfter), Date.parse(expected.validTo));
    assert.equal(Date.parse(next.notBefore), Date.parse(expected.validFrom));
    assert.equal(next.usable, true);
    assert.equal(ctx.view.certificates.length, 2);
    // Key material is never accepted.
    const withKey = await request('/tenant/saml/certificates', { method: 'PUT', token: ctx.token,
      body: { slot: 'next', certificatePem: keyB.privateKey + keyB.certificate } });
    assert.equal(withKey.status, 400);
    const user = await member(ctx);
    await samlSession(ctx, user.email, {}, keyB);
    await samlSession(ctx, user.email, {}, keyA);
    const revoked = await expectRequest(200, '/tenant/saml/certificates/revoke', { method: 'POST', token: ctx.token, body: { slot: 'next' } });
    assert.equal(revoked.certificates.find((slot) => slot.slot === 'next').usable, false);
    const refused = await samlAcs(ctx, user.email, {}, keyB);
    await assertAcsRejected(ctx, refused, 'signature');
    await samlSession(ctx, user.email, {}, keyA);
    const audit = await adminQuery(`SELECT action, detail->>'slot' AS slot FROM tenant_audit_events WHERE tenant_id = $1
      AND action IN ('tenant.saml.certificate_registered', 'tenant.saml.certificate_revoked') ORDER BY action, slot`, [ctx.tenantId]);
    assert.deepEqual(audit.map((row) => `${row.action}:${row.slot}`),
      ['tenant.saml.certificate_registered:current', 'tenant.saml.certificate_registered:next', 'tenant.saml.certificate_revoked:next']);
  });

  it('SAML-20 a TOTP-protected administrator still needs local TOTP after SAML before any session', async () => {
    const ctx = await samlTenant();
    const protectedAdmin = await member(ctx, { isAdmin: true });
    const code = await enableTotp(protectedAdmin);
    const acs = await samlAcs(ctx, protectedAdmin.email);
    const handoff = handoffOf(acs.location);
    assert.ok(handoff);
    const challenge = await exchange(handoff);
    assert.equal(challenge.status, 200);
    assert.deepEqual(challenge.body, { secondFactorRequired: true });
    const wrong = await exchange(handoff, wrongCode(code()));
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.accessToken, undefined);
    const ok = await exchange(handoff, code());
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const profile = await expectRequest(200, '/auth/profile', { token: ok.body.accessToken });
    assert.equal(profile.userId, protectedAdmin.userId);
    assert.equal(profile.authMethod, 'saml');
    assert.equal((await exchange(handoff, code())).status, 401, 'handoff consumed');
  });

  it('SAML-21 logout is a controlled redirect to the configured post-logout URL (no request-supplied target)', async () => {
    const target = 'https://portal.example.test/signed-out';
    const ctx = await samlTenant({ postLogoutRedirectUrl: target });
    const response = await fetch(new URL(`/auth/saml/${ctx.tenantId}/logout?RelayState=https://evil.example.test&target=https://evil.example.test`, API),
      { redirect: 'manual', headers: { 'x-forwarded-for': testIp() } });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), target);
    const plain = await samlTenant();
    const fallback = await fetch(new URL(`/auth/saml/${plain.tenantId}/logout`, API), { redirect: 'manual', headers: { 'x-forwarded-for': testIp() } });
    assert.equal(fallback.headers.get('location'), WEB + '/');
  });

  it('SAML-22 configuration guards: enforce needs a usable certificate; non-admins cannot read or write', async () => {
    const admin = await provision({ isAdmin: true });
    const token = await login(admin);
    const body = { enabled: true, idpEntityId: IDP_ENTITY, idpSsoUrl: IDP_SSO, nameIdFormat: 'emailAddress', enforceSamlOnly: true,
      publicBaseUrl: WEB, postLogoutRedirectUrl: null, breakGlassAllowedCidrs: [], securityContactUserId: null, expectedVersion: 0 };
    const refused = await request('/tenant/saml', { method: 'PUT', token, body });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.field, 'enforceSamlOnly');
    const badBase = await request('/tenant/saml', { method: 'PUT', token, body: { ...body, enforceSamlOnly: false, publicBaseUrl: 'http://evil.example.test/x' } });
    assert.equal(badBase.status, 400);
    const ordinary = await provision({ tenantId: admin.tenantId });
    const ordinaryToken = await login(ordinary);
    assert.equal((await request('/tenant/saml', { token: ordinaryToken })).status, 403);
    assert.equal((await request('/tenant/saml', { method: 'PUT', token: ordinaryToken, body: { ...body, enforceSamlOnly: false } })).status, 403);
    // Not configured: no SAML sign-in endpoint for this tenant.
    const start = await fetch(new URL(`/auth/saml/${admin.tenantId}/login`, API), { redirect: 'manual', headers: { 'x-forwarded-for': testIp() } });
    assert.equal(start.status, 404);
  });

  it('SAML-23 login CSRF: a valid SAMLResponse + RelayState pair from another browser context (no binding cookie) is refused', async () => {
    const ctx = await samlTenant();
    const attacker = await member(ctx);
    // The attacker harvests a fully valid pair in their own browser.
    const harvested = await startLogin(ctx.tenantId);
    const stored = await adminQuery('SELECT browser_binding_hash FROM saml_authn_requests WHERE tenant_id = $1 AND request_id = $2',
      [ctx.tenantId, harvested.id]);
    assert.equal(stored.length, 1);
    assert.match(stored[0].browser_binding_hash, /^[0-9a-f]{64}$/);
    assert.ok(!harvested.binding.includes(stored[0].browser_binding_hash), 'only the nonce hash is stored');
    const SAMLResponse = idp.buildResponse(responseOptions(ctx, harvested, attacker.email), keyA);
    // The victim's browser POSTs it to ACS without the attacker's cookie.
    const acs = await postAcs(ctx.tenantId, SAMLResponse, harvested.relayState);
    await assertAcsRejected(ctx, acs, 'browser_binding');
    // A victim browser holding its own (different) binding cookie is refused too.
    const victimBrowser = await startLogin(ctx.tenantId);
    const other = await startLogin(ctx.tenantId);
    const otherResponse = idp.buildResponse(responseOptions(ctx, other, attacker.email), keyA);
    const crossed = await postAcs(ctx.tenantId, otherResponse, other.relayState, victimBrowser.binding);
    await assertAcsRejected(ctx, crossed, 'browser_binding');
    // The rejected attempt consumed the request: the pair is burned.
    const retry = await postAcs(ctx.tenantId, SAMLResponse, harvested.relayState, harvested.binding);
    await assertAcsRejected(ctx, retry, 'replayed_request');
    // No session of any kind was issued for the attacker identity.
    const signedIn = await adminQuery(`SELECT count(*)::int AS n FROM tenant_audit_events WHERE tenant_id = $1 AND actor_id = $2
      AND action IN ('auth.saml.assertion_accepted', 'auth.saml.login')`, [ctx.tenantId, attacker.userId]);
    assert.equal(signedIn[0].n, 0);
    assert.equal(await handoffCount(ctx.tenantId), 0);
  });
});
