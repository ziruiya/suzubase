const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { existsSync, mkdtempSync, readFileSync, writeFileSync } = require('node:fs');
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

function rootOnlySpawn(args, options) {
  if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
    return spawn(process.execPath, args, options);
  }
  try {
    require('node:child_process').execFileSync('sudo', ['-n', 'true'], { stdio: 'ignore' });
    // sudo resets the environment (env_reset), discarding the env handed to
    // spawn, so the intended child environment (options.env) is re-applied
    // explicitly via env(1) on the far side of sudo. Without this the CLI
    // child never sees ADMIN_DATABASE_URL / SUZUBASE_OPS_LOG and exits 2
    // with "ADMIN_DATABASE_URL is not set" (the GitHub-hosted CI failure).
    const childEnv = options?.env ?? process.env;
    const assignments = Object.entries(childEnv)
      .filter(([, value]) => typeof value === 'string')
      .map(([key, value]) => `${key}=${value}`);
    const { env: _childEnv, ...spawnOptions } = options ?? {};
    // The CLI creates its ops log with mode 0600; created by root (via
    // sudo) the non-root test process cannot read it back afterwards.
    // Pre-create it test-owned so the CLI appends to the existing file
    // (the file lives inside a 0700 mkdtemp dir, so this exposes nothing).
    const opsLog = childEnv.SUZUBASE_OPS_LOG;
    if (typeof opsLog === 'string' && opsLog && !existsSync(opsLog)) {
      writeFileSync(opsLog, '', { mode: 0o644 });
    }
    return spawn('sudo', ['-n', 'env', ...assignments, process.execPath, ...args], spawnOptions);
  } catch {
    const error = new Error('root-only test cannot be elevated');
    error.code = 'ROOT_REQUIRED';
    throw error;
  }
}

const SYSTEM_ID = '00000000-0000-0000-0000-0000000000a1';
// SGA-CODE-02: PUT bodies must carry the rulesDigest of the normalized
// rule set being saved (same helper the server uses, from the built API).
const digestFor = (cidrs) => ipPolicy.rulesDigest(cidrs);
const EMPTY_DIGEST = digestFor([]);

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
    method: 'PUT', token, body: { enabled: true, rules: [], expectedVersion: 0, rulesDigest: EMPTY_DIGEST },
  });
  assert.equal(result.status, 400, JSON.stringify(result.body));
});

test('SG-A-03 expectedVersion race is a 409; rule cap 200 is a 400', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const saved = await expectRequest(200, '/tenant/ip-policy', {
    method: 'PUT', token,
    body: {
      enabled: true, rules: [{ cidr: '127.0.0.1', note: 'loopback' }], expectedVersion: 0,
      rulesDigest: digestFor(['127.0.0.1']),
    },
  });
  assert.equal(saved.version, 1);
  assert.deepEqual(saved.rules, [{ cidr: '127.0.0.1/32', note: 'loopback' }]);
  const stale = await request('/tenant/ip-policy', {
    method: 'PUT', token,
    body: {
      enabled: true, rules: [{ cidr: '127.0.0.1' }], expectedVersion: 0,
      rulesDigest: digestFor(['127.0.0.1']),
    },
  });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  const tooMany = await request('/tenant/ip-policy', {
    method: 'PUT', token,
    body: {
      enabled: false, expectedVersion: 1,
      rulesDigest: digestFor(Array.from({ length: 201 }, (_, i) => `10.0.${Math.floor(i / 256)}.${i % 256}/32`)),
      rules: Array.from({ length: 201 }, (_, i) => ({ cidr: `10.0.${Math.floor(i / 256)}.${i % 256}/32` })),
    },
  });
  assert.equal(tooMany.status, 400, JSON.stringify(tooMany.body));
  // Invalid CIDR is a 400 too.
  const badCidr = await request('/tenant/ip-policy', {
    method: 'PUT', token,
    body: { enabled: false, expectedVersion: 1, rules: [{ cidr: 'not-a-cidr' }], rulesDigest: EMPTY_DIGEST },
  });
  assert.equal(badCidr.status, 400, JSON.stringify(badCidr.body));
});

test('SG-A-04 lockout: 409 without acknowledgement, success with it, then 403', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const refused = await request('/tenant/ip-policy', {
    method: 'PUT', token,
    body: {
      enabled: true, rules: [{ cidr: '203.0.113.0/24' }], expectedVersion: 0,
      rulesDigest: digestFor(['203.0.113.0/24']),
    },
  });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'ip_policy_lockout_risk');
  const saved = await expectRequest(200, '/tenant/ip-policy', {
    method: 'PUT', token,
    body: {
      enabled: true, rules: [{ cidr: '203.0.113.0/24' }], expectedVersion: 0,
      rulesDigest: digestFor(['203.0.113.0/24']),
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
    const child = rootOnlySpawn(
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
    body: { enabled: false, rules: [], expectedVersion: 0, rulesDigest: EMPTY_DIGEST },
  });
  assert.equal(write.status, 403, JSON.stringify(write.body));
});

// ---------------------------------------------------------------------------
// SGA rework (GPT first review REJECT, SGA-CODE-01..05) regression tests.
// ---------------------------------------------------------------------------

test('SG-A-13 (CODE-01) snapshot consistency: admin commit between policy read and rules read never yields a mixed snapshot', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setPolicyDb(admin.tenantId, { enabled: true, version: 3, rules: ['10.0.0.0/8'] });
  // Transaction-timing fixture at the exact isolation level the snapshot
  // loader now uses (REPEATABLE READ): the reader takes its snapshot with
  // the policy SELECT, the administrator then commits version 4 with a
  // different rule set, and the reader's rules SELECT must still observe
  // version 3's rules -- never v3 policy + v4 rules.
  await withSql(async (db) => {
    const reader = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
    await reader.connect();
    try {
      await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const policy = (await reader.query(
        'SELECT version, enabled FROM tenant_ip_policies WHERE tenant_id = $1', [admin.tenantId])).rows[0];
      assert.equal(policy.version, 3);
      // Administrator commits a new version between the two reads.
      await setPolicyDb(admin.tenantId, { enabled: true, version: 4, rules: ['203.0.113.0/24'] });
      const rules = (await reader.query(
        'SELECT cidr FROM tenant_ip_rules WHERE tenant_id = $1 ORDER BY cidr', [admin.tenantId])).rows.map((r) => r.cidr);
      assert.deepEqual(rules, ['10.0.0.0/8'], 'rules read must belong to the same version as the policy read');
      const again = (await reader.query(
        'SELECT version FROM tenant_ip_policies WHERE tenant_id = $1', [admin.tenantId])).rows[0];
      assert.equal(again.version, 3);
      await reader.query('COMMIT');
    } finally {
      await reader.end();
    }
  });
  // Service level: the next requests decide purely on version 4.
  const allowed = await request('/tenant/directory', {
    token, headers: { 'x-forwarded-for': '203.0.113.9' },
  });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  const denied = await request('/tenant/directory', {
    token, headers: { 'x-forwarded-for': '10.1.2.3' },
  });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
});

test('SG-A-14 (CODE-02) rulesDigest binding: mismatch is 409, post-confirmation edit is 409, correct digest saves', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  // Digest computed for a different rule set than the one submitted.
  const mismatch = await request('/tenant/ip-policy', {
    method: 'PUT', token,
    body: {
      enabled: true, rules: [{ cidr: '127.0.0.1' }], expectedVersion: 0,
      rulesDigest: digestFor(['203.0.113.0/24']),
    },
  });
  assert.equal(mismatch.status, 409, JSON.stringify(mismatch.body));
  assert.equal(mismatch.body.code, 'ip_policy_rules_digest_mismatch');
  // Confirmation-dialog scenario: the admin confirmed the lockout risk
  // for set A, then edited the rules to set B before submitting while
  // still carrying set A's digest -> 409, nothing is saved.
  const edited = await request('/tenant/ip-policy', {
    method: 'PUT', token,
    body: {
      enabled: true, rules: [{ cidr: '198.51.100.0/24' }], expectedVersion: 0,
      rulesDigest: digestFor(['203.0.113.0/24']), acknowledgeLockoutRisk: true,
    },
  });
  assert.equal(edited.status, 409, JSON.stringify(edited.body));
  assert.equal(edited.body.code, 'ip_policy_rules_digest_mismatch');
  const unchanged = await expectRequest(200, '/tenant/ip-policy', { token });
  assert.equal(unchanged.version, 0);
  // The correct digest for the submitted (normalized) set saves.
  const saved = await expectRequest(200, '/tenant/ip-policy', {
    method: 'PUT', token,
    body: {
      enabled: true, rules: [{ cidr: '127.0.0.1' }], expectedVersion: 0,
      rulesDigest: digestFor(['127.0.0.1/32']),
    },
  });
  assert.equal(saved.version, 1);
});

test('SG-A-15 (CODE-03) duplicate CIDR is a 400: raw duplicate and normalized duplicate', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const rawDup = await request('/tenant/ip-policy', {
    method: 'PUT', token,
    body: {
      enabled: false, expectedVersion: 0,
      rules: [{ cidr: '203.0.113.0/24' }, { cidr: '203.0.113.0/24' }],
      rulesDigest: digestFor(['203.0.113.0/24']),
    },
  });
  assert.equal(rawDup.status, 400, JSON.stringify(rawDup.body));
  const normalizedDup = await request('/tenant/ip-policy', {
    method: 'PUT', token,
    body: {
      enabled: false, expectedVersion: 0,
      rules: [{ cidr: '203.0.113.77/24' }, { cidr: '203.0.113.0/24' }],
      rulesDigest: digestFor(['203.0.113.0/24']),
    },
  });
  assert.equal(normalizedDup.status, 400, JSON.stringify(normalizedDup.body));
  const policy = await expectRequest(200, '/tenant/ip-policy', { token });
  assert.equal(policy.version, 0, 'rejected saves must not change the policy');
});

test('SG-A-16 (CODE-04) system principal with erroneous credential + membership is rejected on every path', async () => {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const systemPassword = 'SystemErr0neous!42';
  const app = await createApp(adminToken, 'sga-system');
  const jobId = randomUUID();
  const migToken = 'sbm1_' + randomBytes(32).toString('base64url');
  const apiToken = 'sb1_' + randomBytes(32).toString('base64url');
  await withSql(async (db) => {
    // The erroneous association the brief asks to survive: a real login
    // credential AND a membership row for the system principal.
    await db.query('INSERT INTO tenant_members (tenant_id, user_id, is_admin, can_create_apps) VALUES ($1, $2, true, true)',
      [admin.tenantId, SYSTEM_ID]);
    await db.query(`
      INSERT INTO authentication.login_credentials (tenant_id, user_id, email, password_hash)
      VALUES ($1, $2, 'system-erroneous@example.test', authentication.crypt(
        encode(authentication.digest($3::text, 'sha256'), 'hex'), authentication.gen_salt('bf', 12)))`,
      [admin.tenantId, SYSTEM_ID, systemPassword]);
    await db.query(
      'INSERT INTO authentication.api_tokens (tenant_id, app_id, issued_by, label, secret_hash, actions) VALUES ($1, $2, $3, $4, $5, $6::jsonb)',
      [admin.tenantId, app.id, SYSTEM_ID, 'sga-system', createHash('sha256').update(apiToken, 'ascii').digest('hex'), JSON.stringify(['view'])]);
    await db.query(
      `INSERT INTO import_jobs (tenant_id, id, created_by, package_sha256, package_bytes, status)
       VALUES ($1, $2, $3, 'sga-system', 1, 'uploaded')`,
      [admin.tenantId, jobId, SYSTEM_ID]);
    await db.query(
      `INSERT INTO authentication.migration_tokens (tenant_id, import_job_id, issued_by, secret_hash, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '1 hour')`,
      [admin.tenantId, jobId, SYSTEM_ID, createHash('sha256').update(migToken, 'ascii').digest('hex')]);
    // Function layer: verify_login / find_login_account return nothing.
    const verified = (await db.query(
      'SELECT 1 FROM authentication.verify_login($1, $2)', ['system-erroneous@example.test', systemPassword])).rows;
    assert.equal(verified.length, 0, 'verify_login must reject a system principal');
    const found = (await db.query(
      'SELECT 1 FROM authentication.find_login_account($1)', ['system-erroneous@example.test'])).rows;
    assert.equal(found.length, 0, 'find_login_account must reject a system principal');
    const sys = (await db.query(
      'SELECT authentication.is_system_principal($1, $2) AS s', [admin.tenantId, SYSTEM_ID])).rows;
    assert.equal(sys[0].s, true);
  });
  // Login path.
  const loginResult = await request('/auth/login', {
    method: 'POST', body: { email: 'system-erroneous@example.test', password: systemPassword },
  });
  assert.equal(loginResult.status, 401, JSON.stringify(loginResult.body));
  // sb1_ path.
  const apiResult = await request(`/apps/${app.id}/records`, { token: apiToken });
  assert.equal(apiResult.status, 401, JSON.stringify(apiResult.body));
  // sbm1_ path.
  const migResult = await request(`/imports/${jobId}/run`, { method: 'POST', token: migToken });
  assert.equal(migResult.status, 401, JSON.stringify(migResult.body));
  // Member management must refuse to create credentials for a system
  // principal (password reset targets its credential row) and refuse to
  // add it to a member group. (The fixed system id ...a1 is not a
  // variant-valid UUID, so the HTTP identifier validation rejects it
  // before the service; the service-level guard is proven here with a
  // second, UUID-valid system principal row in the same tenant.)
  const auxSystemId = randomUUID();
  await withSql(async (db) => {
    await db.query(
      "INSERT INTO users (tenant_id, id, email, display_name, principal_type) VALUES ($1, $2, 'aux-system@invalid', 'Aux System', 'system')",
      [admin.tenantId, auxSystemId]);
  });
  const reset = await request(`/tenant/users/${auxSystemId}/password`, {
    method: 'PUT', token: adminToken, body: { password: 'AnotherPass!42' },
  });
  assert.equal(reset.status, 403, JSON.stringify(reset.body));
  const patched = await request(`/tenant/users/${auxSystemId}`, {
    method: 'PATCH', token: adminToken, body: { displayName: 'Renamed System' },
  });
  assert.equal(patched.status, 403, JSON.stringify(patched.body));
  const group = await expectRequest(201, '/tenant/groups', {
    method: 'POST', token: adminToken, body: { name: 'sga-system-group' },
  });
  const grouped = await request(`/tenant/groups/${group.id}/members/${auxSystemId}`, {
    method: 'PUT', token: adminToken, body: { included: true },
  });
  assert.equal(grouped.status, 403, JSON.stringify(grouped.body));
});

test('SG-A-17 (CODE-04) JWT path: a session whose principal becomes system is rejected', async () => {
  const user = await provision();
  const token = await login(user);
  const before = await request('/auth/profile', { token });
  assert.equal(before.status, 200, JSON.stringify(before.body));
  await withSql(async (db) => {
    await db.query("UPDATE users SET principal_type = 'system' WHERE tenant_id = $1 AND id = $2",
      [user.tenantId, user.userId]);
  });
  const rejected = await request('/auth/profile', { token });
  assert.equal(rejected.status, 401, JSON.stringify(rejected.body));
});

test('SG-A-18 (CODE-05) CLI: result-log failure after COMMIT reports committed state with exit 3, never "NOT disabled"', async () => {
  const { existsSync, mkdirSync, readFileSync: readSync, rmSync } = require('node:fs');
  const admin = await provision({ isAdmin: true });
  await setPolicyDb(admin.tenantId, { enabled: true, version: 7, rules: ['203.0.113.0/24'] });
  const dir = mkdtempSync(join(tmpdir(), 'sga-ops-logfail-'));
  const opsLog = join(dir, 'ops.log');
  // Deterministic timing: hold a FOR UPDATE lock on the policy row so
  // the CLI blocks inside its transaction after writing the intent line.
  // While it is blocked, replace the ops log file with a directory, so
  // the post-COMMIT result append must fail (EISDIR).
  const lockClient = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await lockClient.connect();
  let child;
  try {
    await lockClient.query('BEGIN');
    await lockClient.query('SELECT enabled FROM tenant_ip_policies WHERE tenant_id = $1 FOR UPDATE', [admin.tenantId]);
    const outputPromise = new Promise((resolvePromise, reject) => {
      child = rootOnlySpawn(
        ['tools/ops/disable-ip-policy.mjs', '--tenant', admin.tenantId, '--reason', 'SG-A log failure after commit'],
        {
          cwd: resolve(__dirname, '../../..'),
          env: { ...process.env, SUZUBASE_OPS_LOG: opsLog },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
    });
    // Wait for the intent line, then break the log target.
    for (let i = 0; i < 200 && !(existsSync(opsLog) && readSync(opsLog, 'utf8').includes('"intent"')); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(existsSync(opsLog), 'intent line should be written before the transaction proceeds');
    rmSync(opsLog);
    mkdirSync(opsLog);
    await lockClient.query('COMMIT');
    const output = await outputPromise;
    assert.equal(output.code, 3, `stdout=${output.stdout} stderr=${output.stderr}`);
    assert.match(output.stderr, /database COMMITTED/);
    assert.match(output.stderr, /manual/);
    assert.doesNotMatch(output.stderr, /policy NOT disabled/);
    const report = JSON.parse(output.stdout.trim());
    assert.equal(report.committed, true);
    assert.equal(report.logComplete, false);
    assert.ok(report.operationId);
    // Ground truth: the policy really is disabled despite the log failure.
    await withSql(async (db) => {
      const policy = (await db.query(
        'SELECT enabled, version FROM tenant_ip_policies WHERE tenant_id = $1', [admin.tenantId])).rows[0];
      assert.equal(policy.enabled, false);
      assert.equal(policy.version, 8);
      const audit = (await db.query(
        "SELECT detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'ip_policy.recovery_disable'",
        [admin.tenantId])).rows;
      assert.equal(audit.length, 1);
      assert.equal(audit[0].detail.operationId, report.operationId);
    });
  } finally {
    await lockClient.query('ROLLBACK').catch(() => undefined);
    await lockClient.end();
  }
});

test('SG-A-19 (CODE-05) CLI: non-root execution is refused in-process', async (t) => {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
    t.skip('test runner is not root; cannot spawn a non-root child');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'sga-ops-nonroot-'));
  const output = await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath,
      ['tools/ops/disable-ip-policy.mjs', '--tenant', randomUUID(), '--reason', 'non-root check'],
      {
        cwd: resolve(__dirname, '../../..'),
        env: { ...process.env, SUZUBASE_OPS_LOG: join(dir, 'ops.log') },
        uid: 65534, gid: 65534,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
  assert.equal(output.code, 2, `stdout=${output.stdout} stderr=${output.stderr}`);
  assert.match(output.stderr, /must run as root/);
  assert.match(output.stderr, /policy NOT disabled/);
});

// ---------------------------------------------------------------------------
// SG-A-20/21 (CODE-05-R1): COMMIT acknowledgement loss. A minimal
// PostgreSQL wire proxy forwards the CLI session to the real database but
// destroys both sockets the moment the server emits the COMMIT
// CommandComplete frame, so the server-side transaction commits while the
// CLI never sees the acknowledgement and its original connection is dead.
//   SG-A-20: a fresh verification connection finds the audit row ->
//            COMMITTED_BY_AUDIT, exit 0, never "policy NOT disabled".
//   SG-A-21: the proxy also blackholes every later connection, so
//            verification is impossible -> COMMIT_UNKNOWN, exit 4, and
//            neither state is claimed (ground truth: the server DID
//            commit; the CLI honestly reports that it cannot know).
// ---------------------------------------------------------------------------
const COMMIT_COMPLETE_FRAME = Buffer.from([0x43, 0, 0, 0, 0x0b, 0x43, 0x4f, 0x4d, 0x4d, 0x49, 0x54, 0x00]); // 'C', len 11, "COMMIT\0"

function startCommitAckDropProxy({ blackholeAfterKill = false } = {}) {
  const { createServer, connect } = require('node:net');
  const dbUrl = new URL(process.env.ADMIN_DATABASE_URL);
  const targetHost = dbUrl.hostname;
  const targetPort = Number(dbUrl.port || 5432);
  let killed = false;
  const live = new Set();
  const server = createServer((down) => {
    live.add(down);
    down.on('close', () => live.delete(down));
    if (killed && blackholeAfterKill) { down.destroy(); return; }
    const up = connect(targetPort, targetHost);
    live.add(up);
    up.on('close', () => live.delete(up));
    down.on('error', () => up.destroy());
    up.on('error', () => down.destroy());
    down.pipe(up);
    // Backend messages are framed from the first byte: 1-byte type +
    // int32 length (length covers itself, not the type byte). Parse
    // frame by frame; destroy both sockets instead of forwarding the
    // CommandComplete frame whose tag is exactly "COMMIT".
    let pending = Buffer.alloc(0);
    let dead = false;
    up.on('data', (chunk) => {
      if (dead) return;
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (pending.length < 5) return;
        const frameLen = 1 + pending.readInt32BE(1);
        if (frameLen < 5 || pending.length < frameLen) return;
        const frame = pending.subarray(0, frameLen);
        pending = pending.subarray(frameLen);
        const isCommitComplete = frame[0] === 0x43
          && frame.subarray(5).toString('latin1') === 'COMMIT\0';
        if (isCommitComplete && !killed) {
          killed = true;
          dead = true;
          down.destroy();
          up.destroy();
          return;
        }
        down.write(frame);
      }
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => resolvePromise({
      port: server.address().port,
      close: () => { for (const s of live) s.destroy(); server.close(); },
    }));
  });
}

async function runCliThroughProxy(proxyPort, tenantId, opsLog) {
  const dbUrl = new URL(process.env.ADMIN_DATABASE_URL);
  const proxied = `${dbUrl.protocol}//${dbUrl.username}:${dbUrl.password}@127.0.0.1:${proxyPort}${dbUrl.pathname}`;
  return new Promise((resolvePromise, reject) => {
    const child = rootOnlySpawn(
      ['tools/ops/disable-ip-policy.mjs', '--tenant', tenantId, '--reason', 'SG-A commit ack loss'],
      {
        cwd: resolve(__dirname, '../../..'),
        env: { ...process.env, ADMIN_DATABASE_URL: proxied, SUZUBASE_OPS_LOG: opsLog },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
}

test('SG-A-20 (CODE-05-R1) CLI: COMMIT ack lost + original connection dead -> fresh-connection audit confirms commit, exit 0', async () => {
  const admin = await provision({ isAdmin: true });
  await setPolicyDb(admin.tenantId, { enabled: true, version: 7, rules: ['203.0.113.0/24'] });
  const dir = mkdtempSync(join(tmpdir(), 'sga-ack-loss-'));
  const proxy = await startCommitAckDropProxy();
  try {
    const output = await runCliThroughProxy(proxy.port, admin.tenantId, join(dir, 'ops.log'));
    assert.equal(output.code, 0, `stdout=${output.stdout} stderr=${output.stderr}`);
    assert.doesNotMatch(output.stderr, /policy NOT disabled/);
    const report = JSON.parse(output.stdout.trim());
    assert.equal(report.ok, true);
    assert.equal(report.confirmedByAudit, true);
    assert.ok(report.operationId);
    await withSql(async (db) => {
      const policy = (await db.query(
        'SELECT enabled, version FROM tenant_ip_policies WHERE tenant_id = $1', [admin.tenantId])).rows[0];
      assert.equal(policy.enabled, false);
      assert.equal(policy.version, 8);
      const audit = (await db.query(
        "SELECT detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'ip_policy.recovery_disable'",
        [admin.tenantId])).rows;
      assert.equal(audit.length, 1);
      assert.equal(audit[0].detail.operationId, report.operationId);
    });
  } finally {
    proxy.close();
  }
});

test('SG-A-21 (CODE-05-R1) CLI: COMMIT ack lost + verification impossible -> COMMIT_UNKNOWN exit 4, neither state claimed', async () => {
  const admin = await provision({ isAdmin: true });
  await setPolicyDb(admin.tenantId, { enabled: true, version: 7, rules: ['203.0.113.0/24'] });
  const dir = mkdtempSync(join(tmpdir(), 'sga-ack-unknown-'));
  const proxy = await startCommitAckDropProxy({ blackholeAfterKill: true });
  try {
    const output = await runCliThroughProxy(proxy.port, admin.tenantId, join(dir, 'ops.log'));
    assert.equal(output.code, 4, `stdout=${output.stdout} stderr=${output.stderr}`);
    assert.match(output.stderr, /COMMIT outcome UNKNOWN/);
    assert.match(output.stderr, /manual/);
    assert.doesNotMatch(output.stderr, /policy NOT disabled/);
    const report = JSON.parse(output.stdout.trim());
    assert.equal(report.ok, false);
    assert.equal(report.committed, 'unknown');
    assert.ok(report.operationId);
    // Ground truth: the server really did commit -- the CLI's UNKNOWN
    // report is the honest outcome, not a false "not disabled".
    await withSql(async (db) => {
      const policy = (await db.query(
        'SELECT enabled, version FROM tenant_ip_policies WHERE tenant_id = $1', [admin.tenantId])).rows[0];
      assert.equal(policy.enabled, false);
      assert.equal(policy.version, 8);
    });
  } finally {
    proxy.close();
  }
});

// ---------------------------------------------------------------------------
// SG-A-22 (CODE-05-R1-R1): COMMIT still in flight when the connection
// breaks. The proxy holds the CLI's COMMIT query for 3s and destroys the
// client socket after 400ms, so the CLI's recovery probes run WHILE the
// server has not committed yet (audit row genuinely absent at first). The
// held COMMIT is then delivered and commits. A momentary "absent" must
// never be reported as "policy NOT disabled": the CLI must keep verifying
// until the audit row appears (committed) -- the only truthful outcomes
// here are COMMITTED_BY_AUDIT or, had verification stayed impossible,
// COMMIT_UNKNOWN.
// ---------------------------------------------------------------------------
function startCommitDelayProxy({ holdMs = 3000, killClientAfterMs = 400 } = {}) {
  const { createServer, connect } = require('node:net');
  const dbUrl = new URL(process.env.ADMIN_DATABASE_URL);
  const targetHost = dbUrl.hostname;
  const targetPort = Number(dbUrl.port || 5432);
  let heldUsed = false;
  const live = new Set();
  const server = createServer((down) => {
    live.add(down);
    down.on('close', () => live.delete(down));
    const up = connect(targetPort, targetHost);
    live.add(up);
    up.on('close', () => live.delete(up));
    down.on('error', () => { /* the held connection's client side dies on purpose */ });
    up.on('error', () => down.destroy());
    up.pipe(down);
    // Frontend stream: length-prefixed startup message(s) first (an
    // SSLRequest has code 80877103 and is followed by a real startup),
    // then typed frames (1-byte type + int32 length incl. itself).
    let pending = Buffer.alloc(0);
    let inStartup = true;
    let clientDead = false;
    down.on('data', (chunk) => {
      if (clientDead) return;
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (inStartup) {
          if (pending.length < 4) return;
          const len = pending.readInt32BE(0);
          if (len < 8 || pending.length < len) return;
          const frame = pending.subarray(0, len);
          pending = pending.subarray(len);
          const code = frame.readInt32BE(4);
          up.write(frame);
          if (code !== 80877103) inStartup = false;
          continue;
        }
        if (pending.length < 5) return;
        const frameLen = 1 + pending.readInt32BE(1);
        if (frameLen < 5 || pending.length < frameLen) return;
        const frame = pending.subarray(0, frameLen);
        pending = pending.subarray(frameLen);
        const isCommitQuery = frame[0] === 0x51 // 'Q'
          && frame.subarray(5).toString('latin1').startsWith('COMMIT');
        if (isCommitQuery && !heldUsed) {
          heldUsed = true;
          clientDead = true;
          setTimeout(() => down.destroy(), killClientAfterMs);
          setTimeout(() => { if (!up.destroyed) up.write(frame); }, holdMs);
          return;
        }
        up.write(frame);
      }
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => resolvePromise({
      port: server.address().port,
      close: () => { for (const s of live) s.destroy(); server.close(); },
    }));
  });
}

test('SG-A-22 (CODE-05-R1-R1) CLI: COMMIT in flight + connection lost -> momentary absent is NOT reported as rolled back; late commit is confirmed', async () => {
  const admin = await provision({ isAdmin: true });
  await setPolicyDb(admin.tenantId, { enabled: true, version: 7, rules: ['203.0.113.0/24'] });
  const dir = mkdtempSync(join(tmpdir(), 'sga-commit-delay-'));
  const proxy = await startCommitDelayProxy();
  try {
    const output = await runCliThroughProxy(proxy.port, admin.tenantId, join(dir, 'ops.log'));
    assert.equal(output.code, 0, `stdout=${output.stdout} stderr=${output.stderr}`);
    // The core R1-R1 assertion: at no point may the CLI claim the policy
    // was NOT disabled -- during the verification window the audit row
    // was genuinely absent while the server was still committing.
    assert.doesNotMatch(output.stderr, /policy NOT disabled/);
    const report = JSON.parse(output.stdout.trim());
    assert.equal(report.ok, true);
    assert.equal(report.confirmedByAudit, true);
    await withSql(async (db) => {
      const policy = (await db.query(
        'SELECT enabled, version FROM tenant_ip_policies WHERE tenant_id = $1', [admin.tenantId])).rows[0];
      assert.equal(policy.enabled, false);
      assert.equal(policy.version, 8);
    });
  } finally {
    proxy.close();
  }
});
