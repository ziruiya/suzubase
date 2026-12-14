'use strict';
// B2-B segment 4 -- X-S8 organization advance scheduling (frozen closure
// ①-⑤, contract ②). A reservation pins a baseline snapshot + tenant time
// zone, carries a structured operation set, and executes -- manually or
// through the maintenance due-scan -- atomically after a live re-check.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { expectRequest, login, provision, request } = require('./support.cjs');

async function sql(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

const unique = (prefix) => prefix + randomUUID().slice(0, 8);
const RESERVATIONS = '/tenant/organization-reservations';

async function setup() {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  return { admin, token };
}

async function makeOrg(token, name, parentId = null) {
  return expectRequest(201, '/tenant/organizations', { method: 'POST', token, body: { name, parentId } });
}

async function makeMember(admin, token, organizationId = null) {
  const member = await provision({ tenantId: admin.tenantId });
  if (organizationId) {
    await expectRequest(200, '/tenant/users/' + member.userId, { method: 'PATCH', token, body: { organizationId } });
  }
  return member;
}

async function makeGroup(token, name) {
  return expectRequest(201, '/tenant/groups', { method: 'POST', token, body: { name } });
}

async function createReservation(token) {
  return expectRequest(201, RESERVATIONS, { method: 'POST', token });
}

async function setOperations(token, id, operations, status = 200) {
  return expectRequest(status, RESERVATIONS + '/' + id + '/operations', { method: 'PUT', token, body: { operations } });
}

function futureSlot(daysAhead = 1) {
  const at = new Date(Date.now() + daysAhead * 86_400_000);
  at.setUTCMinutes(at.getUTCMinutes() < 30 ? 30 : 0, 0, 0);
  if (at.getUTCMinutes() === 0) at.setUTCHours(at.getUTCHours() + 1);
  return at.toISOString();
}

async function directory(token) {
  return expectRequest(200, '/tenant/directory', { token });
}

test('B2B-S4-01 create pins baseline + creation-time zone; one active reservation per tenant', async () => {
  const { admin, token } = await setup();
  const org = await makeOrg(token, unique('HQ '));
  const created = await createReservation(token);
  assert.equal(created.status, 'DRAFT');
  assert.equal(created.timeZone, 'Asia/Tokyo');
  assert.match(created.baselineHash, /^[a-f0-9]{64}$/);
  assert.ok(created.baseline.organizations.some((item) => item.id === org.id));
  assert.equal(created.createdBy, admin.userId);
  const second = await request(RESERVATIONS, { method: 'POST', token });
  assert.equal(second.status, 409, JSON.stringify(second.body));
  const canceled = await expectRequest(201, RESERVATIONS + '/' + created.id + '/cancel', { method: 'POST', token });
  assert.equal(canceled.status, 'CANCELED');
  const again = await createReservation(token);
  assert.equal(again.status, 'DRAFT');
});

test('B2B-S4-02 operation set validation: cycle and unknown targets rejected while DRAFT', async () => {
  const { token } = await setup();
  const a = await makeOrg(token, unique('A '));
  const b = await makeOrg(token, unique('B '));
  const reservation = await createReservation(token);
  const cyclic = await request(RESERVATIONS + '/' + reservation.id + '/operations', {
    method: 'PUT', token,
    body: { operations: [
      { op: 'moveOrganization', organizationId: a.id, parentId: b.id },
      { op: 'moveOrganization', organizationId: b.id, parentId: a.id },
    ] },
  });
  assert.equal(cyclic.status, 400, JSON.stringify(cyclic.body));
  const unknown = await request(RESERVATIONS + '/' + reservation.id + '/operations', {
    method: 'PUT', token,
    body: { operations: [{ op: 'renameOrganization', organizationId: randomUUID(), name: 'Nope' }] },
  });
  assert.equal(unknown.status, 400, JSON.stringify(unknown.body));
  const saved = await setOperations(token, reservation.id, [
    { op: 'createOrganization', ref: 'new1', name: 'New Dept', parentId: a.id },
    { op: 'renameOrganization', organizationId: b.id, name: 'B Renamed' },
  ]);
  assert.equal(saved.operations.length, 2);
});

test('B2B-S4-03 schedule pins a UTC instant (future, one month, 30-minute granularity); tenant zone change never moves it', async () => {
  const { admin, token } = await setup();
  const org = await makeOrg(token, unique('A '));
  const reservation = await createReservation(token);
  await setOperations(token, reservation.id, [{ op: 'renameOrganization', organizationId: org.id, name: 'A2' }]);
  const badGranularity = new Date(Date.now() + 2 * 86_400_000);
  badGranularity.setUTCMinutes(15, 0, 0);
  const granularity = await request(RESERVATIONS + '/' + reservation.id + '/schedule', {
    method: 'POST', token, body: { executeAt: badGranularity.toISOString() },
  });
  assert.equal(granularity.status, 400, JSON.stringify(granularity.body));
  const tooFar = new Date(Date.now() + 40 * 86_400_000);
  tooFar.setUTCMinutes(0, 0, 0);
  const far = await request(RESERVATIONS + '/' + reservation.id + '/schedule', {
    method: 'POST', token, body: { executeAt: tooFar.toISOString() },
  });
  assert.equal(far.status, 400, JSON.stringify(far.body));
  const executeAt = futureSlot(1);
  const scheduled = await expectRequest(201, RESERVATIONS + '/' + reservation.id + '/schedule', {
    method: 'POST', token, body: { executeAt },
  });
  assert.equal(scheduled.status, 'SCHEDULED');
  assert.equal(Date.parse(scheduled.executeAt), Date.parse(executeAt));
  await sql('UPDATE tenants SET time_zone = $2 WHERE id = $1', [admin.tenantId, 'America/New_York']);
  const after = await expectRequest(200, RESERVATIONS + '/' + reservation.id, { token });
  assert.equal(Date.parse(after.executeAt), Date.parse(executeAt));
  assert.equal(after.timeZone, 'Asia/Tokyo');
});

test('B2B-S4-04 manual apply executes the whole set atomically; duplicate execution rejected', async () => {
  const { admin, token } = await setup();
  const hq = await makeOrg(token, unique('HQ '));
  const sales = await makeOrg(token, unique('Sales '));
  const lab = await makeOrg(token, unique('Lab '));
  const member = await makeMember(admin, token, sales.id);
  const group = await makeGroup(token, unique('Approvers '));
  const reservation = await createReservation(token);
  await setOperations(token, reservation.id, [
    { op: 'createOrganization', ref: 'rd', name: 'R&D', parentId: hq.id },
    { op: 'renameOrganization', organizationId: sales.id, name: 'Sales Renamed' },
    { op: 'moveOrganization', organizationId: lab.id, parentRef: 'rd' },
    { op: 'moveMember', userId: member.userId, organizationRef: 'rd' },
    { op: 'setMemberGroups', userId: member.userId, groupIds: [group.id] },
  ]);
  await expectRequest(201, RESERVATIONS + '/' + reservation.id + '/schedule', {
    method: 'POST', token, body: { executeAt: futureSlot(1) },
  });
  const applied = await expectRequest(201, RESERVATIONS + '/' + reservation.id + '/apply', { method: 'POST', token });
  assert.equal(applied.status, 'APPLIED');
  assert.ok(applied.appliedAt);
  const state = await directory(token);
  const rd = state.organizations.find((item) => item.name === 'R&D');
  assert.ok(rd, 'created organization exists');
  assert.equal(rd.parentId, hq.id);
  assert.equal(state.organizations.find((item) => item.id === sales.id).name, 'Sales Renamed');
  assert.equal(state.organizations.find((item) => item.id === lab.id).parentId, rd.id);
  assert.equal(state.members.find((item) => item.id === member.userId).organizationId, rd.id);
  assert.ok(state.groupMembers.some((item) => item.groupId === group.id && item.userId === member.userId));
  const audits = await sql('SELECT action FROM tenant_audit_events WHERE tenant_id = $1 AND target_id = $2', [admin.tenantId, reservation.id]);
  assert.ok(audits.some((row) => row.action === 'organization.reservation.applied'));
  const notices = await sql('SELECT id FROM notifications WHERE tenant_id = $1 AND user_id = $2 AND rule_key = $3',
    [admin.tenantId, admin.userId, 'organization-reservation']);
  assert.equal(notices.length, 1);
  const duplicate = await request(RESERVATIONS + '/' + reservation.id + '/apply', { method: 'POST', token });
  assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));
});

test('B2B-S4-05 baseline drift on a touched entity aborts everything and preserves live state', async () => {
  const { admin, token } = await setup();
  const a = await makeOrg(token, unique('A '));
  const b = await makeOrg(token, unique('B '));
  const member = await makeMember(admin, token, a.id);
  const reservation = await createReservation(token);
  await setOperations(token, reservation.id, [
    { op: 'renameOrganization', organizationId: a.id, name: 'A2' },
    { op: 'moveMember', userId: member.userId, organizationId: b.id },
  ]);
  await expectRequest(201, RESERVATIONS + '/' + reservation.id + '/schedule', {
    method: 'POST', token, body: { executeAt: futureSlot(1) },
  });
  await expectRequest(200, '/tenant/organizations/' + a.id, {
    method: 'PUT', token, body: { name: 'A-live', parentId: null },
  });
  const precheck = await expectRequest(201, RESERVATIONS + '/' + reservation.id + '/precheck', { method: 'POST', token });
  assert.equal(precheck.ok, false);
  assert.ok(precheck.errors.some((error) => error.code === 'reservation_conflict'));
  const applied = await expectRequest(201, RESERVATIONS + '/' + reservation.id + '/apply', { method: 'POST', token });
  assert.equal(applied.status, 'FAILED');
  assert.match(applied.failureReason, /changed after the reservation baseline/);
  const state = await directory(token);
  assert.equal(state.organizations.find((item) => item.id === a.id).name, 'A-live');
  assert.equal(state.members.find((item) => item.id === member.userId).organizationId, a.id);
});

test('B2B-S4-06 delete blocked by a member added after the baseline; earlier operations roll back too', async () => {
  const { admin, token } = await setup();
  const a = await makeOrg(token, unique('A '));
  const d = await makeOrg(token, unique('D '));
  const first = await makeMember(admin, token, d.id);
  const reservation = await createReservation(token);
  await setOperations(token, reservation.id, [
    { op: 'renameOrganization', organizationId: a.id, name: 'A2' },
    { op: 'moveMember', userId: first.userId, organizationId: null },
    { op: 'deleteOrganization', organizationId: d.id },
  ]);
  await expectRequest(201, RESERVATIONS + '/' + reservation.id + '/schedule', {
    method: 'POST', token, body: { executeAt: futureSlot(1) },
  });
  await makeMember(admin, token, d.id);
  const applied = await expectRequest(201, RESERVATIONS + '/' + reservation.id + '/apply', { method: 'POST', token });
  assert.equal(applied.status, 'FAILED');
  const state = await directory(token);
  assert.ok(state.organizations.some((item) => item.id === d.id), 'organization preserved');
  assert.equal(state.organizations.find((item) => item.id === a.id).name, a.name, 'rename rolled back');
  assert.equal(state.members.find((item) => item.id === first.userId).organizationId, d.id, 'member move rolled back');
});

test('B2B-S4-07 maintenance due-scan applies a due reservation through the same path', async () => {
  const { admin, token } = await setup();
  const a = await makeOrg(token, unique('A '));
  const reservation = await createReservation(token);
  await setOperations(token, reservation.id, [{ op: 'renameOrganization', organizationId: a.id, name: 'A-auto' }]);
  await expectRequest(201, RESERVATIONS + '/' + reservation.id + '/schedule', {
    method: 'POST', token, body: { executeAt: futureSlot(1) },
  });
  await sql('UPDATE organization_reservations SET execute_at = $2 WHERE tenant_id = $1 AND id = $3',
    [admin.tenantId, new Date(Date.now() - 60_000).toISOString(), reservation.id]);
  const { TenantAdminService } = require('../../../apps/api/dist/tenant-admin.js');
  const { AppSchemaService } = require('../../../apps/api/dist/app-schema.js');
  const { AuthorizationService } = require('../../../apps/api/dist/authorization.js');
  const { FeatureGateService } = require('../../../apps/api/dist/feature-gates.js');
  const { WorkflowRuntimeService } = require('../../../apps/api/dist/workflow-runtime.js');
  const { NotificationPlanner } = require('../../../apps/api/dist/notification-planner.js');
  const authorization = new AuthorizationService();
  const schema = new AppSchemaService(authorization, new FeatureGateService());
  const planner = new NotificationPlanner(schema, authorization);
  const service = new TenantAdminService(schema, authorization, new WorkflowRuntimeService(schema, authorization, planner));
  const result = await service.processDueOrganizationReservations({
    tenantId: admin.tenantId, userId: '00000000-0000-0000-0000-000000000000',
  });
  assert.deepEqual(result, { applied: 1, failed: 0 });
  const after = await expectRequest(200, RESERVATIONS + '/' + reservation.id, { token });
  assert.equal(after.status, 'APPLIED');
  const state = await directory(token);
  assert.equal(state.organizations.find((item) => item.id === a.id).name, 'A-auto');
});

test('B2B-S4-08 out-of-scope operations and apply on a canceled reservation are rejected', async () => {
  const { token } = await setup();
  const reservation = await createReservation(token);
  const outOfScope = await request(RESERVATIONS + '/' + reservation.id + '/operations', {
    method: 'PUT', token,
    body: { operations: [{ op: 'createUser', email: 'x@example.test' }] },
  });
  assert.equal(outOfScope.status, 400, JSON.stringify(outOfScope.body));
  await expectRequest(201, RESERVATIONS + '/' + reservation.id + '/cancel', { method: 'POST', token });
  const apply = await request(RESERVATIONS + '/' + reservation.id + '/apply', { method: 'POST', token });
  assert.equal(apply.status, 409, JSON.stringify(apply.body));
});
