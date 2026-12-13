const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');

const apiUrl = process.env.TEST_API_URL ?? 'http://api:3000';

function configureRuntime() {
  const runtimeUrl = new URL(process.env.MIGRATION_DATABASE_URL);
  runtimeUrl.username = 'suzubase_runtime';
  runtimeUrl.password = process.env.RUNTIME_DATABASE_PASSWORD;
  process.env.DATABASE_URL = runtimeUrl.toString();
}

async function provision(options = {}) {
  const tenantId = options.tenantId ?? randomUUID();
  const userId = randomUUID();
  const email = options.email ?? `${userId}@example.test`;
  const password = randomUUID();
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    if (!options.tenantId) {
      await client.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, 'Test tenant']);
      // Mirror the tenant provisioning path (migration 0072): every new
      // tenant gets its system principal users row (no credentials, no
      // membership), so tests see the same shape as production tenants.
      await client.query(
        "INSERT INTO users (tenant_id, id, email, display_name, principal_type) VALUES ($1, '00000000-0000-0000-0000-0000000000a1', 'system@invalid', 'System', 'system')",
        [tenantId]);
    }
    await client.query('INSERT INTO users (tenant_id, id, email) VALUES ($1, $2, $3)', [tenantId, userId, email]);
    await client.query('INSERT INTO tenant_members (tenant_id, user_id, can_create_apps, is_admin, can_manage_recycle_bin) VALUES ($1, $2, $3, $4, $5)', [
      tenantId, userId, options.canCreateApps ?? true, options.isAdmin ?? false, options.canManageRecycleBin ?? false,
    ]);
    await client.query(`
      INSERT INTO authentication.login_credentials (tenant_id, user_id, email, password_hash)
      VALUES ($1, $2, $3, authentication.crypt(
        encode(authentication.digest($4::text, 'sha256'), 'hex'), authentication.gen_salt('bf', 12)
      ))
    `, [tenantId, userId, email, password]);
    await client.query('COMMIT');
  } finally {
    await client.end();
  }
  return { tenantId, userId, email, password };
}

async function request(path, { method = 'GET', token, body, headers = {} } = {}) {
  const response = await fetch(new URL(path, apiUrl), {
    method,
    headers: {
      // Keep client-IP assertions stable between direct and containerized test runners.
      'x-forwarded-for': '127.0.0.1',
      ...(body && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  return { status: response.status, body: await response.json(), headers: response.headers };
}

async function expectRequest(status, path, options) {
  const result = await request(path, options);
  assert.equal(result.status, status, JSON.stringify(result.body));
  return result.body;
}

async function login(identity) {
  const { email, password } = identity;
  const result = await expectRequest(200, '/auth/login', { method: 'POST', body: { email, password } });
  assert.equal(result.expiresIn, 3600);
  return result.accessToken;
}

async function createApp(token, code = 'orders') {
  return expectRequest(201, '/apps', { method: 'POST', token, body: { code, name: 'Orders' } });
}

async function addField(token, appId, code, type) {
  return expectRequest(201, `/apps/${appId}/fields`, {
    method: 'POST', token, body: { code, name: code, type },
  });
}

async function publish(token, appId) {
  return expectRequest(201, `/apps/${appId}/publish`, { method: 'POST', token });
}


// Test hygiene (SEG3-HANG): a child spawned by a test file must never
// outlive the file. A bare kill('SIGTERM') is fire-and-forget and is
// NOT sufficient for the API: request-metering installs a flush-only
// SIGTERM listener, so the API process survives SIGTERM and the file
// process then hangs on the child handle (and the child leaks as an
// orphan when the runner is killed). Await the exit, escalating to
// SIGKILL after the grace period, so teardown is deterministic.
/**
 * The shared readiness/wait convention (hygiene batch 2026-12-14;
 * B4R-P3-1 / XW5R-P3-1 / R5-09 family). Suites whose assertions depend
 * on asynchronous convergence (search indexing, statistics rollups,
 * worker cycles) poll through this helper instead of asserting on the
 * first read after a trigger: `check` runs until it returns a truthy
 * value (which waitFor returns) or the deadline passes, when waitFor
 * throws naming WHAT never converged -- the failure mode this family
 * kept producing was a bare count mismatch far from the cause, or
 * worse, a vacuous pass against a view that had not caught up.
 * Assertions made after a waitFor keep their full strength; the wait
 * absorbs scheduling latency only.
 */
async function waitFor(description, check, { timeoutMs = 60_000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) { lastError = error; }
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms: ${description}`
        + (lastError ? ` (last error: ${lastError.message})` : ''));
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

async function stopChildProcess(child, graceMs = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolvePromise) => child.once('exit', resolvePromise));
  child.kill('SIGTERM');
  const graceful = await Promise.race([
    exited.then(() => true),
    new Promise((resolvePromise) => setTimeout(() => resolvePromise(false), graceMs)),
  ]);
  if (!graceful) {
    child.kill('SIGKILL');
    await exited;
  }
}

module.exports = { addField, configureRuntime, createApp, expectRequest, login, provision, publish, request, stopChildProcess, waitFor };
