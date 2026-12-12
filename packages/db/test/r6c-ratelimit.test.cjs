const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { resolve } = require('node:path');
const { Client } = require('pg');
const { after, before, test } = require('node:test');
const { provision, stopChildProcess } = require('./support.cjs');

// R6-6A rate-limit governance runs against a dedicated API instance with
// tiny budgets: read 5/min, write 3/min, export 2/min per principal.
const BASE = 'http://127.0.0.1:13099';
let child;

async function call(method, path, token, body) {
  const response = await fetch(BASE + path, {
    method,
    headers: {
      ...(token && { authorization: 'Bearer ' + token }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, headers: response.headers, body: parsed };
}

async function loginOnInstance(user) {
  const response = await call('POST', '/auth/login', undefined, { email: user.email, password: user.password });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.token ?? response.body.accessToken;
}

before(async () => {
  child = spawn(process.execPath, ['apps/api/dist/main.js'], {
    cwd: resolve(__dirname, '../../..'),
    env: {
      ...process.env, PORT: '13099', SESSION_SECRET: 'r6c-ratelimit-secret',
      RATE_LIMIT_IP_PER_MINUTE: '100000', RATE_LIMIT_READ_PER_MINUTE: '5',
      RATE_LIMIT_WRITE_PER_MINUTE: '3', RATE_LIMIT_EXPORT_PER_MINUTE: '2',
    },
    stdio: 'inherit',
  });
  const deadline = Date.now() + 90000;
  for (;;) {
    try {
      const health = await fetch(BASE + '/health');
      if (health.status === 200) break;
    } catch { /* not up yet */ }
    assert.ok(Date.now() < deadline, 'rate-limit test API did not come up');
    await new Promise((r) => setTimeout(r, 500));
  }
}, { timeout: 120000 });

after(async () => { await stopChildProcess(child); });

test('R6C-L1 read tier: 5 pass, 6th is a unified 429; re-login does not reset the budget; hit lands in the tenant audit', { timeout: 120000 }, async () => {
  const user = await provision({ isAdmin: true });
  const token = await loginOnInstance(user);
  for (let i = 0; i < 5; i++) {
    assert.equal((await call('GET', '/auth/profile', token)).status, 200, 'read ' + i);
  }
  const blocked = await call('GET', '/auth/profile', token);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.statusCode, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
  // A fresh session for the same user shares the normalized principal budget.
  const token2 = await loginOnInstance(user);
  assert.equal((await call('GET', '/auth/profile', token2)).status, 429);
  // The hit is recorded in the tenant audit trail (async, throttled write).
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    let found = 0;
    for (let i = 0; i < 20 && !found; i++) {
      found = (await client.query(
        "SELECT count(*)::int AS n FROM tenant_audit_events WHERE tenant_id=$1 AND action='security.rate_limited' AND detail->>'tier'='read'",
        [user.tenantId])).rows[0].n;
      if (!found) await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(found >= 1, 'rate_limited audit row exists');
  } finally { await client.end(); }
});

test('R6C-L2 write and export tiers have independent budgets', { timeout: 120000 }, async () => {
  const user = await provision({ isAdmin: true });
  const token = await loginOnInstance(user);
  const app = await call('POST', '/apps', token, { code: 'r6c-rl', name: 'RL' });
  assert.equal(app.status, 201, JSON.stringify(app.body));
  // Export tier: 2 pass, 3rd blocked -- independent of the write spend above.
  for (let i = 0; i < 2; i++) {
    assert.equal((await call('GET', '/apps/' + app.body.id + '/exports', token)).status, 200, 'export ' + i);
  }
  assert.equal((await call('GET', '/apps/' + app.body.id + '/exports', token)).status, 429);
  // Write tier: app creation spent 1 of 3; two more writes pass, the 4th write blocks.
  assert.equal((await call('POST', '/spaces', token, { name: 'rl-a' })).status, 201);
  assert.equal((await call('POST', '/spaces', token, { name: 'rl-b' })).status, 201);
  assert.equal((await call('POST', '/spaces', token, { name: 'rl-c' })).status, 429);
});

test('R6C-L3 API tokens get their own principal budget, separate from the owner session', { timeout: 120000 }, async () => {
  const user = await provision({ isAdmin: true });
  const token = await loginOnInstance(user);
  const app = await call('POST', '/apps', token, { code: 'r6c-rl-tok', name: 'RLTok' });
  assert.equal(app.status, 201, JSON.stringify(app.body));
  const issued = await call('POST', '/apps/' + app.body.id + '/tokens', token, { label: 'rl', actions: ['view'] });
  assert.equal(issued.status, 201, JSON.stringify(issued.body));
  const apiToken = issued.body.token;
  for (let i = 0; i < 5; i++) {
    assert.equal((await call('GET', '/apps/' + app.body.id + '/records', apiToken)).status, 200, 'token read ' + i);
  }
  assert.equal((await call('GET', '/apps/' + app.body.id + '/records', apiToken)).status, 429);
});
