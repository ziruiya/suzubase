const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, configureRuntime, expectRequest, login, provision, publish, request } = require('./support.cjs');

const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';

async function withSql(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function setup() {
  const admin = await provision({ isAdmin: true });
  const owner = await provision({ tenantId: admin.tenantId });
  const member = await provision({ tenantId: admin.tenantId });
  const outsider = await provision({ tenantId: admin.tenantId });
  return {
    admin, owner, member, outsider,
    adminToken: await login(admin), ownerToken: await login(owner),
    memberToken: await login(member), outsiderToken: await login(outsider),
  };
}

async function createSpace(token, name, visibility = 'members-only') {
  return expectRequest(201, '/spaces', { method: 'POST', token, body: { name, visibility } });
}

async function spaceWithApp(token, code, spaceId) {
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token, body: { code, name: 'App ' + code, ...(spaceId && { spaceId, acceptRestrictedSpacePlacement: true }) },
  });
  const field = await addField(token, app.id, 'title', 'text');
  if (!spaceId) {
    // CORE-B1: spaceless apps now start shared; this suite pins the
    // restricted app-ACL baseline, so remove the creation preset.
    await expectRequest(200, '/apps/' + app.id + '/draft/acl', {
      method: 'PUT', token, body: { app: [], record: [], field: [] },
    });
  }
  await publish(token, app.id);
  const record = await expectRequest(201, '/apps/' + app.id + '/records', {
    method: 'POST', token, body: { data: { [field.fieldId]: 'secret-' + code } },
  });
  return { app, field, record };
}

/** App-layer ACL: grant view at app + record level (space layer stays the variable under test). */
async function grantView(token, appId, userIds) {
  const app = userIds.map((id) => ({ action: 'view', subject: { kind: 'user', id } }));
  const record = userIds.map((id) => ({ action: 'view', subject: { kind: 'user', id }, conditions: [] }));
  await expectRequest(200, '/apps/' + appId + '/draft/acl', {
    method: 'PUT', token, body: { app, record, field: [] },
  });
  await publish(token, appId);
}

async function addMember(token, spaceId, subjectKind, subjectId, role = 'member', extra = {}) {
  return expectRequest(201, '/spaces/' + spaceId + '/members', {
    method: 'POST', token, body: { subjectKind, subjectId, role, ...extra },
  });
}

async function removeMember(token, spaceId, kind, subjectId) {
  return expectRequest(200, '/spaces/' + spaceId + '/members/' + kind + '/' + subjectId, {
    method: 'DELETE', token,
  });
}

test('R3-1 NULL-space apps keep legacy ACL behavior exactly', async () => {
  const ctx = await setup();
  const { app, record } = await spaceWithApp(ctx.ownerToken, 'r3-legacy');
  // Creator and tenant admin read as before; a plain tenant member without an
  // app ACL grant is denied exactly as before R3.
  await expectRequest(200, '/apps/' + app.id + '/records', { token: ctx.ownerToken });
  await expectRequest(200, '/apps/' + app.id + '/records', { token: ctx.adminToken });
  await expectRequest(404, '/apps/' + app.id + '/records', { token: ctx.outsiderToken });
  // With an app ACL grant the same outsider reads fine: the NULL space adds no barrier.
  await grantView(ctx.ownerToken, app.id, [ctx.outsider.userId]);
  const records = await expectRequest(200, '/apps/' + app.id + '/records', { token: ctx.outsiderToken });
  assert.ok(records.items.some((item) => item.id === record.id));
});

test('R3-2 members-only boundary denies every entry point for non-members', async () => {
  const ctx = await setup();
  const space = await createSpace(ctx.ownerToken, 'R3 Vault');
  const { app, field, record } = await spaceWithApp(ctx.ownerToken, 'r3-vault', space.id);
  await grantView(ctx.ownerToken, app.id, [ctx.outsider.userId, ctx.member.userId]);
  const base = '/apps/' + app.id;
  const denied = ctx.outsiderToken;

  const list = await expectRequest(200, '/apps', { token: denied });
  assert.ok(!list.some((item) => item.id === app.id), 'app hidden from portal list');
  const spaceList = await expectRequest(200, '/spaces', { token: denied });
  assert.ok(!spaceList.some((item) => item.id === space.id), 'members-only space itself is hidden');
  await expectRequest(404, base, { token: denied });
  await expectRequest(404, base + '/records', { token: denied });
  await expectRequest(404, base + '/records/' + record.id, { token: denied });
  await expectRequest(404, base + '/records', { method: 'POST', token: denied, body: { data: {} } });
  await expectRequest(404, base + '/records/search?' + new URLSearchParams({ field: field.fieldId, query: 'secret', mode: 'prefix' }), { token: denied });
  await expectRequest(404, base + '/aggregates/query', {
    method: 'POST', token: denied, body: { spec: { groupBy: [], measures: [{ kind: 'count' }] } },
  });
  await expectRequest(404, base + '/records/' + record.id + '/comments', { token: denied });
  await expectRequest(404, base + '/tokens', { token: denied });
  await expectRequest(404, base + '/files/' + randomUUID(), { token: denied });
  await expectRequest(404, base + '/automation/summary', { token: denied });
  const inbox = await expectRequest(200, '/work-inbox', { token: denied });
  assert.ok(!(inbox.pending ?? []).some((task) => task.appId === app.id), 'work inbox hides space tasks');
  // The space itself is indistinguishable from nonexistent.
  await expectRequest(404, '/spaces/' + space.id, { token: denied });

  // The owner uploaded a cover; non-members cannot fetch it either.
  await expectRequest(201, '/spaces/' + space.id + '/cover', {
    method: 'POST', token: ctx.ownerToken, body: { contentType: 'image/png', dataBase64: PNG_1PX },
  });
  await expectRequest(404, '/spaces/' + space.id + '/cover', { token: denied });

  // After being added, the same user passes every gate.
  await addMember(ctx.ownerToken, space.id, 'user', ctx.outsider.userId);
  const records = await expectRequest(200, base + '/records', { token: denied });
  assert.ok(records.items.some((item) => item.id === record.id));
  const detail = await expectRequest(200, '/spaces/' + space.id, { token: denied });
  assert.equal(detail.access.canEnter, true);
  assert.ok(detail.apps.some((item) => item.id === app.id));
  assert.ok(detail.topics.length >= 1);
  // Plain members cannot manage space metadata (hidden as 404).
  await expectRequest(404, '/spaces/' + space.id, {
    method: 'PATCH', token: denied, body: { name: 'Hijacked' },
  });
});

test('R3-3 API tokens follow the issuing user space boundary', async () => {
  const ctx = await setup();
  const space = await createSpace(ctx.ownerToken, 'R3 Token Space');
  await addMember(ctx.ownerToken, space.id, 'user', ctx.member.userId);
  const { app, record } = await spaceWithApp(ctx.memberToken, 'r3-tokenapp', space.id);
  const issued = await expectRequest(201, '/apps/' + app.id + '/tokens', {
    method: 'POST', token: ctx.memberToken, body: { label: 'member token', actions: ['view'] },
  });
  const viaToken = await expectRequest(200, '/apps/' + app.id + '/records', { token: issued.token });
  assert.ok(viaToken.items.some((item) => item.id === record.id));

  // Removing the issuer from the space kills the token path too.
  await removeMember(ctx.ownerToken, space.id, 'user', ctx.member.userId);
  await expectRequest(404, '/apps/' + app.id + '/records', { token: issued.token });
  await expectRequest(404, '/apps/' + app.id + '/records', { token: ctx.memberToken });
});

test('R3-4 organization and group subjects, descendant toggle', async () => {
  const ctx = await setup();
  const space = await createSpace(ctx.ownerToken, 'R3 Org Space');
  const { app, record } = await spaceWithApp(ctx.ownerToken, 'r3-orgapp', space.id);
  await grantView(ctx.ownerToken, app.id, [ctx.member.userId]);
  const parentOrg = randomUUID();
  const childOrg = randomUUID();
  const groupId = randomUUID();
  await withSql(async (client) => {
    await client.query('INSERT INTO organizations (tenant_id, id, name) VALUES ($1,$2,$3)', [ctx.owner.tenantId, parentOrg, 'Parent']);
    await client.query('INSERT INTO organizations (tenant_id, id, name, parent_id) VALUES ($1,$2,$3,$4)', [ctx.owner.tenantId, childOrg, 'Child', parentOrg]);
    await client.query('UPDATE tenant_members SET organization_id=$1 WHERE tenant_id=$2 AND user_id=$3', [childOrg, ctx.owner.tenantId, ctx.member.userId]);
    await client.query('INSERT INTO member_groups (tenant_id, id, name) VALUES ($1,$2,$3)', [ctx.owner.tenantId, groupId, 'Field team']);
    await client.query('INSERT INTO group_members (tenant_id, group_id, user_id) VALUES ($1,$2,$3)', [ctx.owner.tenantId, groupId, ctx.member.userId]);
  });
  await addMember(ctx.ownerToken, space.id, 'organization', parentOrg, 'member', { includeDescendants: false });
  await expectRequest(404, '/apps/' + app.id + '/records', { token: ctx.memberToken });
  await removeMember(ctx.ownerToken, space.id, 'organization', parentOrg);
  await addMember(ctx.ownerToken, space.id, 'organization', parentOrg, 'member', { includeDescendants: true });
  const viaOrg = await expectRequest(200, '/apps/' + app.id + '/records', { token: ctx.memberToken });
  assert.ok(viaOrg.items.some((item) => item.id === record.id), 'descendant expansion grants access');

  // Group subject alone also grants.
  await removeMember(ctx.ownerToken, space.id, 'organization', parentOrg);
  await expectRequest(404, '/apps/' + app.id + '/records', { token: ctx.memberToken });
  await addMember(ctx.ownerToken, space.id, 'group', groupId);
  const viaGroup = await expectRequest(200, '/apps/' + app.id + '/records', { token: ctx.memberToken });
  assert.ok(viaGroup.items.some((item) => item.id === record.id), 'group subject grants access');
});

test('R3-5 tenant admin elevation is explicit, notified and revocable', async () => {
  const ctx = await setup();
  const space = await createSpace(ctx.ownerToken, 'R3 Admin Space');
  const { app, record } = await spaceWithApp(ctx.ownerToken, 'r3-adminapp', space.id);
  await expectRequest(404, '/apps/' + app.id + '/records', { token: ctx.adminToken });
  const elevated = await expectRequest(201, '/spaces/' + space.id + '/elevate', { method: 'POST', token: ctx.adminToken });
  assert.equal(elevated.elevated, true);
  const records = await expectRequest(200, '/apps/' + app.id + '/records', { token: ctx.adminToken });
  assert.ok(records.items.some((item) => item.id === record.id));
  await withSql(async (client) => {
    const notification = await client.query(
      `SELECT count(*)::int AS n FROM notifications WHERE tenant_id=$1 AND user_id=$2 AND source_type='SPACE' AND event_type='SPACE_ELEVATION'`,
      [ctx.owner.tenantId, ctx.owner.userId]);
    assert.ok(notification.rows[0].n >= 1, 'space admins were notified of the elevation');
    const audit = await client.query(
      `SELECT count(*)::int AS n FROM space_audit_events WHERE tenant_id=$1 AND space_id=$2 AND action='space.elevate'`,
      [ctx.owner.tenantId, space.id]);
    assert.ok(audit.rows[0].n >= 1, 'elevation is audited');
    const memberRow = await client.query(
      `SELECT role FROM space_members WHERE tenant_id=$1 AND space_id=$2 AND subject_kind='user' AND subject_id=$3`,
      [ctx.owner.tenantId, space.id, ctx.admin.userId]);
    assert.equal(memberRow.rows[0].role, 'member');
  });
  await expectRequest(200, '/spaces/' + space.id + '/elevate', { method: 'DELETE', token: ctx.adminToken });
  await expectRequest(404, '/apps/' + app.id + '/records', { token: ctx.adminToken });
});

test('R3-6 deletion lifecycle: hide, restore, purge blocked by apps, disposal move', async () => {
  const ctx = await setup();
  const space = await createSpace(ctx.ownerToken, 'R3 Doomed');
  const { app } = await spaceWithApp(ctx.ownerToken, 'r3-doomed', space.id);
  await expectRequest(200, '/spaces/' + space.id, { method: 'DELETE', token: ctx.ownerToken });
  await expectRequest(404, '/apps/' + app.id + '/records', { token: ctx.ownerToken });
  await expectRequest(404, '/apps/' + app.id + '/records', { token: ctx.adminToken });
  const deleted = await expectRequest(200, '/admin/deleted-spaces', { token: ctx.adminToken });
  const entry = deleted.find((item) => item.id === space.id);
  assert.ok(entry && entry.restorable, 'deleted space listed with an open restore window');
  const blocked = await request('/spaces/' + space.id + '/purge', { method: 'POST', token: ctx.adminToken, body: {} });
  assert.equal(blocked.status, 409);
  assert.ok(Array.isArray(blocked.body.apps) && blocked.body.apps.length >= 1, 'purge lists the blocking apps');
  // Tenant-admin disposal path moves the app out of the deleted space.
  const moved = await expectRequest(201, '/apps/' + app.id + '/move-space', {
    method: 'POST', token: ctx.adminToken,
    body: { targetSpaceId: null, expectedSpaceId: space.id, moveId: randomUUID() },
  });
  assert.equal(moved.replayed, false);
  await expectRequest(200, '/apps/' + app.id + '/records', { token: ctx.ownerToken });
  await expectRequest(201, '/spaces/' + space.id + '/purge', { method: 'POST', token: ctx.adminToken });
  const after = await expectRequest(200, '/admin/deleted-spaces', { token: ctx.adminToken });
  assert.ok(!after.some((item) => item.id === space.id));

  // Restore path.
  const space2 = await createSpace(ctx.ownerToken, 'R3 Phoenix');
  const fixture2 = await spaceWithApp(ctx.ownerToken, 'r3-phoenix', space2.id);
  await expectRequest(200, '/spaces/' + space2.id, { method: 'DELETE', token: ctx.ownerToken });
  await expectRequest(404, '/apps/' + fixture2.app.id + '/records', { token: ctx.ownerToken });
  await expectRequest(201, '/spaces/' + space2.id + '/restore', { method: 'POST', token: ctx.adminToken });
  const restored = await expectRequest(200, '/apps/' + fixture2.app.id + '/records', { token: ctx.ownerToken });
  assert.ok(restored.items.some((item) => item.id === fixture2.record.id));
});

test('R3-7 move precheck, optimistic lock, idempotent replay, audit', async () => {
  const ctx = await setup();
  const source = await createSpace(ctx.ownerToken, 'R3 Source', 'public');
  const target = await createSpace(ctx.ownerToken, 'R3 Target');
  await addMember(ctx.ownerToken, target.id, 'user', ctx.member.userId);
  const { app, record } = await spaceWithApp(ctx.ownerToken, 'r3-mover', source.id);
  await grantView(ctx.ownerToken, app.id, [ctx.outsider.userId, ctx.member.userId]);
  // Before the move both granted users read through the public source space.
  await expectRequest(200, '/apps/' + app.id + '/records', { token: ctx.outsiderToken });
  const precheck = await expectRequest(201, '/apps/' + app.id + '/move-space/precheck', {
    method: 'POST', token: ctx.ownerToken, body: { targetSpaceId: target.id },
  });
  assert.equal(precheck.appId, app.id);
  assert.equal(precheck.fromSpaceId, source.id);
  assert.ok(precheck.aclImpact.boundaryLosing >= 1, 'precheck counts users losing entry (the outsider)');
  assert.ok(Array.isArray(precheck.apiTokenIssuers) && Array.isArray(precheck.inboundReferences));
  const stale = await request('/apps/' + app.id + '/move-space', {
    method: 'POST', token: ctx.ownerToken,
    body: { targetSpaceId: target.id, expectedSpaceId: target.id, moveId: randomUUID() },
  });
  assert.equal(stale.status, 409);
  const moveId = randomUUID();
  const moved = await expectRequest(201, '/apps/' + app.id + '/move-space', {
    method: 'POST', token: ctx.ownerToken,
    body: { targetSpaceId: target.id, expectedSpaceId: source.id, moveId },
  });
  assert.equal(moved.replayed, false);
  const replay = await expectRequest(201, '/apps/' + app.id + '/move-space', {
    method: 'POST', token: ctx.ownerToken,
    body: { targetSpaceId: target.id, expectedSpaceId: source.id, moveId },
  });
  assert.equal(replay.replayed, true);
  // The outsider lost the app; the target member keeps it.
  await expectRequest(404, '/apps/' + app.id + '/records', { token: ctx.outsiderToken });
  const kept = await expectRequest(200, '/apps/' + app.id + '/records', { token: ctx.memberToken });
  assert.ok(kept.items.some((item) => item.id === record.id));
  await withSql(async (client) => {
    const audit = await client.query(
      `SELECT count(*)::int AS n FROM space_audit_events WHERE tenant_id=$1 AND app_id=$2 AND action='app.move'`,
      [ctx.owner.tenantId, app.id]);
    assert.equal(audit.rows[0].n, 1, 'exactly one move audit row (replay does not duplicate)');
  });
});

test('R3-8 automation authorization latch and resume on re-grant', async () => {
  configureRuntime();
  const { AppSchemaService } = require('../../../apps/api/dist/app-schema.js');
  const { AuthorizationService } = require('../../../apps/api/dist/authorization.js');
  const { AutomationService } = require('../../../apps/api/dist/automation.js');
  const ctx = await setup();
  const space = await createSpace(ctx.ownerToken, 'R3 Auto Space');
  await addMember(ctx.ownerToken, space.id, 'user', ctx.member.userId);
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token: ctx.memberToken, body: { code: 'r3-auto', name: 'Auto', spaceId: space.id, acceptRestrictedSpacePlacement: true },
  });
  const status = await addField(ctx.memberToken, app.id, 'r3_status', 'text');
  await publish(ctx.memberToken, app.id);
  const base = '/apps/' + app.id;
  const write = (path, body, method = 'POST', code = 201) =>
    expectRequest(code, base + path, { token: ctx.memberToken, body, method });
  const config = {
    schemaVersion: 1,
    trigger: { eventType: 'record.created' },
    conditions: { eventSnapshot: { operator: 'and', groups: [] }, currentState: { operator: 'and', groups: [] } },
    actions: [{ actionId: randomUUID(), type: 'UPDATE_FIELDS', updates: [{ fieldId: status.fieldId, mode: 'set', value: 'triaged' }] }],
  };
  const saved = await write('/automation/rules', { name: 'Latch rule', config });
  const version = saved.version.version;
  const fullGrant = {
    version, sourceAppId: app.id, readableFieldIds: [status.fieldId],
    targetAppIds: [], writableFieldIds: [status.fieldId], allowedOperations: ['UPDATE_FIELDS'],
  };
  await write('/automation/rules/' + saved.rule.id + '/grants', fullGrant);
  await write('/automation/rules/' + saved.rule.id + '/preflight', { version });
  await write('/automation/rules/' + saved.rule.id + '/publish', { version });
  await write('/automation/rules/' + saved.rule.id + '/enable', { enabled: true });
  // Mirrors the proven P3-B pattern: publish under a covering grant, then
  // narrow the grant (operation no longer covered). Grant approval does not
  // re-run preflight, so the runtime recheck is what refuses — exactly the
  // signal the latch consumes.
  const grantId = await withSql(async (client) => {
    const rows = await client.query(
      'SELECT id FROM automation_grants WHERE tenant_id=$1 AND rule_id=$2', [ctx.member.tenantId, saved.rule.id]);
    return rows.rows[0].id;
  });
  await write('/automation/rules/' + saved.rule.id + '/grants/' + grantId + '/revoke', undefined);
  await write('/automation/rules/' + saved.rule.id + '/grants', { ...fullGrant, allowedOperations: ['NOTIFY'] });

  const { NotificationPlanner } = require('../../../apps/api/dist/notification-planner.js');
  const { RecordQueryService } = require('../../../apps/api/dist/record-query.js');
  const { FileService } = require('../../../apps/api/dist/files.js');
  const { RecordService } = require('../../../apps/api/dist/records.js');
  const { WorkflowRuntimeService } = require('../../../apps/api/dist/workflow-runtime.js');
  const { FeatureGateService } = require('../../../apps/api/dist/feature-gates.js');
  const { ExternalDataService } = require('../../../apps/api/dist/external-apps.js');
  const authorization = new AuthorizationService();
  const schema = new AppSchemaService(authorization, new FeatureGateService());
  const planner = new NotificationPlanner(schema, authorization);
  const externalData = new ExternalDataService(schema, authorization);
  const records = new RecordService(schema, authorization,
    new RecordQueryService(schema, authorization, externalData), new FileService(schema, authorization), planner, externalData, new FeatureGateService());
  const workflows = new WorkflowRuntimeService(schema, authorization, planner);
  const engine = new AutomationService(schema, authorization, records, workflows);
  const context = { tenantId: ctx.member.tenantId, userId: ctx.member.userId };
  await write('/records', { data: { [status.fieldId]: 'draft' } });
  await engine.processOutbox(context);
  await withSql(async (client) => {
    const runs = await client.query(
      `SELECT status FROM automation_runs WHERE tenant_id=$1 AND rule_id=$2`, [ctx.member.tenantId, saved.rule.id]);
    assert.deepEqual(runs.rows.map((row) => row.status), ['SKIPPED_UNAUTHORIZED']);
    const rule = await client.query(
      `SELECT auth_paused_at FROM automation_rules WHERE tenant_id=$1 AND id=$2`, [ctx.member.tenantId, saved.rule.id]);
    assert.ok(rule.rows[0].auth_paused_at, 'rule latched after first unauthorized execution');
  });
  const summary = await expectRequest(200, base + '/automation/summary', { token: ctx.memberToken });
  assert.ok(summary.rules[0].authPausedAt, 'summary surfaces the pause');

  // Latched: further events produce no new runs.
  await write('/records', { data: { [status.fieldId]: 'draft' } });
  await engine.processOutbox(context);
  await withSql(async (client) => {
    const runs = await client.query(
      `SELECT count(*)::int AS n FROM automation_runs WHERE tenant_id=$1 AND rule_id=$2`, [ctx.member.tenantId, saved.rule.id]);
    assert.equal(runs.rows[0].n, 1, 'latched rule stays silent');
  });

  // Re-granting with real coverage clears the latch and execution resumes.
  const narrowGrantId = await withSql(async (client) => {
    const rows = await client.query(
      'SELECT id FROM automation_grants WHERE tenant_id=$1 AND rule_id=$2 AND revoked_at IS NULL', [ctx.member.tenantId, saved.rule.id]);
    return rows.rows[0].id;
  });
  await write('/automation/rules/' + saved.rule.id + '/grants/' + narrowGrantId + '/revoke', undefined);
  await write('/automation/rules/' + saved.rule.id + '/grants', fullGrant);
  await withSql(async (client) => {
    const rule = await client.query(
      `SELECT auth_paused_at FROM automation_rules WHERE tenant_id=$1 AND id=$2`, [ctx.member.tenantId, saved.rule.id]);
    assert.equal(rule.rows[0].auth_paused_at, null, 're-grant clears the latch');
    const resumed = await client.query(
      `SELECT count(*)::int AS n FROM automation_audit_events WHERE tenant_id=$1 AND rule_id=$2 AND action='AUTHORIZATION_RESUMED'`,
      [ctx.member.tenantId, saved.rule.id]);
    assert.ok(resumed.rows[0].n >= 1);
  });
  const third = await write('/records', { data: { [status.fieldId]: 'draft' } });
  await engine.processOutbox(context);
  await withSql(async (client) => {
    const runs = await client.query(
      `SELECT status FROM automation_runs WHERE tenant_id=$1 AND rule_id=$2 ORDER BY started_at`, [ctx.member.tenantId, saved.rule.id]);
    assert.deepEqual(runs.rows.map((row) => row.status), ['SKIPPED_UNAUTHORIZED', 'SUCCEEDED'],
      'execution resumed after reauthorization');
  });
  const after = await expectRequest(200, base + '/records/' + third.id, { token: ctx.memberToken });
  assert.equal(after.data[status.fieldId], 'triaged', 'the resumed rule actually writes again');
});

test('R3-9 topics, reactions, notify and cover', async () => {
  const ctx = await setup();
  const space = await createSpace(ctx.ownerToken, 'R3 Lounge');
  await addMember(ctx.ownerToken, space.id, 'user', ctx.member.userId);
  const detail = await expectRequest(200, '/spaces/' + space.id, { token: ctx.ownerToken });
  const topic = detail.topics[0];
  const post = await expectRequest(201, '/spaces/' + space.id + '/topics/' + topic.id + '/posts', {
    method: 'POST', token: ctx.ownerToken, body: { body: '<p>Hello team</p>' },
  });
  assert.match(post.body, /Hello team/);
  await expectRequest(404, '/spaces/' + space.id + '/topics/' + topic.id + '/posts', {
    method: 'POST', token: ctx.outsiderToken, body: { body: '<p>intruder</p>' },
  });
  const reacted = await expectRequest(201, '/spaces/' + space.id + '/topics/' + topic.id + '/posts/' + post.id + '/reactions', {
    method: 'POST', token: ctx.memberToken, body: { emoji: '👍' },
  });
  assert.deepEqual(reacted, { reacted: true });
  const listed = await expectRequest(200, '/spaces/' + space.id + '/topics/' + topic.id + '/posts', { token: ctx.memberToken });
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0].reactions, [{ userId: ctx.member.userId, emoji: '👍', mine: true }]);
  const unreacted = await expectRequest(201, '/spaces/' + space.id + '/topics/' + topic.id + '/posts/' + post.id + '/reactions', {
    method: 'POST', token: ctx.memberToken, body: { emoji: '👍' },
  });
  assert.deepEqual(unreacted, { reacted: false });
  const notified = await expectRequest(201, '/spaces/' + space.id + '/topics/' + topic.id + '/notify', {
    method: 'POST', token: ctx.ownerToken, body: { userIds: [ctx.member.userId] },
  });
  assert.deepEqual(notified, { notified: 1 });
  await withSql(async (client) => {
    const rows = await client.query(
      `SELECT count(*)::int AS n FROM notifications WHERE tenant_id=$1 AND user_id=$2 AND source_type='SPACE' AND event_type='SPACE_TOPIC_NOTIFY'`,
      [ctx.owner.tenantId, ctx.member.userId]);
    assert.ok(rows.rows[0].n >= 1, 'space notification delivered');
  });
  await expectRequest(201, '/spaces/' + space.id + '/cover', {
    method: 'POST', token: ctx.ownerToken, body: { contentType: 'image/png', dataBase64: PNG_1PX },
  });
  const apiUrl = process.env.TEST_API_URL ?? 'http://api:3000';
  const cover = await fetch(new URL('/spaces/' + space.id + '/cover', apiUrl), {
    headers: { Authorization: 'Bearer ' + ctx.memberToken },
  });
  assert.equal(cover.status, 200);
  assert.match(cover.headers.get('content-type') ?? '', /image\/png/);
  const deniedCover = await fetch(new URL('/spaces/' + space.id + '/cover', apiUrl), {
    headers: { Authorization: 'Bearer ' + ctx.outsiderToken },
  });
  assert.equal(deniedCover.status, 404);
});

test('R3-10 public space entry and membership rules', async () => {
  const ctx = await setup();
  const pub = await createSpace(ctx.ownerToken, 'R3 Plaza', 'public');
  const { app, record } = await spaceWithApp(ctx.ownerToken, 'r3-plaza', pub.id);
  await grantView(ctx.ownerToken, app.id, [ctx.outsider.userId]);
  const records = await expectRequest(200, '/apps/' + app.id + '/records', { token: ctx.outsiderToken });
  assert.ok(records.items.some((item) => item.id === record.id), 'public space adds no barrier beyond the app ACL');
  const joined = await expectRequest(201, '/spaces/' + pub.id + '/join', { method: 'POST', token: ctx.outsiderToken });
  assert.deepEqual(joined, { joined: true });
  const left = await expectRequest(201, '/spaces/' + pub.id + '/leave', { method: 'POST', token: ctx.outsiderToken });
  assert.deepEqual(left, { left: true });

  const priv = await createSpace(ctx.ownerToken, 'R3 Private Club');
  const joinDenied = await request('/spaces/' + priv.id + '/join', { method: 'POST', token: ctx.outsiderToken, body: {} });
  assert.equal(joinDenied.status, 403, 'members-only spaces cannot be self-joined');
  const leaveLastAdmin = await request('/spaces/' + priv.id + '/leave', { method: 'POST', token: ctx.ownerToken, body: {} });
  assert.equal(leaveLastAdmin.status, 409, 'the last space admin cannot leave');
});

function buildEngine() {
  const { AppSchemaService } = require('../../../apps/api/dist/app-schema.js');
  const { AuthorizationService } = require('../../../apps/api/dist/authorization.js');
  const { AutomationService } = require('../../../apps/api/dist/automation.js');
  const { NotificationPlanner } = require('../../../apps/api/dist/notification-planner.js');
  const { RecordQueryService } = require('../../../apps/api/dist/record-query.js');
  const { FileService } = require('../../../apps/api/dist/files.js');
  const { RecordService } = require('../../../apps/api/dist/records.js');
  const { WorkflowRuntimeService } = require('../../../apps/api/dist/workflow-runtime.js');
  const { FeatureGateService } = require('../../../apps/api/dist/feature-gates.js');
  const { ExternalDataService } = require('../../../apps/api/dist/external-apps.js');
  const authorization = new AuthorizationService();
  const schema = new AppSchemaService(authorization, new FeatureGateService());
  const planner = new NotificationPlanner(schema, authorization);
  const externalData = new ExternalDataService(schema, authorization);
  const records = new RecordService(schema, authorization,
    new RecordQueryService(schema, authorization, externalData), new FileService(schema, authorization), planner, externalData, new FeatureGateService());
  const workflows = new WorkflowRuntimeService(schema, authorization, planner);
  return new AutomationService(schema, authorization, records, workflows);
}

const emptyConditions = { eventSnapshot: { operator: 'and', groups: [] }, currentState: { operator: 'and', groups: [] } };

test('R3-12 move gate: app manage alone cannot move across a space boundary (GPT P0-01)', async () => {
  configureRuntime();
  const ctx = await setup();
  const source = await createSpace(ctx.ownerToken, 'R3 Move Source');
  const target = await createSpace(ctx.ownerToken, 'R3 Move Target');
  await addMember(ctx.ownerToken, source.id, 'user', ctx.member.userId);
  await addMember(ctx.ownerToken, source.id, 'user', ctx.outsider.userId);
  await addMember(ctx.ownerToken, target.id, 'user', ctx.member.userId, 'admin');
  // The member creates the app inside the source space: app manage via
  // creator, but only a plain space member.
  const { app } = await spaceWithApp(ctx.memberToken, 'r3-move-gate', source.id);
  const deniedPrecheck = await request('/apps/' + app.id + '/move-space/precheck', {
    method: 'POST', token: ctx.memberToken, body: { targetSpaceId: target.id },
  });
  assert.equal(deniedPrecheck.status, 404, 'plain member cannot even precheck a move out');
  const deniedMove = await request('/apps/' + app.id + '/move-space', {
    method: 'POST', token: ctx.memberToken,
    body: { targetSpaceId: null, expectedSpaceId: source.id, moveId: randomUUID() },
  });
  assert.equal(deniedMove.status, 404, 'plain member cannot move the app to tenant level');
  // Promote to source-space admin: the same move now succeeds.
  await expectRequest(200, '/spaces/' + source.id + '/members/user/' + ctx.member.userId, {
    method: 'DELETE', token: ctx.ownerToken,
  });
  await addMember(ctx.ownerToken, source.id, 'user', ctx.member.userId, 'admin');
  const moveId = randomUUID();
  const moved = await expectRequest(201, '/apps/' + app.id + '/move-space', {
    method: 'POST', token: ctx.memberToken,
    body: { targetSpaceId: target.id, expectedSpaceId: source.id, moveId },
  });
  assert.equal(moved.replayed, false);
  assert.equal(moved.boundaryLosing, 1, 'executed move summary counts boundary losers (the outsider)');
  assert.equal(moved.boundaryGaining, 0);
  // Demote in the app's CURRENT space (the target): replaying the same
  // moveId must NOT bypass re-authorization -- the gate runs before the
  // idempotency lookup.
  await expectRequest(200, '/spaces/' + target.id + '/members/user/' + ctx.member.userId, {
    method: 'DELETE', token: ctx.ownerToken,
  });
  await addMember(ctx.ownerToken, target.id, 'user', ctx.member.userId);
  const replay = await request('/apps/' + app.id + '/move-space', {
    method: 'POST', token: ctx.memberToken,
    body: { targetSpaceId: target.id, expectedSpaceId: source.id, moveId },
  });
  assert.equal(replay.status, 404, 'idempotent replay still passes the authorization gate first');
});

test('R3-13 automation notifications honor the recipient boundary (GPT P0-02)', async () => {
  configureRuntime();
  const ctx = await setup();
  const blind = await provision({ tenantId: ctx.admin.tenantId });
  const blindToken = await login(blind);
  const space = await createSpace(ctx.ownerToken, 'R3 Notify Space');
  await addMember(ctx.ownerToken, space.id, 'user', ctx.member.userId);
  await addMember(ctx.ownerToken, space.id, 'user', blind.userId);
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token: ctx.ownerToken, body: { code: 'r3-notify', name: 'Notify', spaceId: space.id, acceptRestrictedSpacePlacement: true },
  });
  const name = await addField(ctx.ownerToken, app.id, 'case_name', 'text');
  const secret = await addField(ctx.ownerToken, app.id, 'case_secret', 'text');
  await publish(ctx.ownerToken, app.id);
  const base = '/apps/' + app.id;
  // App + record view for member and blind; the secret field is viewable
  // only by member (and the owner), so blind is field-level blind to it.
  await expectRequest(200, base + '/draft/acl', {
    method: 'PUT', token: ctx.ownerToken,
    body: {
      app: [ctx.member.userId, blind.userId].map((id) => ({ action: 'view', subject: { kind: 'user', id } })),
      record: [ctx.member.userId, blind.userId, ctx.owner.userId].map((id) => ({ action: 'view', subject: { kind: 'user', id }, conditions: [] })),
      field: [ctx.member.userId, ctx.owner.userId].map((id) => ({
        fieldId: secret.fieldId, action: 'view', subject: { kind: 'user', id },
      })),
    },
  });
  await publish(ctx.ownerToken, app.id);
  const config = {
    schemaVersion: 1,
    trigger: { eventType: 'record.created' },
    conditions: emptyConditions,
    actions: [{
      actionId: randomUUID(), type: 'NOTIFY',
      notify: {
        recipientUserIds: [ctx.member.userId, blind.userId, ctx.outsider.userId],
        title: 'Case {{' + name.fieldId + '}}', body: 'secret is {{' + secret.fieldId + '}}',
      },
    }],
  };
  const saved = await expectRequest(201, base + '/automation/rules', {
    method: 'POST', token: ctx.ownerToken, body: { name: 'Notify rule', config },
  });
  const version = saved.version.version;
  const grant = {
    version, sourceAppId: app.id, readableFieldIds: [name.fieldId, secret.fieldId],
    targetAppIds: [], writableFieldIds: [], allowedOperations: ['NOTIFY'],
  };
  await expectRequest(201, base + '/automation/rules/' + saved.rule.id + '/grants', {
    method: 'POST', token: ctx.ownerToken, body: grant,
  });
  await expectRequest(201, base + '/automation/rules/' + saved.rule.id + '/publish', {
    method: 'POST', token: ctx.ownerToken, body: { version },
  });
  await expectRequest(201, base + '/automation/rules/' + saved.rule.id + '/enable', {
    method: 'POST', token: ctx.ownerToken, body: { enabled: true },
  });
  await expectRequest(201, base + '/records', {
    method: 'POST', token: ctx.ownerToken,
    body: { data: { [name.fieldId]: 'Alpha', [secret.fieldId]: 'TOPSECRET' } },
  });
  const engine = buildEngine();
  await engine.processOutbox({ tenantId: ctx.owner.tenantId, userId: ctx.owner.userId });
  const delivered = await withSql(async (client) => {
    const rows = await client.query(
      'SELECT user_id, title, body FROM notifications WHERE tenant_id=$1 AND app_id=$2',
      [ctx.owner.tenantId, app.id]);
    return rows.rows;
  });
  assert.equal(delivered.length, 1, 'only the fully-authorized recipient is delivered');
  assert.equal(delivered[0].user_id, ctx.member.userId);
  assert.equal(delivered[0].title, 'Case Alpha');
  assert.equal(delivered[0].body, 'secret is TOPSECRET');
  // Read path: visible with content while a member...
  const listed = await expectRequest(200, '/notifications', { token: ctx.memberToken });
  const item = listed.items.find((entry) => entry.appId === app.id);
  assert.ok(item, 'notification listed for the member');
  assert.equal(item.title, 'Case Alpha');
  // ...masked after removal from the space, and open() refuses.
  await expectRequest(200, '/spaces/' + space.id + '/members/user/' + ctx.member.userId, {
    method: 'DELETE', token: ctx.ownerToken,
  });
  const masked = await expectRequest(200, '/notifications', { token: ctx.memberToken });
  const maskedItem = masked.items.find((entry) => entry.id === item.id);
  assert.ok(maskedItem, 'notification row still listed after removal');
  assert.equal(maskedItem.title, 'Notification');
  assert.equal(maskedItem.body, '');
  const opened = await request('/notifications/' + item.id + '/open', { method: 'POST', token: ctx.memberToken });
  assert.equal(opened.status, 404, 'open refuses after the recipient lost space access');
  void blindToken;
});

test('R3-14 authorization latch is consistent across cadence and date-relative triggers (GPT P1-01)', async () => {
  configureRuntime();
  const ctx = await setup();
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token: ctx.ownerToken, body: { code: 'r3-latch', name: 'Latch' },
  });
  const name = await addField(ctx.ownerToken, app.id, 'latch_name', 'text');
  const wish = await addField(ctx.ownerToken, app.id, 'wish_date', 'date');
  await publish(ctx.ownerToken, app.id);
  const base = '/apps/' + app.id;
  const makeRule = async (ruleName, trigger, readableFieldIds) => {
    const config = {
      schemaVersion: 1, trigger, conditions: emptyConditions,
      actions: [{
        actionId: randomUUID(), type: 'NOTIFY',
        notify: { recipientUserIds: [ctx.owner.userId], title: 'tick', body: 'tick' },
      }],
    };
    const saved = await expectRequest(201, base + '/automation/rules', {
      method: 'POST', token: ctx.ownerToken, body: { name: ruleName, config },
    });
    const version = saved.version.version;
    await expectRequest(201, base + '/automation/rules/' + saved.rule.id + '/grants', {
      method: 'POST', token: ctx.ownerToken,
      body: {
        version, sourceAppId: app.id, readableFieldIds,
        targetAppIds: [], writableFieldIds: [], allowedOperations: ['NOTIFY'],
      },
    });
    await expectRequest(201, base + '/automation/rules/' + saved.rule.id + '/publish', {
      method: 'POST', token: ctx.ownerToken, body: { version },
    });
    await expectRequest(201, base + '/automation/rules/' + saved.rule.id + '/enable', {
      method: 'POST', token: ctx.ownerToken, body: { enabled: true },
    });
    return saved.rule.id;
  };
  const cadenceRule = await makeRule('Cadence rule',
    { eventType: 'schedule.fixed', schedule: { cadence: 'daily', localTime: '09:00', timezone: 'Asia/Tokyo' } },
    [name.fieldId]);
  const dateRule = await makeRule('Date rule',
    { eventType: 'schedule.dateRelative', dateRelative: { source: 'field', fieldId: wish.fieldId, offsetDays: 0, localTime: '00:00', timezone: 'Asia/Tokyo' } },
    [name.fieldId, wish.fieldId]);
  const todayTokyo = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date());
  await expectRequest(201, base + '/records', {
    method: 'POST', token: ctx.ownerToken,
    body: { data: { [name.fieldId]: 'x', [wish.fieldId]: todayTokyo } },
  });
  const engine = buildEngine();
  const context = { tenantId: ctx.owner.tenantId, userId: ctx.owner.userId };
  await engine.processOutbox(context);
  await withSql(async (client) => {
    await client.query(
      `UPDATE automation_cadence_plans SET next_due_at = clock_timestamp() - interval '1 hour'
       WHERE tenant_id=$1 AND rule_id=$2`, [ctx.owner.tenantId, cadenceRule]);
    await client.query(
      'UPDATE automation_grants SET revoked_at = clock_timestamp() WHERE tenant_id=$1 AND rule_id = ANY($2)',
      [ctx.owner.tenantId, [cadenceRule, dateRule]]);
  });
  await engine.processSchedules(context, { now: new Date() });
  await engine.processDateRelativeSchedules(context, { now: new Date() });
  await withSql(async (client) => {
    for (const ruleId of [cadenceRule, dateRule]) {
      const rule = await client.query(
        'SELECT auth_paused_at FROM automation_rules WHERE tenant_id=$1 AND id=$2',
        [ctx.owner.tenantId, ruleId]);
      assert.ok(rule.rows[0].auth_paused_at, 'rule ' + ruleId + ' latched after grant revocation');
      const audits = await client.query(
        `SELECT count(*)::int AS count FROM automation_audit_events
         WHERE tenant_id=$1 AND rule_id=$2 AND action='AUTHORIZATION_PAUSED'`,
        [ctx.owner.tenantId, ruleId]);
      assert.ok(audits.rows[0].count >= 1, 'AUTHORIZATION_PAUSED audited for rule ' + ruleId);
    }
  });
});

test('R3-15 stored notification bodies re-check template fields at read time (GPT P0-02-R1)', async () => {
  configureRuntime();
  const ctx = await setup();
  const space = await createSpace(ctx.ownerToken, 'R3 Field Revoke Space');
  await addMember(ctx.ownerToken, space.id, 'user', ctx.member.userId);
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token: ctx.ownerToken, body: { code: 'r3-fieldrevoke', name: 'FieldRevoke', spaceId: space.id, acceptRestrictedSpacePlacement: true },
  });
  const name = await addField(ctx.ownerToken, app.id, 'case_name', 'text');
  const secret = await addField(ctx.ownerToken, app.id, 'case_secret', 'text');
  await publish(ctx.ownerToken, app.id);
  const base = '/apps/' + app.id;
  const aclWith = (fieldSubjects) => ({
    app: [{ action: 'view', subject: { kind: 'user', id: ctx.member.userId } }],
    record: [ctx.member.userId, ctx.owner.userId].map((id) => ({ action: 'view', subject: { kind: 'user', id }, conditions: [] })),
    field: fieldSubjects.map((id) => ({ fieldId: secret.fieldId, action: 'view', subject: { kind: 'user', id } })),
  });
  await expectRequest(200, base + '/draft/acl', {
    method: 'PUT', token: ctx.ownerToken, body: aclWith([ctx.member.userId, ctx.owner.userId]),
  });
  await publish(ctx.ownerToken, app.id);
  const config = {
    schemaVersion: 1,
    trigger: { eventType: 'record.created' },
    conditions: emptyConditions,
    actions: [{
      actionId: randomUUID(), type: 'NOTIFY',
      notify: {
        recipientUserIds: [ctx.member.userId],
        title: 'Case {{' + name.fieldId + '}}', body: 'secret is {{' + secret.fieldId + '}}',
      },
    }],
  };
  const saved = await expectRequest(201, base + '/automation/rules', {
    method: 'POST', token: ctx.ownerToken, body: { name: 'Field revoke rule', config },
  });
  const version = saved.version.version;
  await expectRequest(201, base + '/automation/rules/' + saved.rule.id + '/grants', {
    method: 'POST', token: ctx.ownerToken,
    body: {
      version, sourceAppId: app.id, readableFieldIds: [name.fieldId, secret.fieldId],
      targetAppIds: [], writableFieldIds: [], allowedOperations: ['NOTIFY'],
    },
  });
  await expectRequest(201, base + '/automation/rules/' + saved.rule.id + '/publish', {
    method: 'POST', token: ctx.ownerToken, body: { version },
  });
  await expectRequest(201, base + '/automation/rules/' + saved.rule.id + '/enable', {
    method: 'POST', token: ctx.ownerToken, body: { enabled: true },
  });
  await expectRequest(201, base + '/records', {
    method: 'POST', token: ctx.ownerToken,
    body: { data: { [name.fieldId]: 'Alpha', [secret.fieldId]: 'TOPSECRET' } },
  });
  const engine = buildEngine();
  await engine.processOutbox({ tenantId: ctx.owner.tenantId, userId: ctx.owner.userId });
  const listed = await expectRequest(200, '/notifications', { token: ctx.memberToken });
  const item = listed.items.find((entry) => entry.appId === app.id);
  assert.ok(item, 'notification delivered and listed');
  assert.equal(item.body, 'secret is TOPSECRET');
  // Revoke ONLY the field view (space membership, app and record view stay).
  await expectRequest(200, base + '/draft/acl', {
    method: 'PUT', token: ctx.ownerToken, body: aclWith([ctx.owner.userId]),
  });
  await publish(ctx.ownerToken, app.id);
  const masked = await expectRequest(200, '/notifications', { token: ctx.memberToken });
  const maskedItem = masked.items.find((entry) => entry.id === item.id);
  assert.ok(maskedItem, 'notification still listed after field revocation');
  assert.equal(maskedItem.title, 'Notification', 'stored title masked once a template field is revoked');
  assert.equal(maskedItem.body, '', 'stored body masked once a template field is revoked');
  const opened = await request('/notifications/' + item.id + '/open', { method: 'POST', token: ctx.memberToken });
  assert.equal(opened.status, 404, 'open refuses once a template field is revoked');
  // Policy: masking follows CURRENT authorization -- re-granting the field
  // restores display of the stored notification.
  await expectRequest(200, base + '/draft/acl', {
    method: 'PUT', token: ctx.ownerToken, body: aclWith([ctx.member.userId, ctx.owner.userId]),
  });
  await publish(ctx.ownerToken, app.id);
  const restored = await expectRequest(200, '/notifications', { token: ctx.memberToken });
  const restoredItem = restored.items.find((entry) => entry.id === item.id);
  assert.equal(restoredItem.body, 'secret is TOPSECRET', 're-grant restores display (current-authorization policy)');
});
