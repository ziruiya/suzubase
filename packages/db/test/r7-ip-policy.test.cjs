const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { mkdtempSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { Client } = require('pg');
const { test } = require('node:test');
const { createApp, expectRequest, login, provision, request } = require('./support.cjs');

// R7 security sub-gate A (T4 IP restriction), frozen spec
// suzubase-sga-spec-final-freeze-20261201.
//
// Note on the forwarded-header case: in this test environment the API is
// reached over loopback, and loopback is a TRUSTED proxy peer by default,
// so at the API level a spoofed X-Forwarded-For from the test client is
// indistinguishable from a real proxy's header. The "untrusted peer
// ignores forwarded headers" property is therefore proven at the unit
// layer (clientIp with an untrusted peer, test SG-A-U2 below), and the
// API-level IPv6 cases use the trusted-peer path exactly as production
// does behind the Cloudflare Tunnel / reverse proxy.

const ipPolicy = require('../../../apps/api/dist/ip-policy.js');
const { clientIp } = require('../../../apps/api/dist/client-ip.js');

const SYSTEM_ID = '00000000-0000-0000-0000-0000000000a1';

async function withSql(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

// Direct policy write (admin connection), bypassing the management API's
// lockout guard so a test can put a tenant into a locked-out state.
async function setPolicyDb(tenantId, { enabled, version, rules }) {
  await withSql(async (db) => {
    await db.query(
      `INSERT INTO tenant_ip_policies (tenant_id, enabled, version) VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id) DO UPDATE SET enabled = EXCLUDED.enabled, version = EXCLUDED.version`,
      [tenantId, enabled, version]);
    await db.query('DELETE FROM tenant_ip_rules WHERE tenant_id = $1', [tenantId]);
    for (const cidr of rules) {
      await db.query('INSERT INTO tenant_ip_rules (tenant_id, cidr) VALUES ($1, $2)', [tenantId, cidr]);
    }
  });
}

test('SG-A-U1 IP literal / CIDR pure functions (unit table)', () => {
  const { parseIpLiteral, normalizeCidr, cidrContains, rulesDigest } = ipPolicy;
  // IPv4 + mapped IPv6 stripping.
  assert.equal(parseIpLiteral('203.0.113.7').normalized, '203.0.113.7');
  assert.equal(parseIpLiteral('::ffff:203.0.113.7').normalized, '203.0.113.7');
  assert.equal(parseIpLiteral('::ffff:cb00:7107').normalized, '203.0.113.7');
  // Compressed IPv6 equivalence.
  assert.equal(parseIpLiteral('2001:0db8:0000:0000:0000:0000:0000:0001').normalized, '2001:db8::1');
  assert.equal(parseIpLiteral('2001:db8::1').normalized, '2001:db8::1');
  // Strict rejects: ports, lists, DNS, malformed.
  for (const bad of ['203.0.113.7:8080', '203.0.113.7, 10.0.0.1', 'example.com', '203.0.113.999',
    '', 'unknown', '1.2.3', '[::1]', '::ffff:999.1.1.1', ' 203.0.113.7', '203.0.113.07']) {
    assert.equal(parseIpLiteral(bad), null, `reject ${JSON.stringify(bad)}`);
  }
  // CIDR normalization: host bits zeroed, bare IP -> /32 or /128.
  assert.equal(normalizeCidr('203.0.113.7').cidr, '203.0.113.7/32');
  assert.equal(normalizeCidr('203.0.113.77/24').cidr, '203.0.113.0/24');
  assert.equal(normalizeCidr('2001:db8::dead:beef').cidr, '2001:db8::dead:beef/128');
  assert.equal(normalizeCidr('2001:db8::dead:beef/32').cidr, '2001:db8::/32');
  assert.equal(normalizeCidr('0.0.0.0/0').cidr, '0.0.0.0/0');
  // Illegal prefixes rejected.
  for (const bad of ['203.0.113.0/33', '2001:db8::/129', '203.0.113.0/-1', '203.0.113.0/abc', '203.0.113.0/24/1']) {
    assert.equal(normalizeCidr(bad), null, `reject ${bad}`);
  }
  // Normalization is idempotent.
  for (const raw of ['203.0.113.77/24', '2001:db8::dead:beef/32', '10.20.30.40']) {
    const once = normalizeCidr(raw);
    assert.deepEqual(normalizeCidr(once.cidr), once, `idempotent ${raw}`);
  }
  // Boundary hits.
  const v4 = normalizeCidr('203.0.113.0/24');
  assert.equal(cidrContains(v4.cidr, parseIpLiteral('203.0.113.0')), true);
  assert.equal(cidrContains(v4.cidr, parseIpLiteral('203.0.113.255')), true);
  assert.equal(cidrContains(v4.cidr, parseIpLiteral('203.0.114.0')), false);
  assert.equal(cidrContains('2001:db8::/32', parseIpLiteral('2001:db8:ffff::1')), true);
  assert.equal(cidrContains('2001:db8::/32', parseIpLiteral('2001:db9::1')), false);
  // Cross-version never matches; a mapped peer matches the IPv4 rule.
  assert.equal(cidrContains('203.0.113.0/24', parseIpLiteral('2001:db8::1')), false);
  assert.equal(cidrContains('203.0.113.0/24', parseIpLiteral('::ffff:203.0.113.9')), true);
  // Digest: order- and form-independent.
  assert.equal(
    rulesDigest(['203.0.113.77/24', '10.0.0.0/8']),
    rulesDigest(['10.0.0.0/8', '203.0.113.0/24']));
});

test('SG-A-U2 clientIp: untrusted peer cannot spoof forwarded headers (unit layer)', () => {
  // See the header note: the API-level peer in tests is trusted loopback,
  // so the untrusted-peer branch is proven here against the exact function
  // every enforcement point uses.
  delete process.env.TRUSTED_PROXY_IPS;
  assert.equal(clientIp({
    ip: '203.0.113.9',
    headers: { 'x-forwarded-for': '127.0.0.1', 'cf-connecting-ip': '127.0.0.1' },
  }), '203.0.113.9');
  assert.equal(clientIp({
    ip: '127.0.0.1',
    headers: { 'x-forwarded-for': '198.51.100.4, 10.0.0.1' },
  }), '198.51.100.4');
  assert.equal(clientIp({ ip: '::ffff:127.0.0.1', headers: { 'cf-connecting-ip': '2001:db8::5' } }), '2001:db8::5');
});

test('SG-A-01 policy off by default: zero regression + GET shape', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const policy = await expectRequest(200, '/tenant/ip-policy', { token });
  assert.equal(policy.enabled, false);
  assert.equal(policy.version, 0);
  assert.deepEqual(policy.rules, []);
  assert.equal(policy.currentIp, '127.0.0.1');
  await expectRequest(200, '/tenant/directory', { token });
});

test('SG-A-02 enabling with zero rules is a 400', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const result = await request('/tenant/ip-policy', {
    method: 'PUT', token, body: { enabled: true, rules: [], expectedVersion: 0 },
  });
  assert.equal(result.status, 400, JSON.stringify(result.body));
});

test('SG-A-03 expectedVersion race is a 409; rule cap 200 is a 400', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const saved = await expectRequest(200, '/tenant/ip-policy', {
    method: 'PUT', token,
    body: { enabled: true, rules: [{ cidr: '127.0.0.1', note: 'loopback' }], expectedVersion: 0 },
  });
  assert.equal(saved.version, 1);
  assert.deepEqual(saved.rules, [{ cidr: '127.0.0.1/32', note: 'loopback' }]);
  const stale = await request('/tenant/ip-policy', {
    method: 'PUT', token,
    body: { enabled: true, rules: [{ cidr: '127.0.0.1' }], expectedVersion: 0 },
  });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  const tooMany = await request('/tenant/ip-policy', {
    method: 'PUT', token,
    body: {
      enabled: false, expectedVersion: 1,
      rules: Array.from({ length: 201 }, (_, i) => ({ cidr: `10.0.${Math.floor(i / 256)}.${i % 256}/32` })),
    },
  });
  assert.equal(tooMany.status, 400, JSON.stringify(tooMany.body));
  // Invalid CIDR is a 400 too.
  const badCidr = await request('/tenant/ip-policy', {
    method: 'PUT', token,
    body: { enabled: false, expectedVersion: 1, rules: [{ cidr: 'not-a-cidr' }] },
  });
  assert.equal(badCidr.status, 400, JSON.stringify(badCidr.body));
});

test('SG-A-04 lockout: 409 without acknowledgement, success with it, then 403', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const refused = await request('/tenant/ip-policy', {
    method: 'PUT', token,
    body: { enabled: true, rules: [{ cidr: '203.0.113.0/24' }], expectedVersion: 0 },
  });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'ip_policy_lockout_risk');
  const saved = await expectRequest(200, '/tenant/ip-policy', {
    method: 'PUT', token,
    body: {
      enabled: true, rules: [{ cidr: '203.0.113.0/24' }], expectedVersion: 0,
      acknowledgeLockoutRisk: true,
    },
  });
  assert.equal(saved.version, 1);
  // The very next request from the now-uncovered IP is denied.
  const denied = await request('/tenant/directory', { token });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
});

test('SG-A-05 session entry: v4 hit allows, miss denies, change applies to the next request', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setPolicyDb(admin.tenantId, { enabled: true, version: 1, rules: ['127.0.0.0/8'] });
  await expectRequest(200, '/tenant/directory', { token });
  // Bump the version + replace the rules: the next request must see it
  // (version probe), with no restart and no cache expiry wait.
  await setPolicyDb(admin.tenantId, { enabled: true, version: 2, rules: ['203.0.113.0/24'] });
  const denied = await request('/tenant/directory', { token });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  // CIDR boundary: 127.255.255.255 is inside 127.0.0.0/8 via trusted XFF.
  await setPolicyDb(admin.tenantId, { enabled: true, version: 3, rules: ['127.0.0.0/8'] });
  const boundary = await request('/tenant/directory', {
    token, headers: { 'x-forwarded-for': '127.255.255.255' },
  });
  assert.equal(boundary.status, 200, JSON.stringify(boundary.body));
  const outside = await request('/tenant/directory', {
    token, headers: { 'x-forwarded-for': '128.0.0.1' },
  });
  assert.equal(outside.status, 403, JSON.stringify(outside.body));
});

test('SG-A-06 session entry: IPv6 hit allows, miss denies (trusted proxy path)', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setPolicyDb(admin.tenantId, { enabled: true, version: 1, rules: ['2001:db8::/32'] });
  const hit = await request('/tenant/directory', {
    token, headers: { 'x-forwarded-for': '2001:db8:cafe::5' },
  });
  assert.equal(hit.status, 200, JSON.stringify(hit.body));
  const miss = await request('/tenant/directory', {
    token, headers: { 'x-forwarded-for': '2001:db9::5' },
  });
  assert.equal(miss.status, 403, JSON.stringify(miss.body));
});

test('SG-A-07 sb1_ API token entry is denied the same way', async () => {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token, 'sga-token');
  const issued = await expectRequest(201, `/apps/${app.id}/tokens`, {
    method: 'POST', token, body: { label: 'sga', actions: ['view'] },
  });
  await expectRequest(200, `/apps/${app.id}/records`, { token: issued.token });
  await setPolicyDb(owner.tenantId, { enabled: true, version: 1, rules: ['203.0.113.0/24'] });
  const denied = await request(`/apps/${app.id}/records`, { token: issued.token });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
});

test('SG-A-08 sbm1_ migration token entry is denied the same way', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const jobId = randomUUID();
  const migToken = 'sbm1_' + randomBytes(32).toString('base64url');
  await withSql(async (db) => {
    await db.query(
      `INSERT INTO import_jobs (tenant_id, id, created_by, package_sha256, package_bytes, status)
       VALUES ($1, $2, $3, 'sga', 1, 'uploaded')`,
      [admin.tenantId, jobId, admin.userId]);
    await db.query(
      `INSERT INTO authentication.migration_tokens (tenant_id, import_job_id, issued_by, secret_hash, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '1 hour')`,
      [admin.tenantId, jobId, admin.userId, createHash('sha256').update(migToken, 'ascii').digest('hex')]);
  });
  // Policy off: the guard passes (the run itself then fails on the
  // unvalidated job, which is a business error, not a guard denial).
  const allowed = await request(`/imports/${jobId}/run`, { method: 'POST', token: migToken });
  assert.notEqual(allowed.status, 403, JSON.stringify(allowed.body));
  assert.notEqual(allowed.status, 401, JSON.stringify(allowed.body));
  await setPolicyDb(admin.tenantId, { enabled: true, version: 1, rules: ['203.0.113.0/24'] });
  const denied = await request(`/imports/${jobId}/run`, { method: 'POST', token: migToken });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
});

test('SG-A-09 login from a restricted IP: generic 401 + login_events + audit', async () => {
  const user = await provision();
  await setPolicyDb(user.tenantId, { enabled: true, version: 1, rules: ['203.0.113.0/24'] });
  const result = await request('/auth/login', {
    method: 'POST', body: { email: user.email, password: user.password },
  });
  assert.equal(result.status, 401, JSON.stringify(result.body));
  // Indistinguishable from a credential failure.
  assert.equal(result.body.message, 'Invalid credentials');
  await withSql(async (db) => {
    const events = (await db.query(
      'SELECT success, ip FROM login_events WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 1',
      [user.tenantId])).rows;
    assert.equal(events.length, 1);
    assert.equal(events[0].success, false);
    assert.equal(events[0].ip, '127.0.0.1');
    const audit = (await db.query(
      "SELECT actor_id, detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'auth.ip_restricted'",
      [user.tenantId])).rows;
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actor_id, user.userId);
    assert.equal(audit[0].detail.ip, '127.0.0.1');
    assert.equal(audit[0].detail.reason, 'ip_restricted');
  });
});

test('SG-A-10 system principal exists per tenant and can never authenticate', async () => {
  const user = await provision();
  await withSql(async (db) => {
    const rows = (await db.query(
      'SELECT principal_type, email FROM users WHERE tenant_id = $1 AND id = $2',
      [user.tenantId, SYSTEM_ID])).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].principal_type, 'system');
    const members = (await db.query(
      'SELECT 1 FROM tenant_members WHERE tenant_id = $1 AND user_id = $2',
      [user.tenantId, SYSTEM_ID])).rows;
    assert.equal(members.length, 0);
    const credentials = (await db.query(
      'SELECT 1 FROM authentication.login_credentials WHERE tenant_id = $1 AND user_id = $2',
      [user.tenantId, SYSTEM_ID])).rows;
    assert.equal(credentials.length, 0);
  });
  // No credentials exist, so verify_login can never return the principal;
  // and with no membership row SessionGuard would reject any token for it.
  // (The login API additionally rejects 'system@invalid' at input
  // validation, so the credential path is proven at the function layer.)
  await withSql(async (db) => {
    const verified = (await db.query(
      'SELECT 1 FROM authentication.verify_login($1, $2)', ['system@invalid', 'anything-at-all'])).rows;
    assert.equal(verified.length, 0);
    const byName = (await db.query(
      'SELECT 1 FROM authentication.find_login_account($1)', ['system@invalid'])).rows;
    assert.equal(byName.length, 0);
  });
});

test('SG-A-11 CLI recovery: locked out -> CLI disable -> access restored, three records align', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setPolicyDb(admin.tenantId, { enabled: true, version: 5, rules: ['203.0.113.0/24'] });
  const denied = await request('/tenant/directory', { token });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  const dir = mkdtempSync(join(tmpdir(), 'sga-ops-'));
  const opsLog = join(dir, 'ops.log');
  const output = await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath,
      ['tools/ops/disable-ip-policy.mjs', '--tenant', admin.tenantId, '--reason', 'SG-A test lockout recovery'],
      {
        cwd: resolve(__dirname, '../../..'),
        env: { ...process.env, SUZUBASE_OPS_LOG: opsLog },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
  assert.equal(output.code, 0, output.stderr);
  const report = JSON.parse(output.stdout.trim());
  assert.equal(report.enabled, false);
  assert.equal(report.versionBefore, 5);
  assert.equal(report.versionAfter, 6);
  // Access is restored on the next request.
  await expectRequest(200, '/tenant/directory', { token });
  // Three-way alignment: ops intent line, ops result line, tenant audit.
  const lines = readFileSync(opsLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].phase, 'intent');
  assert.equal(lines[1].phase, 'result');
  assert.equal(lines[0].operationId, report.operationId);
  assert.equal(lines[1].operationId, report.operationId);
  await withSql(async (db) => {
    const policy = (await db.query(
      'SELECT enabled, version FROM tenant_ip_policies WHERE tenant_id = $1', [admin.tenantId])).rows[0];
    assert.equal(policy.enabled, false);
    assert.equal(policy.version, 6);
    const audit = (await db.query(
      "SELECT actor_id, detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'ip_policy.recovery_disable'",
      [admin.tenantId])).rows;
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actor_id, SYSTEM_ID);
    assert.equal(audit[0].detail.operationId, report.operationId);
    assert.equal(audit[0].detail.reason, 'SG-A test lockout recovery');
    assert.equal(audit[0].detail.versionBefore, 5);
    assert.equal(audit[0].detail.versionAfter, 6);
  });
});

test('SG-A-12 non-admin members cannot read or write the policy', async () => {
  const admin = await provision({ isAdmin: true });
  const member = await provision({ tenantId: admin.tenantId });
  const memberToken = await login(member);
  const read = await request('/tenant/ip-policy', { token: memberToken });
  assert.equal(read.status, 403, JSON.stringify(read.body));
  const write = await request('/tenant/ip-policy', {
    method: 'PUT', token: memberToken,
    body: { enabled: false, rules: [], expectedVersion: 0 },
  });
  assert.equal(write.status, 403, JSON.stringify(write.body));
});
