const assert = require('node:assert/strict');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, expectRequest, login, provision, publish, request } = require('./support.cjs');

async function withSql(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function setup() {
  const admin = await provision({ isAdmin: true });
  const creator = await provision({ tenantId: admin.tenantId });
  const successor = await provision({ tenantId: admin.tenantId });
  const tokens = {
    admin: await login(admin), creator: await login(creator), successor: await login(successor),
  };
  // The creator owns the app; the tenant admin performs the takeover.
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token: tokens.creator, body: { code: 'r6c-own', name: 'Owned' },
  });
  await addField(tokens.creator, app.id, 'title', 'text');
  await publish(tokens.creator, app.id);
  const chart = await expectRequest(201, '/apps/' + app.id + '/draft/charts', {
    method: 'POST', token: tokens.creator,
    body: {
      name: 'Daily totals', type: 'table', groupBy: [], measures: [{ kind: 'count' }],
      schedule: { cadence: 'daily', time: '09:00', enabled: true },
    },
  });
  const chartId = chart.charts[0].id;
  await publish(tokens.creator, app.id);
  return { admin, creator, successor, tokens, app, chartId };
}

test('R6C-B1 orphan listing + takeover transfers createdBy in published AND draft, with audit', async () => {
  const ctx = await setup();
  const base = '/apps/' + ctx.app.id;
  // Nobody is orphaned while the creator is active.
  assert.deepEqual(await expectRequest(200, base + '/charts/orphans', { token: ctx.tokens.admin }), []);
  // The creator leaves (tenant admin disables the member).
  await expectRequest(201, '/tenant/users/' + ctx.creator.userId + '/disable', {
    method: 'POST', token: ctx.tokens.admin, body: {},
  });
  const orphans = await expectRequest(200, base + '/charts/orphans', { token: ctx.tokens.admin });
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].chartId, ctx.chartId);
  assert.equal(orphans[0].creatorState, 'disabled');
  assert.equal(orphans[0].scheduleEnabled, true);
  // Takeover to a disabled target is refused.
  const refused = await request(base + '/charts/' + ctx.chartId + '/takeover', {
    method: 'POST', token: ctx.tokens.admin, body: { toUserId: ctx.creator.userId },
  });
  assert.equal(refused.status, 400);
  // Transfer to the successor: both configurations now name the successor.
  const result = await expectRequest(201, base + '/charts/' + ctx.chartId + '/takeover', {
    method: 'POST', token: ctx.tokens.admin, body: { toUserId: ctx.successor.userId },
  });
  assert.equal(result.createdBy, ctx.successor.userId);
  assert.ok(result.versionsUpdated >= 1);
  const published = await expectRequest(200, base + '/charts', { token: ctx.tokens.admin });
  const publishedCharts = Array.isArray(published) ? published : published.charts;
  assert.equal(publishedCharts.find((c) => c.id === ctx.chartId).createdBy, ctx.successor.userId);
  const draft = await expectRequest(200, base + '/draft/charts', { token: ctx.tokens.admin });
  assert.equal(draft.charts.find((c) => c.id === ctx.chartId).createdBy, ctx.successor.userId);
  assert.deepEqual(await expectRequest(200, base + '/charts/orphans', { token: ctx.tokens.admin }), []);
  await withSql(async (db) => {
    const rows = (await db.query(
      "SELECT details FROM space_audit_events WHERE tenant_id=$1 AND app_id=$2 AND action='chart.takeover'",
      [ctx.admin.tenantId, ctx.app.id])).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].details.from, ctx.creator.userId);
    assert.equal(rows[0].details.to, ctx.successor.userId);
  });
});

test('R6C-B2 disable-schedule mode stops the orphan schedule without transferring ownership', async () => {
  const ctx = await setup();
  const base = '/apps/' + ctx.app.id;
  await expectRequest(201, '/tenant/users/' + ctx.creator.userId + '/disable', {
    method: 'POST', token: ctx.tokens.admin, body: {},
  });
  const result = await expectRequest(201, base + '/charts/' + ctx.chartId + '/takeover', {
    method: 'POST', token: ctx.tokens.admin, body: { disableSchedule: true },
  });
  assert.equal(result.scheduleEnabled, false);
  assert.equal(result.createdBy, ctx.creator.userId);
  const orphans = await expectRequest(200, base + '/charts/orphans', { token: ctx.tokens.admin });
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].scheduleEnabled, false);
  // A non-manager cannot take over.
  const denied = await request(base + '/charts/' + ctx.chartId + '/takeover', {
    method: 'POST', token: ctx.tokens.successor, body: { toUserId: ctx.successor.userId },
  });
  assert.ok([403, 404].includes(denied.status), 'non-manager denied: ' + denied.status);
});

test('R6C-B3 app move audit carries source/target space facts and app status', async () => {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const from = await expectRequest(201, '/spaces', {
    method: 'POST', token: adminToken, body: { name: 'r6c-from', visibility: 'members-only' },
  });
  const to = await expectRequest(201, '/spaces', {
    method: 'POST', token: adminToken, body: { name: 'r6c-to', visibility: 'members-only' },
  });
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token: adminToken, body: { code: 'r6c-move', name: 'Mover', spaceId: from.id, acceptRestrictedSpacePlacement: true },
  });
  const { randomUUID } = require('node:crypto');
  const moved = await expectRequest(201, '/apps/' + app.id + '/move-space', {
    method: 'POST', token: adminToken,
    body: { targetSpaceId: to.id, expectedSpaceId: from.id, moveId: randomUUID() },
  });
  assert.equal(moved.fromSpaceName, 'r6c-from');
  assert.equal(moved.toSpaceName, 'r6c-to');
  assert.equal(moved.fromSpaceStatus, 'active');
  assert.equal(moved.toSpaceStatus, 'active');
  assert.ok(moved.appStatus);
  await withSql(async (db) => {
    const rows = (await db.query(
      "SELECT details FROM space_audit_events WHERE tenant_id=$1 AND app_id=$2 AND action='app.move'",
      [admin.tenantId, app.id])).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].details.fromSpaceName, 'r6c-from');
    assert.equal(rows[0].details.toSpaceName, 'r6c-to');
    assert.equal(rows[0].details.appStatus, moved.appStatus);
  });
});
