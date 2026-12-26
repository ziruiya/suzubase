// CORE-B8 small fix 3 (B2A-P3-1): the tenant perimeter (X-S1) verdict
// is enforced BEFORE the password/TOTP oracle in the login flow.
// Before the fix, a caller outside the trusted network learned, in
// order, whether the password was right (401 vs secondFactorRequired)
// and whether a TOTP code was right (401 vs a session) before the
// perimeter refusal was applied. Now an unadmitted caller gets one
// indistinguishable 401 for every credential combination, the denial
// is audited as auth.secure_access_denied, admitted callers keep the
// normal two-step flow, and a break-glass attempt from outside keeps
// its failed-use record (the perimeter has no break-glass bypass;
// that path governs SAML-enforced tenants).
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const { expectRequest, login, provision } = require('./support.cjs');

const api = process.env.TEST_API_URL ?? 'http://api:3000';
const TRUSTED_IP = '10.9.0.9';
const UNTRUSTED_IP = '203.0.113.7';

function codeAt(secret, step) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const keyBits = [...secret].map((char) => alphabet.indexOf(char).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(keyBits.match(/.{8}/g).map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', key).update(counter).digest();
  return String((mac.readUInt32BE(mac.at(-1) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

async function call(path, { method = 'GET', token, body, ip } = {}) {
  const response = await fetch(`${api}${path}`, {
    method,
    headers: {
      'x-forwarded-for': ip,
      ...(body && { 'content-type': 'application/json' }),
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const text = await response.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed };
}

async function sql(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

test('B8 admission: perimeter refusal precedes the password/TOTP oracle', async () => {
  const admin = await provision({ isAdmin: true });
  const session = await login(admin);

  // Enroll and enable TOTP for the administrator.
  const enrollment = await expectRequest(201, '/auth/totp/enrollment', {
    method: 'POST', token: session, body: { password: admin.password },
  });
  const step = Math.floor(Date.now() / 30_000);
  const { recoveryCodes } = await expectRequest(201, '/auth/totp/enable', {
    method: 'POST', token: session, body: { password: admin.password, factor: codeAt(enrollment.secret, step) },
  });

  // Enabling TOTP revoked the pre-enrollment session; sign in again
  // through the two-step flow to configure the perimeter.
  const relogin = await call('/auth/login', {
    method: 'POST', ip: TRUSTED_IP,
    body: { email: admin.email, password: admin.password, factor: codeAt(enrollment.secret, step + 1) },
  });
  assert.equal(relogin.status, 200, JSON.stringify(relogin.body));
  const adminSession = relogin.body.accessToken;

  // Turn the perimeter on: only 10.9.0.0/24 is admitted.
  const view = await call('/tenant/secure-access', { token: adminSession, ip: TRUSTED_IP });
  assert.equal(view.status, 200);
  const enabled = await call('/tenant/secure-access', {
    method: 'PUT', token: adminSession, ip: TRUSTED_IP,
    body: { mode: 'ip_or_certificate', trustedCidrs: ['10.9.0.0/24'], maxCertificatesPerUser: 5, expectedVersion: view.body.version },
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));

  const attempt = (ip, body) => call('/auth/login', { method: 'POST', ip, body });

  // Unadmitted + correct password: one generic 401, no challenge.
  const correctPassword = await attempt(UNTRUSTED_IP, { email: admin.email, password: admin.password });
  assert.equal(correctPassword.status, 401);
  assert.equal(correctPassword.body.message, 'Invalid credentials');
  assert.ok(!('secondFactorRequired' in correctPassword.body), 'no TOTP challenge leaks to unadmitted callers');

  // Unadmitted + wrong password: byte-identical outcome.
  const wrongPassword = await attempt(UNTRUSTED_IP, { email: admin.email, password: 'Wrong!Passw0rd' });
  assert.equal(wrongPassword.status, 401);
  assert.deepEqual(wrongPassword.body, correctPassword.body);

  // Unadmitted + correct password + a VALID TOTP code: still the same
  // 401 (before the fix this combination produced a session).
  const freshStep = Math.floor(Date.now() / 30_000);
  const withFactor = await attempt(UNTRUSTED_IP, {
    email: admin.email, password: admin.password, factor: codeAt(enrollment.secret, freshStep),
  });
  assert.equal(withFactor.status, 401);
  assert.deepEqual(withFactor.body, correctPassword.body);

  const denials = await sql(
    `SELECT 1 FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'auth.secure_access_denied'`,
    [admin.tenantId]);
  assert.ok(denials.length >= 2, 'each unadmitted attempt that passed credentials is audited as a perimeter denial');

  // Admitted callers keep the normal two-step flow.
  const challenge = await attempt(TRUSTED_IP, { email: admin.email, password: admin.password });
  assert.equal(challenge.status, 200);
  assert.deepEqual(challenge.body, { secondFactorRequired: true });
  // A recovery code signs the admitted caller in (TOTP codes are
  // single-use per step and the relogin already spent the next one).
  const signedIn = await attempt(TRUSTED_IP, {
    email: admin.email, password: admin.password, factor: recoveryCodes[0],
  });
  assert.equal(signedIn.status, 200);
  assert.ok(signedIn.body.accessToken, 'admitted caller with a valid factor signs in');
});

test('B8 admission: break-glass attempts outside the perimeter are refused and recorded', async () => {
  const admin = await provision({ isAdmin: true });
  const session = await login(admin);
  const glass = await provision({ tenantId: admin.tenantId, isAdmin: true });
  await sql('UPDATE tenant_members SET break_glass = true WHERE tenant_id = $1 AND user_id = $2',
    [admin.tenantId, glass.userId]);
  const view = await call('/tenant/secure-access', { token: session, ip: TRUSTED_IP });
  const enabled = await call('/tenant/secure-access', {
    method: 'PUT', token: session, ip: TRUSTED_IP,
    body: { mode: 'ip_or_certificate', trustedCidrs: ['10.9.0.0/24'], maxCertificatesPerUser: 5, expectedVersion: view.body.version },
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));

  const memberBlocked = await call('/auth/login', {
    method: 'POST', ip: UNTRUSTED_IP, body: { email: admin.email, password: admin.password },
  });
  assert.equal(memberBlocked.status, 401, 'ordinary members are refused outside the perimeter');

  // The X-S1 perimeter has no break-glass bypass (the break-glass
  // path governs SAML-enforced tenants, not admission). What the
  // early refusal must preserve is the failed-use record: the audit
  // event and the administrator notification the deferred refusal
  // used to write after the credential transaction.
  const glassLogin = await call('/auth/login', {
    method: 'POST', ip: UNTRUSTED_IP, body: { email: glass.email, password: glass.password },
  });
  assert.equal(glassLogin.status, 401, 'break-glass sign-in is still refused outside the perimeter');
  const uses = await sql(
    `SELECT detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'auth.break_glass.login_failed'`,
    [admin.tenantId]);
  assert.ok(uses.some((row) => row.detail?.reason === 'secure_access_denied'),
    'the refused break-glass attempt is recorded with the admission reason');
});
