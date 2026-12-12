'use strict';
// Batch2-A seg3: X-S1 client certificates (Secure Access). Permanent
// regression. Every case drives a live API over HTTP. The trusted reverse
// proxy (deploy/caddy/) is simulated exactly as the API sees it: the test
// client connects over loopback (a TRUSTED_PROXY_IPS peer of the shared
// API) and sends the fingerprint header the proxy would inject. The
// "untrusted peer" and "machine ingress hostname" cases use a second API
// instance spawned by this file with TRUSTED_PROXY_IPS excluding loopback
// and SUZUBASE_MACHINE_HOSTS set. Certificates are generated per run with
// the system openssl CLI (fictitious test PKI, no private key ever leaves
// the temp directory). Direct DB access (admin role) is used only to
// arrange edge states and read back ground truth.
const assert = require('node:assert/strict');
const http = require('node:http');
const { execFileSync, spawn } = require('node:child_process');
const { randomBytes, randomUUID, X509Certificate } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { Client } = require('pg');
const { describe, it, before, after } = require('node:test');
const { createApp, login, provision, stopChildProcess } = require('./support.cjs');

const API = process.env.TEST_API_URL ?? 'http://api:3000';
const SPAWN_PORT = 13094;
const SPAWN = `http://127.0.0.1:${SPAWN_PORT}`;
const MACHINE_HOST = 'machine.sb2a.test';
const HEADER = 'x-suzubase-client-cert-fingerprint';
const NO_CERT = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const TRUSTED_IP = '10.99.0.5';
const TRUSTED_CIDR = '10.99.0.0/16';
const OUTSIDE_IP = '198.51.100.7';

// ---------------------------------------------------------------------------
// fictitious test PKI
// ---------------------------------------------------------------------------
let pkiDir;
let serial = 0;
function ossl(args) { execFileSync('openssl', args, { cwd: pkiDir, stdio: ['ignore', 'pipe', 'pipe'] }); }
const ecKey = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
function makeCa(name, { ca = true } = {}) {
  ossl(['req', '-x509', ...ecKey, '-keyout', `${name}-key.pem`, '-out', `${name}.pem`, '-days', '3650', '-subj', `/CN=${name}`,
    '-addext', `basicConstraints=critical,CA:${ca ? 'TRUE' : 'FALSE'}`, ...(ca ? ['-addext', 'keyUsage=critical,keyCertSign,cRLSign'] : [])]);
  return { name, pem: readFileSync(join(pkiDir, `${name}.pem`), 'utf8') };
}
function makeDevice(ca, { days = 730, eku = 'clientAuth' } = {}) {
  const name = `dev${++serial}-${randomBytes(3).toString('hex')}`;
  ossl(['req', ...ecKey, '-keyout', `${name}-key.pem`, '-out', `${name}.csr`, '-subj', `/CN=${name}/O=SB2A test`]);
  writeFileSync(join(pkiDir, `${name}.ext`), `basicConstraints=CA:FALSE\nextendedKeyUsage=${eku}\n`);
  ossl(['x509', '-req', '-in', `${name}.csr`, '-CA', `${ca.name}.pem`, '-CAkey', `${ca.name}-key.pem`,
    '-set_serial', '0x' + randomBytes(8).toString('hex'), '-out', `${name}.pem`, '-days', String(days), '-extfile', `${name}.ext`]);
  const pem = readFileSync(join(pkiDir, `${name}.pem`), 'utf8');
  const x509 = new X509Certificate(pem);
  return {
    name, pem, keyPem: readFileSync(join(pkiDir, `${name}-key.pem`), 'utf8'),
    fingerprint: x509.fingerprint256.replace(/:/g, '').toLowerCase(),
    serial: x509.serialNumber.toUpperCase().replace(/^0+(?=.)/, ''),
    notAfter: new Date(x509.validTo).toISOString(),
  };
}

let caA1; let caA2; let caA3; let caB; let notCa;
before(() => {
  pkiDir = mkdtempSync(join(tmpdir(), 'sb2a-xs1-'));
  caA1 = makeCa('caA1'); caA2 = makeCa('caA2'); caA3 = makeCa('caA3'); caB = makeCa('caB'); notCa = makeCa('leafOnly', { ca: false });
});
after(() => { if (pkiDir) rmSync(pkiDir, { recursive: true, force: true }); });

// ---------------------------------------------------------------------------
// HTTP (node:http so the Host header can be set explicitly)
// ---------------------------------------------------------------------------
function call(path, { base = API, method = 'GET', token, body, ip = '127.0.0.1', fp, host, headers = {} } = {}) {
  const url = new URL(path, base);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolvePromise, reject) => {
    const req = http.request(url, {
      method,
      headers: {
        ...(ip && { 'x-forwarded-for': ip }),
        ...(fp && { [HEADER]: fp }),
        ...(host && { host }),
        ...(token && { authorization: `Bearer ${token}` }),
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
        resolvePromise({ status: res.statusCode, body: parsed, headers: res.headers });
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
  return result.body;
}

async function adminQuery(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

// ---------------------------------------------------------------------------
// tenant fixtures
// ---------------------------------------------------------------------------
async function secureTenant({ anchors = [() => caA1] } = {}) {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  for (const ca of anchors) {
    await expectCall(201, '/tenant/secure-access/anchors', { method: 'POST', token, body: { label: ca().name, certificatePem: ca().pem } });
  }
  return { admin, token, tenantId: admin.tenantId };
}
async function member(ctx) {
  const identity = await provision({ tenantId: ctx.tenantId, email: `${randomUUID().slice(0, 12)}@example.test` });
  return { ...identity, token: await login(identity) };
}
async function register(ctx, userId, device, extra = {}) {
  return expectCall(201, '/tenant/secure-access/certificates', {
    method: 'POST', token: ctx.token, ip: TRUSTED_IP, body: { userId, deviceLabel: device.name, certificatePem: device.pem, ...extra },
  });
}
async function enable(ctx, { cidrs = [TRUSTED_CIDR], limit = 5 } = {}) {
  const view = await expectCall(200, '/tenant/secure-access', { token: ctx.token, ip: TRUSTED_IP });
  return expectCall(200, '/tenant/secure-access', { method: 'PUT', token: ctx.token, ip: TRUSTED_IP, body: {
    mode: 'ip_or_certificate', trustedCidrs: cidrs, maxCertificatesPerUser: limit, expectedVersion: view.version,
  } });
}
async function setLimit(ctx, limit, mode = 'off') {
  const view = await expectCall(200, '/tenant/secure-access', { token: ctx.token, ip: TRUSTED_IP });
  return call('/tenant/secure-access', { method: 'PUT', token: ctx.token, ip: TRUSTED_IP, body: {
    mode, trustedCidrs: view.trustedCidrs, maxCertificatesPerUser: limit, expectedVersion: view.version,
  } });
}
const auditRows = (tenantId, action) => adminQuery(
  'SELECT detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = $2 ORDER BY created_at', [tenantId, action]);

// ---------------------------------------------------------------------------
// second API instance: loopback is NOT a trusted proxy; machine hostname set
// ---------------------------------------------------------------------------
let child;
async function spawned() {
  if (child) return;
  child = spawn(process.execPath, ['apps/api/dist/main.js'], {
    cwd: resolve(__dirname, '../../..'),
    env: { ...process.env, PORT: String(SPAWN_PORT), TRUSTED_PROXY_IPS: '192.0.2.1', SUZUBASE_MACHINE_HOSTS: `${MACHINE_HOST},machine-alt.sb2a.test` },
    stdio: 'ignore',
  });
  const deadline = Date.now() + 90000;
  for (;;) {
    try { if ((await fetch(SPAWN + '/health')).status === 200) return; } catch { /* not up yet */ }
    assert.ok(Date.now() < deadline, 'secure-access test API did not come up');
    await new Promise((r) => setTimeout(r, 500));
  }
}
after(async () => { await stopChildProcess(child); });

describe('Batch2-A seg3 X-S1 Secure Access', () => {
  it('XS1-01 registration derives serial / fingerprint / validity from the certificate; nothing can be typed in', async () => {
    const ctx = await secureTenant();
    const user = await member(ctx);
    const device = makeDevice(caA1, { days: 800 });
    const before = Date.now();
    const row = await register(ctx, user.userId, device);
    assert.equal(row.fingerprintSha256, device.fingerprint);
    assert.equal(row.serialNumber, device.serial);
    assert.equal(Date.parse(row.notAfter), Date.parse(device.notAfter));
    assert.equal(row.status, 'active');
    assert.equal(row.lastUsedAt, null);
    // Effective expiry: certificate notAfter (800 d) capped at the 365-day default.
    const expires = Date.parse(row.expiresAt);
    assert.ok(expires >= before + 365 * 86_400_000 - 60_000 && expires <= Date.now() + 365 * 86_400_000, row.expiresAt);
    // Explicit shorter validity; a certificate shorter than the default keeps its own notAfter.
    const short = await register(ctx, user.userId, makeDevice(caA1), { validityDays: 30 });
    assert.ok(Math.abs(Date.parse(short.expiresAt) - (Date.now() + 30 * 86_400_000)) < 120_000);
    const brief = makeDevice(caA1, { days: 10 });
    assert.equal(Date.parse((await register(ctx, user.userId, brief)).expiresAt), Date.parse(brief.notAfter));
    // Hand-filled fields are not part of the contract (strict input).
    const typed = await call('/tenant/secure-access/certificates', { method: 'POST', token: ctx.token, body: {
      userId: user.userId, deviceLabel: 'x', certificatePem: makeDevice(caA1).pem, fingerprintSha256: 'a'.repeat(64) } });
    assert.equal(typed.status, 400);
    await expectCall(400, '/tenant/secure-access/certificates', { method: 'POST', token: ctx.token,
      body: { userId: user.userId, deviceLabel: 'x', certificatePem: makeDevice(caA1).pem, validityDays: 366 } });
    // Private key material, a foreign CA's certificate, a CA as device, a non-client EKU, a non-CA anchor.
    const foreign = makeDevice(caB);
    for (const [pem, pattern] of [
      [device.keyPem + makeDevice(caA1).pem, /public certificate/],
      [foreign.pem, /not signed by an active trust anchor/],
      [caA2.pem, /must not be a CA/],
      [makeDevice(caA1, { eku: 'serverAuth' }).pem, /client authentication/],
      ['not a certificate', /Exactly one PEM/],
    ]) {
      const refused = await call('/tenant/secure-access/certificates', { method: 'POST', token: ctx.token,
        body: { userId: user.userId, deviceLabel: 'x', certificatePem: pem } });
      assert.equal(refused.status, 400, JSON.stringify(refused.body));
      assert.match(refused.body.message, pattern);
    }
    const leafAnchor = await call('/tenant/secure-access/anchors', { method: 'POST', token: ctx.token, body: { label: 'leaf', certificatePem: notCa.pem } });
    assert.equal(leafAnchor.status, 400);
    assert.match(leafAnchor.body.message, /CA certificate/);
    // Duplicate registration of the same certificate is refused.
    const again = await call('/tenant/secure-access/certificates', { method: 'POST', token: ctx.token,
      body: { userId: user.userId, deviceLabel: 'dup', certificatePem: device.pem } });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'certificate_already_registered');
    // Ground truth + audit (no PEM in the audit trail).
    const [stored] = await adminQuery('SELECT serial_number, fingerprint_sha256, created_by FROM user_device_certificates WHERE tenant_id = $1 AND id = $2',
      [ctx.tenantId, row.id]);
    assert.deepEqual(stored, { serial_number: device.serial, fingerprint_sha256: device.fingerprint, created_by: ctx.admin.userId });
    const audits = await auditRows(ctx.tenantId, 'tenant.secure_access.certificate_registered');
    assert.equal(audits.length, 3);
    assert.ok(audits.every(({ detail }) => !JSON.stringify(detail).includes('BEGIN')));
    // A regular member cannot administer Secure Access.
    await expectCall(403, '/tenant/secure-access/certificates', { method: 'POST', token: user.token,
      body: { userId: user.userId, deviceLabel: 'self', certificatePem: makeDevice(caA1).pem } });
  });

  it('XS1-02 per-user limit: default 5 valid certificates, tenant-adjustable, hard cap 20', async () => {
    const ctx = await secureTenant();
    const user = await member(ctx);
    const rows = [];
    for (let i = 0; i < 5; i += 1) rows.push(await register(ctx, user.userId, makeDevice(caA1)));
    const sixth = makeDevice(caA1);
    const refused = await call('/tenant/secure-access/certificates', { method: 'POST', token: ctx.token,
      body: { userId: user.userId, deviceLabel: 'sixth', certificatePem: sixth.pem } });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'certificate_limit_exceeded');
    assert.equal(refused.body.limit, 5);
    // Another user is counted separately.
    const other = await member(ctx);
    await register(ctx, other.userId, makeDevice(caA1));
    // A revoked certificate no longer counts.
    await expectCall(200, `/tenant/secure-access/certificates/${rows[0].id}/revoke`, { method: 'POST', token: ctx.token });
    await register(ctx, user.userId, sixth);
    // Tenant raises the limit to the hard cap; 21 is refused by the API.
    assert.equal((await setLimit(ctx, 21)).status, 400);
    assert.equal((await setLimit(ctx, 20)).status, 200);
    for (let i = 5; i < 20; i += 1) await register(ctx, user.userId, makeDevice(caA1));
    const overHard = await call('/tenant/secure-access/certificates', { method: 'POST', token: ctx.token,
      body: { userId: user.userId, deviceLabel: 'over', certificatePem: makeDevice(caA1).pem } });
    assert.equal(overHard.status, 409);
    assert.equal(overHard.body.limit, 20);
    assert.equal(overHard.body.hardLimit, 20);
    const [{ n }] = await adminQuery('SELECT count(*)::int AS n FROM user_device_certificates WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL',
      [ctx.tenantId, user.userId]);
    assert.equal(n, 20);
    // The hard cap is also a database constraint on the tenant setting.
    await assert.rejects(adminQuery('UPDATE tenant_secure_access_configs SET max_certificates_per_user = 21 WHERE tenant_id = $1', [ctx.tenantId]),
      /tenant_secure_access_configs_limit_check/);
  });

  it('XS1-03 revocation is authoritative and immediate; revoking one device leaves the others working', async () => {
    const ctx = await secureTenant();
    const user = await member(ctx);
    const laptop = makeDevice(caA1);
    const phone = makeDevice(caA1);
    const laptopRow = await register(ctx, user.userId, laptop);
    await register(ctx, user.userId, phone);
    await enable(ctx);
    await expectCall(200, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: laptop.fingerprint });
    const revoked = await expectCall(200, `/tenant/secure-access/certificates/${laptopRow.id}/revoke`,
      { method: 'POST', token: ctx.token, ip: TRUSTED_IP });
    assert.equal(revoked.status, 'revoked');
    assert.equal(revoked.revokeReason, 'admin');
    // Reported success == committed state.
    const [row] = await adminQuery('SELECT revoked_at, revoke_reason FROM user_device_certificates WHERE tenant_id = $1 AND id = $2', [ctx.tenantId, laptopRow.id]);
    assert.ok(row.revoked_at);
    assert.equal(row.revoke_reason, 'admin');
    const denied = await expectCall(403, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: laptop.fingerprint });
    assert.equal(denied.code, 'secure_access_denied');
    await expectCall(200, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: phone.fingerprint });
    // Revoked is permanent: the same certificate cannot be registered again.
    const again = await call('/tenant/secure-access/certificates', { method: 'POST', token: ctx.token, ip: TRUSTED_IP,
      body: { userId: user.userId, deviceLabel: 'again', certificatePem: laptop.pem } });
    assert.equal(again.status, 409);
    assert.equal((await auditRows(ctx.tenantId, 'tenant.secure_access.certificate_revoked')).length, 1);
    // Unknown certificate id: 404, nothing reported as revoked.
    await expectCall(404, `/tenant/secure-access/certificates/${randomUUID()}/revoke`, { method: 'POST', token: ctx.token, ip: TRUSTED_IP });
  });

  it('XS1-04 a certificate registered in another tenant is refused', async () => {
    const tenantA = await secureTenant();
    const tenantB = await secureTenant({ anchors: [() => caB] });
    const userA = await member(tenantA);
    const userB = await member(tenantB);
    const deviceB = makeDevice(caB);
    await register(tenantB, userB.userId, deviceB);
    await enable(tenantA);
    await enable(tenantB);
    await expectCall(200, '/auth/profile', { token: userB.token, ip: OUTSIDE_IP, fp: deviceB.fingerprint });
    const denied = await expectCall(403, '/auth/profile', { token: userA.token, ip: OUTSIDE_IP, fp: deviceB.fingerprint });
    assert.equal(denied.code, 'secure_access_denied');
    // Pre-identification (SAML sign-in) of tenant A also refuses tenant B's certificate.
    await expectCall(403, `/auth/saml/${tenantA.tenantId}/login`, { ip: OUTSIDE_IP, fp: deviceB.fingerprint });
    // And tenant B's certificate cannot even be registered in tenant A (wrong anchor).
    const refused = await call('/tenant/secure-access/certificates', { method: 'POST', token: tenantA.token, ip: TRUSTED_IP,
      body: { userId: userA.userId, deviceLabel: 'foreign', certificatePem: deviceB.pem } });
    assert.equal(refused.status, 400);
  });

  it('XS1-05 a disabled user\'s certificates stop working (dynamic member check + U-15 revocation)', async () => {
    const ctx = await secureTenant();
    const user = await member(ctx);
    const other = await member(ctx);
    const device = makeDevice(caA1);
    const otherDevice = makeDevice(caA1);
    await register(ctx, user.userId, device);
    const otherRow = await register(ctx, other.userId, otherDevice);
    await enable(ctx);
    await expectCall(404, `/auth/saml/${ctx.tenantId}/login`, { ip: OUTSIDE_IP, fp: device.fingerprint }); // gate passed (SAML unconfigured)
    // Dynamic check alone: membership disabled underneath, certificate row untouched.
    await adminQuery('UPDATE tenant_members SET disabled_at = now(), status = \'inactive\' WHERE tenant_id = $1 AND user_id = $2', [ctx.tenantId, other.userId]);
    const dynamic = await expectCall(403, `/auth/saml/${ctx.tenantId}/login`, { ip: OUTSIDE_IP, fp: otherDevice.fingerprint });
    assert.equal(dynamic.code, 'secure_access_denied');
    const [untouched] = await adminQuery('SELECT revoked_at FROM user_device_certificates WHERE tenant_id = $1 AND id = $2', [ctx.tenantId, otherRow.id]);
    assert.equal(untouched.revoked_at, null);
    // Administrative disable (seg1 U-15 path): every certificate revoked in the same transaction.
    await expectCall(201, `/tenant/users/${user.userId}/disable`, { method: 'POST', token: ctx.token, ip: TRUSTED_IP });
    const rows = await adminQuery('SELECT revoke_reason FROM user_device_certificates WHERE tenant_id = $1 AND user_id = $2', [ctx.tenantId, user.userId]);
    assert.deepEqual(rows, [{ revoke_reason: 'member_disabled' }]);
    const [audit] = await auditRows(ctx.tenantId, 'tenant.member.disabled');
    assert.equal(audit.detail.revokedCertificates, 1);
    await expectCall(403, `/auth/saml/${ctx.tenantId}/login`, { ip: OUTSIDE_IP, fp: device.fingerprint });
    // Re-enabling the member does not revive the certificate.
    await adminQuery('UPDATE tenant_members SET disabled_at = NULL, status = \'active\' WHERE tenant_id = $1 AND user_id = $2', [ctx.tenantId, user.userId]);
    await expectCall(403, `/auth/saml/${ctx.tenantId}/login`, { ip: OUTSIDE_IP, fp: device.fingerprint });
  });

  it('XS1-06 a certificate of another user than the signed-in principal is refused with 403', async () => {
    const ctx = await secureTenant();
    const alice = await member(ctx);
    const bob = await member(ctx);
    const aliceDevice = makeDevice(caA1);
    await register(ctx, alice.userId, aliceDevice);
    await enable(ctx);
    await expectCall(200, '/auth/profile', { token: alice.token, ip: OUTSIDE_IP, fp: aliceDevice.fingerprint });
    const mismatch = await expectCall(403, '/auth/profile', { token: bob.token, ip: OUTSIDE_IP, fp: aliceDevice.fingerprint });
    assert.equal(mismatch.code, 'certificate_principal_mismatch');
    // Password login: Bob's credentials with Alice's device are refused (audited with the real reason).
    const loginAttempt = await call('/auth/login', { method: 'POST', ip: OUTSIDE_IP, fp: aliceDevice.fingerprint,
      body: { email: bob.email, password: bob.password } });
    assert.equal(loginAttempt.status, 401);
    const audits = await auditRows(ctx.tenantId, 'auth.secure_access_denied');
    assert.ok(audits.some(({ detail }) => detail.code === 'certificate_principal_mismatch' && detail.method === 'password'), JSON.stringify(audits));
    const ok = await expectCall(200, '/auth/login', { method: 'POST', ip: OUTSIDE_IP, fp: aliceDevice.fingerprint,
      body: { email: alice.email, password: alice.password } });
    assert.ok(ok.accessToken);
  });

  it('XS1-07 the fingerprint header is believed only from a trusted proxy peer', async () => {
    await spawned();
    const ctx = await secureTenant();
    const user = await member(ctx);
    const device = makeDevice(caA1);
    await register(ctx, user.userId, device);
    await enable(ctx);
    // Trusted peer (loopback on the shared API): the injected header admits.
    await expectCall(200, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: device.fingerprint });
    // Untrusted peer (loopback is not in TRUSTED_PROXY_IPS of the spawned
    // instance): the very same header is ignored -> no certificate -> 403.
    const forged = await expectCall(403, '/auth/profile', { base: SPAWN, token: user.token, ip: OUTSIDE_IP, fp: device.fingerprint });
    assert.equal(forged.code, 'secure_access_denied');
    // Nor can that peer spoof a trusted IP through X-Forwarded-For.
    await expectCall(403, '/auth/profile', { base: SPAWN, token: user.token, ip: TRUSTED_IP, fp: device.fingerprint });
    // Malformed or repeated headers from the trusted peer never match.
    await expectCall(403, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: device.fingerprint.slice(2) });
    await expectCall(403, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: `${device.fingerprint}, ${device.fingerprint}` });
    // Upper-case hex is the same fingerprint.
    await expectCall(200, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: device.fingerprint.toUpperCase() });
  });

  it('XS1-08 the no-certificate sentinel (SHA-256 of empty input) is "no certificate" and never looked up', async () => {
    const ctx = await secureTenant();
    const user = await member(ctx);
    const row = await register(ctx, user.userId, makeDevice(caA1));
    // Arrange a (bogus) certificate row whose fingerprint IS the sentinel.
    const bogusId = randomUUID();
    await adminQuery(`INSERT INTO user_device_certificates (tenant_id, id, user_id, anchor_id, device_label, certificate_pem, serial_number,
        fingerprint_sha256, subject, not_before, not_after, issued_at, expires_at, created_by)
      SELECT tenant_id, $3, user_id, anchor_id, 'sentinel', certificate_pem, '1', $4, subject, not_before, not_after, issued_at, expires_at, created_by
      FROM user_device_certificates WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, row.id, bogusId, NO_CERT]);
    await enable(ctx);
    const denied = await expectCall(403, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: NO_CERT });
    assert.equal(denied.code, 'secure_access_denied');
    await expectCall(403, `/auth/saml/${ctx.tenantId}/login`, { ip: OUTSIDE_IP, fp: NO_CERT });
    const [bogus] = await adminQuery('SELECT last_used_at FROM user_device_certificates WHERE tenant_id = $1 AND id = $2', [ctx.tenantId, bogusId]);
    assert.equal(bogus.last_used_at, null, 'the sentinel must never match a certificate record');
    // From a trusted IP the sentinel is just "no certificate" and passes the IP branch.
    await expectCall(200, '/auth/profile', { token: user.token, ip: TRUSTED_IP, fp: NO_CERT });
  });

  it('XS1-09 trusted IP passes without a certificate; outside without IP or certificate is 403 on human paths', async () => {
    const ctx = await secureTenant();
    const user = await member(ctx);
    const app = await createApp(ctx.token);
    await enable(ctx, { cidrs: [TRUSTED_CIDR, '2001:db8:99::/48'] });
    await expectCall(200, '/auth/profile', { token: user.token, ip: '10.99.250.1' });
    await expectCall(200, '/auth/profile', { token: user.token, ip: '2001:db8:99::7' });
    // Human path classes (docs/secure-access.md): session browser API,
    // admin UI API, OAuth authorize, SAML login / ACS, password login.
    for (const [path, options] of [
      ['/auth/profile', { token: user.token }],
      [`/apps/${app.id}/records`, { token: ctx.token }],
      ['/tenant/secure-access', { token: ctx.token }],
      ['/oauth/authorize?client_id=x', { token: user.token }],
      [`/auth/saml/${ctx.tenantId}/login`, {}],
      [`/auth/saml/${ctx.tenantId}/acs`, { method: 'POST', body: { SAMLResponse: 'x', RelayState: 'y' } }],
    ]) {
      const denied = await call(path, { ...options, ip: OUTSIDE_IP });
      assert.equal(denied.status, 403, `${path}: ${JSON.stringify(denied.body)}`);
      assert.equal(denied.body.code, 'secure_access_denied', path);
      const admitted = await call(path, { ...options, ip: TRUSTED_IP });
      assert.notEqual(admitted.status, 403, `${path} from a trusted IP: ${JSON.stringify(admitted.body)}`);
    }
    // Password login outside the gate: indistinguishable 401, audited.
    const refused = await call('/auth/login', { method: 'POST', ip: OUTSIDE_IP, body: { email: user.email, password: user.password } });
    assert.equal(refused.status, 401);
    const audits = await auditRows(ctx.tenantId, 'auth.secure_access_denied');
    assert.ok(audits.some(({ detail }) => detail.reason === 'no_certificate' && detail.ip === OUTSIDE_IP));
    await expectCall(200, '/auth/login', { method: 'POST', ip: TRUSTED_IP, body: { email: user.email, password: user.password } });
    // Mode off: no gate at all.
    const view = await expectCall(200, '/tenant/secure-access', { token: ctx.token, ip: TRUSTED_IP });
    await expectCall(200, '/tenant/secure-access', { method: 'PUT', token: ctx.token, ip: TRUSTED_IP,
      body: { mode: 'off', trustedCidrs: [], maxCertificatesPerUser: 5, expectedVersion: view.version } });
    await expectCall(200, '/auth/profile', { token: user.token, ip: OUTSIDE_IP });
  });

  it('XS1-10 machine paths (API token, OAuth token exchange, inbound system webhook) are not behind the certificate gate', async () => {
    const ctx = await secureTenant();
    const app = await createApp(ctx.token);
    await expectCall(201, `/apps/${app.id}/records`, { method: 'POST', token: ctx.token, body: { data: {} } });
    const issued = await expectCall(201, `/apps/${app.id}/tokens`, { method: 'POST', token: ctx.token,
      body: { label: 'integration', actions: ['view'] } });
    await enable(ctx);
    // Same path, classified by authentication type: session -> 403, token -> 200.
    await expectCall(403, `/apps/${app.id}/records`, { token: ctx.token, ip: OUTSIDE_IP });
    const viaToken = await expectCall(200, `/apps/${app.id}/records`, { token: issued.token, ip: OUTSIDE_IP });
    assert.equal(viaToken.items.length, 1);
    // OAuth token endpoint: refused on its own grounds, never by the gate.
    const exchange = await call('/oauth/token', { method: 'POST', ip: OUTSIDE_IP,
      body: { grant_type: 'authorization_code', code: 'nope', redirect_uri: 'https://client.example.test/cb', code_verifier: 'v'.repeat(43), client_id: 'none' } });
    assert.notEqual(exchange.status, 403, JSON.stringify(exchange.body));
    assert.notEqual(exchange.body?.code, 'secure_access_denied');
    // Inbound machine-to-machine POST (system notification delivery, shared secret).
    const delivered = await call('/notifications/system/deliver', { method: 'POST', ip: OUTSIDE_IP,
      headers: { 'x-suzubase-system-secret': process.env.SUZUBASE_SYSTEM_NOTIFICATION_SECRET },
      body: { tenantId: ctx.tenantId, sourceEventId: randomUUID(), dedupKey: `xs1-${randomUUID()}`, eventType: 'BACKUP_FAILED',
        occurredAt: new Date().toISOString(), targetRole: 'TENANT_ADMIN', payload: { operation: 'create', status: 'failed' } } });
    assert.equal(delivered.status, 201, JSON.stringify(delivered.body));
  });

  it('XS1-11 browser sessions are refused on the machine ingress hostname; tokens are not', async () => {
    await spawned();
    const ctx = await secureTenant();
    const app = await createApp(ctx.token);
    const issued = await expectCall(201, `/apps/${app.id}/tokens`, { method: 'POST', token: ctx.token,
      body: { label: 'integration', actions: ['view'] } });
    // Tenant gate is OFF: the refusal is the hostname rule itself.
    await expectCall(200, '/auth/profile', { base: SPAWN, token: ctx.token, host: 'app.sb2a.test' });
    for (const host of [MACHINE_HOST, 'MACHINE.sb2a.test:443', 'machine-alt.sb2a.test']) {
      const refused = await expectCall(403, '/auth/profile', { base: SPAWN, token: ctx.token, host });
      assert.equal(refused.code, 'session_not_allowed_on_machine_host', host);
    }
    // No session can be obtained there either (before any credential check).
    const loginThere = await expectCall(403, '/auth/login', { base: SPAWN, host: MACHINE_HOST, method: 'POST',
      body: { email: ctx.admin.email, password: ctx.admin.password } });
    assert.equal(loginThere.code, 'session_not_allowed_on_machine_host');
    await expectCall(403, `/auth/saml/${ctx.tenantId}/login`, { base: SPAWN, host: MACHINE_HOST });
    // The API token works on the machine host.
    await expectCall(200, `/apps/${app.id}/records`, { base: SPAWN, token: issued.token, host: MACHINE_HOST });
  });

  it('XS1-12 validation errors fail closed', async () => {
    const ctx = await secureTenant();
    const user = await member(ctx);
    const device = makeDevice(caA1);
    await register(ctx, user.userId, device);
    await enable(ctx);
    await expectCall(200, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: device.fingerprint });
    // Unknown certificate (no record): refused.
    await expectCall(403, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: makeDevice(caA1).fingerprint });
    // Database failure inside the certificate check: refused, never admitted.
    await adminQuery('REVOKE SELECT ON user_device_certificates FROM suzubase_runtime');
    try {
      const denied = await expectCall(403, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: device.fingerprint });
      assert.equal(denied.code, 'secure_access_denied');
      await expectCall(403, `/auth/saml/${ctx.tenantId}/login`, { ip: OUTSIDE_IP, fp: device.fingerprint });
    } finally {
      await adminQuery('GRANT SELECT ON user_device_certificates TO suzubase_runtime');
    }
    await expectCall(200, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: device.fingerprint });
  });

  it('XS1-13 last use is recorded on success and throttled', async () => {
    const ctx = await secureTenant();
    const user = await member(ctx);
    const device = makeDevice(caA1);
    const row = await register(ctx, user.userId, device);
    await enable(ctx);
    const lastUsed = async () => (await adminQuery('SELECT last_used_at FROM user_device_certificates WHERE tenant_id = $1 AND id = $2',
      [ctx.tenantId, row.id]))[0].last_used_at;
    assert.equal(await lastUsed(), null);
    // Admission through the trusted IP branch does not touch the certificate.
    await expectCall(200, '/auth/profile', { token: user.token, ip: TRUSTED_IP, fp: device.fingerprint });
    assert.equal(await lastUsed(), null);
    await expectCall(200, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: device.fingerprint });
    const first = await lastUsed();
    assert.ok(first);
    await expectCall(200, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: device.fingerprint });
    assert.equal((await lastUsed()).getTime(), first.getTime(), 'second use inside the throttle window must not write');
    await adminQuery("UPDATE user_device_certificates SET last_used_at = now() - interval '10 minutes' WHERE tenant_id = $1 AND id = $2", [ctx.tenantId, row.id]);
    const stale = await lastUsed();
    await expectCall(200, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: device.fingerprint });
    assert.ok((await lastUsed()).getTime() > stale.getTime());
    const listed = await expectCall(200, `/tenant/secure-access/certificates?userId=${user.userId}`, { token: ctx.token, ip: TRUSTED_IP });
    assert.ok(listed.certificates[0].lastUsedAt);
  });

  it('XS1-14 dual trust anchors run in parallel; anchor revocation cuts its certificates; lockout guard', async () => {
    const ctx = await secureTenant({ anchors: [() => caA1, () => caA2] });
    const third = await call('/tenant/secure-access/anchors', { method: 'POST', token: ctx.token, body: { label: 'third', certificatePem: caA3.pem } });
    assert.equal(third.status, 409);
    assert.equal(third.body.code, 'anchor_limit');
    const user = await member(ctx);
    const onA1 = makeDevice(caA1);
    const onA2 = makeDevice(caA2);
    await register(ctx, user.userId, onA1);
    await register(ctx, user.userId, onA2);
    // Lockout guard: a policy that would not admit the saving request is refused.
    const view = await expectCall(200, '/tenant/secure-access', { token: ctx.token, ip: OUTSIDE_IP });
    const lockout = await call('/tenant/secure-access', { method: 'PUT', token: ctx.token, ip: OUTSIDE_IP, body: {
      mode: 'ip_or_certificate', trustedCidrs: [TRUSTED_CIDR], maxCertificatesPerUser: 5, expectedVersion: view.version } });
    assert.equal(lockout.status, 409);
    assert.equal(lockout.body.code, 'secure_access_lockout');
    const saved = await enable(ctx);
    assert.equal(saved.mode, 'ip_or_certificate');
    assert.deepEqual(saved.trustedCidrs, [TRUSTED_CIDR]);
    assert.equal(saved.fingerprintHeader, HEADER);
    await expectCall(200, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: onA1.fingerprint });
    await expectCall(200, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: onA2.fingerprint });
    const a1 = saved.anchors.find((anchor) => anchor.label === 'caA1');
    const afterRevoke = await expectCall(200, `/tenant/secure-access/anchors/${a1.id}/revoke`, { method: 'POST', token: ctx.token, ip: TRUSTED_IP });
    assert.equal(afterRevoke.anchors.find((anchor) => anchor.id === a1.id).status, 'revoked');
    await expectCall(403, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: onA1.fingerprint });
    await expectCall(200, '/auth/profile', { token: user.token, ip: OUTSIDE_IP, fp: onA2.fingerprint });
    const listed = await expectCall(200, '/tenant/secure-access/certificates', { token: ctx.token, ip: TRUSTED_IP });
    assert.deepEqual(listed.certificates.map((row) => row.status).sort(), ['active', 'anchor_inactive']);
    // With A1 revoked a new anchor fits again; certificates on A1 cannot be registered any more.
    await expectCall(201, '/tenant/secure-access/anchors', { method: 'POST', token: ctx.token, ip: TRUSTED_IP, body: { label: 'caA3', certificatePem: caA3.pem } });
    const onRevoked = await call('/tenant/secure-access/certificates', { method: 'POST', token: ctx.token, ip: TRUSTED_IP,
      body: { userId: user.userId, deviceLabel: 'late', certificatePem: makeDevice(caA1).pem } });
    assert.equal(onRevoked.status, 400);
    const anchorsAudit = await auditRows(ctx.tenantId, 'tenant.secure_access.anchor_registered');
    assert.equal(anchorsAudit.length, 3);
    assert.equal((await auditRows(ctx.tenantId, 'tenant.secure_access.anchor_revoked')).length, 1);
    // The platform holds no private key: no stored PEM carries key material.
    const keys = await adminQuery(`SELECT count(*)::int AS n FROM (
      SELECT certificate_pem FROM tenant_client_ca_anchors WHERE tenant_id = $1
      UNION ALL SELECT certificate_pem FROM user_device_certificates WHERE tenant_id = $1) pems
      WHERE certificate_pem LIKE '%PRIVATE KEY%'`, [ctx.tenantId]);
    assert.equal(keys[0].n, 0);
  });
});
