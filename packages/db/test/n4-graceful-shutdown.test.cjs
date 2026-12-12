// N4 HYG-F1 directed test: the API process must exit gracefully on
// SIGTERM -- HTTP close, then the pending request meters flushed --
// within the shutdown deadline. Before the fix, request-metering's
// flush-only SIGTERM listener suppressed the default termination and
// the process survived SIGTERM indefinitely (root cause shared with
// SEG3-HANG). This file spawns its own API instance on a private
// port, exactly like the seg3/r6c spawn-pattern tests.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { resolve } = require('node:path');
const { Client } = require('pg');
const { test } = require('node:test');
const { provision, stopChildProcess } = require('./support.cjs');

const PORT = 13097;
const BASE = `http://127.0.0.1:${PORT}`;

test('N4-HYG-F1 API exits on SIGTERM after flushing request meters', async (t) => {
  const child = spawn(process.execPath, ['apps/api/dist/main.js'], {
    cwd: resolve(__dirname, '../../..'),
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'ignore',
  });
  t.after(() => stopChildProcess(child));

  const deadline = Date.now() + 90_000;
  for (;;) {
    try { if ((await fetch(BASE + '/health')).status === 200) break; } catch { /* not up yet */ }
    assert.ok(Date.now() < deadline, 'spawned API did not come up');
    await new Promise((done) => setTimeout(done, 250));
  }

  const owner = await provision();
  const login = await fetch(BASE + '/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Connection: 'close' },
    body: JSON.stringify({ email: owner.email, password: owner.password }),
  }).then((response) => response.json());
  assert.equal(typeof login.accessToken, 'string');
  // One authenticated request, so the metering pipeline holds a
  // pending (unflushed) counter for this tenant.
  const profile = await fetch(BASE + '/auth/profile', {
    headers: { Authorization: 'Bearer ' + login.accessToken, Connection: 'close' },
  });
  assert.equal(profile.status, 200);

  const sentAt = Date.now();
  const exited = new Promise((done) => child.once('exit', (code, signal) => done({ code, signal })));
  child.kill('SIGTERM');
  const result = await Promise.race([
    exited,
    new Promise((done) => setTimeout(() => done(null), 15_000)),
  ]);
  assert.ok(result, 'API process did not exit within 15s of SIGTERM');
  assert.equal(result.signal, null, 'process exited by itself, not by a signal');
  assert.equal(result.code, 0, 'graceful shutdown exits 0');
  assert.ok(Date.now() - sentAt < 10_000, 'exit lands within the 10s shutdown deadline');

  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query(
      'SELECT COALESCE(SUM(total), 0)::int AS total FROM app_request_counters_minute WHERE tenant_id = $1',
      [owner.tenantId]);
    assert.ok(rows[0].total >= 1, 'the pending meter was flushed to the database before exit');
  } finally { await client.end(); }
});
