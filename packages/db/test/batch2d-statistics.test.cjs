// B2-D X-W8: statistics endpoints, metering attribution and coverage.
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

async function db(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

test('B2-D W8-01a app statistics: a tenant with no metering history reports unknown coverage', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  // The login itself is pre-authentication (never metered), so this
  // read is the tenant's first metered request: no bucket can have
  // been flushed for it yet, and coverage must say so honestly.
  const reply = await expectRequest(200, '/api/v1/apps/statistics', { token });
  assert.equal(reply.total, 0);
  assert.equal(reply.statistics.meteringStatus, 'unknown');
  assert.equal(reply.statistics.meteringCoverageStart, null);
  assert.equal(typeof reply.statistics.localDate, 'string');
  assert.equal(reply.statistics.timeZone, 'Asia/Tokyo');
});

test('B2-D W8-01 app statistics: shape, string counts, values', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'w8stats');
  const field = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  const base = '/apps/' + app.id;
  await expectRequest(201, base + '/records', { method: 'POST', token, body: { data: { [field.fieldId]: 'one' } } });
  await expectRequest(201, base + '/records', { method: 'POST', token, body: { data: { [field.fieldId]: 'two' } } });
  await expectRequest(201, base + '/tokens', { method: 'POST', token, body: { label: 'stats', actions: ['view'] } });

  const reply = await expectRequest(200, '/api/v1/apps/statistics', { token });
  assert.equal(reply.total, 1);
  assert.equal(reply.limit, 100);
  assert.equal(reply.offset, 0);
  assert.equal(typeof reply.statistics.localDate, 'string');
  const item = reply.apps.find((entry) => entry.id === app.id);
  assert.ok(item, 'the managed application is listed');
  assert.equal(item.name, 'Orders');
  assert.equal(item.space, null);
  assert.equal(item.appGroup, null);
  assert.equal(item.status, 'ACTIVATED');
  assert.equal(item.recordCount, '2');
  assert.equal(item.fieldCount, '1');
  // Metering coverage for this brand-new tenant is either still
  // unknown (nothing flushed yet) or partial (today's first buckets
  // flushed): the count is null exactly when coverage is unknown.
  assert.equal(item.dailyRequestCount === null, reply.statistics.meteringStatus === 'unknown');
  assert.equal(item.apiTokenCount, '1');
  assert.equal(item.webhookCount, '0');
  assert.equal(item.storageUsage, '0');
  assert.equal(item.customized, false);
  assert.ok(item.recordUpdatedAt, 'records exist -> recordUpdatedAt set');
  assert.ok(item.createdAt, 'applications created after 0105 carry a creation instant');
  assert.equal(item.modifier, null, 'last-modifier is unsupported, reported as null');
  assert.ok(item.modifiedAt, 'publishing modified the application after creation');
  assert.equal(item.creator.code, null);
  assert.equal(typeof item.creator.name, 'string');
});

test('B2-D W8-02 app statistics: CHANGED status, paging contract and validation', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'w8changed');
  await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  await addField(token, app.id, 'extra', 'text'); // unpublished draft change

  const reply = await expectRequest(200, '/api/v1/apps/statistics', { token });
  const item = reply.apps.find((entry) => entry.id === app.id);
  assert.equal(item.status, 'CHANGED');
  assert.equal(item.fieldCount, '1', 'fieldCount follows the published version');

  const page = await expectRequest(200, '/api/v1/apps/statistics?limit=1&offset=0', { token });
  assert.equal(page.apps.length, 1);
  assert.equal(page.limit, 1);
  await expectRequest(400, '/api/v1/apps/statistics?limit=0', { token });
  await expectRequest(400, '/api/v1/apps/statistics?limit=101', { token });
  await expectRequest(400, '/api/v1/apps/statistics?offset=-1', { token });
});

test('B2-D W8-03 app statistics: only applications the caller manages are visible', async () => {
  const owner = await provision();
  const ownerToken = await login(owner);
  const app = await createApp(ownerToken, 'w8owned');
  const colleague = await provision({ tenantId: owner.tenantId });
  const colleagueToken = await login(colleague);
  const admin = await provision({ tenantId: owner.tenantId, isAdmin: true });
  const adminToken = await login(admin);

  const colleagueReply = await expectRequest(200, '/api/v1/apps/statistics', { token: colleagueToken });
  assert.equal(colleagueReply.apps.some((entry) => entry.id === app.id), false,
    'a member without manage rights does not see the application');
  const adminReply = await expectRequest(200, '/api/v1/apps/statistics', { token: adminToken });
  assert.equal(adminReply.apps.some((entry) => entry.id === app.id), true,
    'a tenant administrator sees every managed application');
});

test('B2-D W8-04 metering: session and token requests attribute to the application; coverage turns partial', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'w8meter');
  const field = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  const issued = await expectRequest(201, '/apps/' + app.id + '/tokens', {
    method: 'POST', token, body: { label: 'meter', actions: ['view'] },
  });
  const apiToken = issued.token ?? issued.secret;
  assert.equal(typeof apiToken, 'string');
  assert.ok(apiToken.startsWith('sb1_'));

  // Three session reads under the application path + one token read.
  for (let i = 0; i < 3; i += 1) {
    await expectRequest(200, '/apps/' + app.id, { token });
  }
  await expectRequest(200, '/apps/' + app.id + '/records', { token: apiToken });

  // The metering flush runs every 15s; poll the store for the buckets.
  const deadline = Date.now() + 30_000;
  let appTotal = 0;
  let noneTotal = 0;
  while (Date.now() < deadline) {
    const rows = await db((client) => client.query(
      'SELECT attribution, sum(total)::int AS total FROM app_request_counters_minute WHERE tenant_id = $1 GROUP BY attribution',
      [owner.tenantId]));
    appTotal = rows.rows.find((row) => row.attribution === 'app')?.total ?? 0;
    noneTotal = rows.rows.find((row) => row.attribution === 'none')?.total ?? 0;
    if (appTotal >= 4 && noneTotal >= 1) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.ok(appTotal >= 4, `application bucket counted session + token requests (got ${appTotal})`);
  assert.ok(noneTotal >= 1, `tenant-level requests landed in the none bucket (got ${noneTotal})`);

  const reply = await expectRequest(200, '/api/v1/apps/statistics', { token });
  assert.equal(reply.statistics.meteringStatus, 'partial', 'metering started today -> partial coverage');
  assert.ok(reply.statistics.meteringCoverageStart);
  const item = reply.apps.find((entry) => entry.id === app.id);
  assert.ok(BigInt(item.dailyRequestCount) >= 4n, 'dailyRequestCount reflects the metered application requests');
});

test('B2-D W8-05 metering: pre-seeded coverage reports ok and exact daily counts', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'w8seeded');
  await db(async (client) => {
    await client.query(
      `INSERT INTO statistics_metering_state (tenant_id, coverage_start) VALUES ($1, now() - interval '2 days')
       ON CONFLICT (tenant_id) DO UPDATE SET coverage_start = LEAST(statistics_metering_state.coverage_start, EXCLUDED.coverage_start)`,
      [owner.tenantId]);
    await client.query(
      `INSERT INTO app_request_counters_minute (tenant_id, attribution, app_id, bucket_start, total, succeeded, failed, throttled)
       VALUES ($1, 'app', $2, date_trunc('minute', now()), 7, 5, 1, 1)`,
      [owner.tenantId, app.id]);
  });
  const reply = await expectRequest(200, '/api/v1/apps/statistics', { token });
  assert.equal(reply.statistics.meteringStatus, 'ok');
  const item = reply.apps.find((entry) => entry.id === app.id);
  // The seeded 7 plus this tenant's own metered traffic today (the
  // statistics reads themselves attribute to 'none', never to the app).
  assert.equal(item.dailyRequestCount, '7');
});

test('B2-D W8-06 space statistics: visibility, member expansion, admin counts', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const vault = await expectRequest(201, '/spaces', { method: 'POST', token, body: { name: 'W8 Vault', visibility: 'members-only' } });
  const plaza = await expectRequest(201, '/spaces', { method: 'POST', token, body: { name: 'W8 Plaza', visibility: 'public' } });
  const colleague = await provision({ tenantId: owner.tenantId });
  const colleagueToken = await login(colleague);

  const adminReply = await expectRequest(200, '/api/v1/spaces/statistics', { token });
  const vaultItem = adminReply.spaces.find((entry) => entry.id === vault.id);
  assert.ok(vaultItem, 'tenant administrator sees the members-only space');
  assert.equal(vaultItem.isPrivate, true);
  assert.equal(vaultItem.isGuest, false);
  assert.equal(vaultItem.administratorCount, '1', 'the creator is the space administrator');
  assert.equal(vaultItem.memberCount, '1');
  assert.equal(vaultItem.modifier, null);
  assert.ok(vaultItem.createdAt);

  const colleagueReply = await expectRequest(200, '/api/v1/spaces/statistics', { token: colleagueToken });
  assert.equal(colleagueReply.spaces.some((entry) => entry.id === vault.id), false,
    'a non-member does not see a members-only space');
  assert.equal(colleagueReply.spaces.some((entry) => entry.id === plaza.id), true,
    'a public space is visible to every member');
});

test('B2-D W8-07 statistics endpoints are registered in the OpenAPI document', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const doc = await expectRequest(200, '/docs-json', { token });
  assert.ok(doc.paths['/api/v1/apps/statistics'], 'apps statistics path registered');
  assert.ok(doc.paths['/api/v1/spaces/statistics'], 'spaces statistics path registered');
});

test('B2-D W8-08 statistics endpoints require a session (API tokens are refused)', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'w8auth');
  const issued = await expectRequest(201, '/apps/' + app.id + '/tokens', {
    method: 'POST', token, body: { label: 'auth', actions: ['view'] },
  });
  const apiToken = issued.token ?? issued.secret;
  const reply = await request('/api/v1/apps/statistics', { token: apiToken });
  assert.notEqual(reply.status, 200, 'an application API token must not read tenant statistics');
  const anonymous = await request('/api/v1/apps/statistics', {});
  assert.equal(anonymous.status, 401);
});
