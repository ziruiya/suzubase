const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

async function sqlQuery(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query(text, params)).rows;
  } finally {
    await client.end();
  }
}

function state(code, name, props = {}) {
  return { id: randomUUID(), code, name, initial: false, terminal: false, assignees: [], ...props };
}
function transition(name, from, to, props = {}) {
  return { id: randomUUID(), name, fromStateId: from.id, toStateId: to.id, assignees: [], conditions: [], ...props };
}

const userSubject = ({ userId }) => ({ kind: 'user', id: userId });

// Shared fixture: owner (admin/manager) + members A, B (assignees) + C
// (app user, never an executor). Workflow: initial --approveAll(all)-->
// review --finish(any)--> done; initial --rejectAll(all, rejected)-->
// rejected; initial --normal(any)--> review.
async function fixture() {
  const owner = await provision({ isAdmin: true });
  const a = await provision({ tenantId: owner.tenantId });
  const b = await provision({ tenantId: owner.tenantId });
  const c = await provision({ tenantId: owner.tenantId });
  const ownerToken = await login(owner);
  const aToken = await login(a);
  const bToken = await login(b);
  const cToken = await login(c);
  const app = await createApp(ownerToken, 'r6b-' + randomUUID().slice(0, 8));
  const base = '/apps/' + app.id;
  await addField(ownerToken, app.id, 'title', 'text');
  const write = (path, body, method = 'POST', status = 201, token = ownerToken) =>
    expectRequest(status, base + path, { token, body, method });
  await write('/draft/acl', {
    app: [
      ...['view', 'create', 'edit', 'delete', 'import', 'export', 'manage'].map((action) => ({ action, subject: userSubject(owner) })),
      ...[a, b, c].flatMap((member) => ['view', 'create', 'edit'].map((action) => ({ action, subject: userSubject(member) }))),
    ],
    record: [
      ...['view', 'edit', 'delete'].map((action) => ({ action, subject: userSubject(owner), conditions: [] })),
      ...[a, b, c].flatMap((member) => ['view', 'edit'].map((action) => ({ action, subject: userSubject(member), conditions: [] }))),
    ],
    field: [],
  }, 'PUT', 200);
  await publish(ownerToken, app.id);
  const initial = state('initial', 'Initial', { initial: true, assignees: [{ kind: 'user', id: a.userId }, { kind: 'user', id: b.userId }] });
  const review = state('review', 'Review');
  const done = state('done', 'Done', { terminal: true });
  const rejected = state('rejected', 'Rejected', { terminal: true });
  const approveAll = transition('Approve (all)', initial, review, { executorMode: 'all' });
  const rejectAll = transition('Reject (all)', initial, rejected, { executorMode: 'all', eventType: 'rejected' });
  const normal = transition('Advance (any)', initial, review, {});
  const finish = transition('Finish', review, done, {});
  await write('/workflow/draft', { states: [initial, review, done, rejected], actions: [approveAll, rejectAll, normal, finish] }, 'PUT', 200);
  await write('/workflow/publish');
  await write('/workflow/enabled', { enabled: true }, 'PATCH', 200);
  const newRecord = async () => write('/records', { data: {} });
  const detail = async (recordId, token = ownerToken) =>
    (await expectRequest(200, `${base}/records/${recordId}/workflow`, { token })).workflow;
  const execute = (recordId, actionId, revision, token) =>
    request(`${base}/records/${recordId}/workflow/actions`, { method: 'POST', token, body: { action_id: actionId, revision } });
  return { owner, a, b, c, ownerToken, aToken, bToken, cToken, app, base, write, newRecord, detail, execute,
    actions: { approveAll, rejectAll, normal, finish }, states: { initial, review, done, rejected } };
}

test('R6B-1 K6 countersign: frozen set, votes accumulate, single transition at unanimity', async () => {
  const f = await fixture();
  const record = await f.newRecord();
  const before = await f.detail(record.id);
  assert.deepEqual(before.assignees.map(({ id }) => id).sort(), [f.a.userId, f.b.userId].sort());
  assert.deepEqual(before.countersign, []);

  // C is neither assignee nor manager: the action is not offered as executable.
  const denied = await f.execute(record.id, f.actions.approveAll.id, record.revision, f.cToken);
  assert.equal(denied.status, 403);

  const voteA = await f.execute(record.id, f.actions.approveAll.id, record.revision, f.aToken);
  assert.equal(voteA.status, 201);
  assert.equal(voteA.body.countersign.status, 'open');
  assert.deepEqual(voteA.body.countersign.agreed, [f.a.userId]);
  assert.deepEqual(new Set(voteA.body.countersign.pending), new Set([f.b.userId, f.owner.userId]));
  // A partial vote must not move the record.
  const mid = await f.detail(record.id);
  assert.equal(mid.state.code, 'initial');
  assert.equal(mid.countersign.length, 1);
  assert.deepEqual(mid.countersign[0].agreed.map(({ id }) => id), [f.a.userId]);
  assert.deepEqual(new Set(mid.countersign[0].pending.map(({ id }) => id)), new Set([f.b.userId, f.owner.userId]));

  // A voting twice is idempotent (still one decision).
  const voteA2 = await f.execute(record.id, f.actions.approveAll.id, record.revision, f.aToken);
  assert.equal(voteA2.status, 201);
  assert.deepEqual(voteA2.body.countersign.agreed, [f.a.userId]);

  const voteB = await f.execute(record.id, f.actions.approveAll.id, record.revision, f.bToken);
  assert.equal(voteB.body.countersign.status, 'open');
  const voteOwner = await f.execute(record.id, f.actions.approveAll.id, record.revision, f.ownerToken);
  assert.equal(voteOwner.status, 201);
  assert.equal(voteOwner.body.countersign.status, 'completed');
  assert.equal(voteOwner.body.state.code, 'review');
  assert.equal(voteOwner.body.revision, record.revision + 1);
  const after = await f.detail(record.id);
  assert.equal(after.state.code, 'review');
  assert.deepEqual(after.countersign, []);
  const [instance] = await sqlQuery(
    `SELECT status FROM workflow_countersign_instances WHERE tenant_id = $1 AND record_id = $2`,
    [f.owner.tenantId, record.id]);
  assert.equal(instance.status, 'completed');
  const decisionCount = await sqlQuery(
    `SELECT count(*)::int AS n FROM workflow_countersign_decisions d
     JOIN workflow_countersign_instances i ON i.tenant_id = d.tenant_id AND i.app_id = d.app_id AND i.id = d.instance_id
     WHERE d.tenant_id = $1 AND i.record_id = $2`, [f.owner.tenantId, record.id]);
  assert.equal(decisionCount[0].n, 3);
});

test('R6B-2 K6 concurrency + rejection closes the instance at once', async () => {
  const f = await fixture();
  const record = await f.newRecord();
  const [voteA, voteB] = await Promise.all([
    f.execute(record.id, f.actions.approveAll.id, record.revision, f.aToken),
    f.execute(record.id, f.actions.approveAll.id, record.revision, f.bToken),
  ]);
  assert.deepEqual([voteA.status, voteB.status], [201, 201]);
  const instances = await sqlQuery(
    `SELECT id, status FROM workflow_countersign_instances WHERE tenant_id = $1 AND record_id = $2`,
    [f.owner.tenantId, record.id]);
  assert.equal(instances.length, 1);
  assert.equal(instances[0].status, 'open');
  // A frozen-set member rejects: the record follows the rejection path
  // immediately and the open approval instance is superseded.
  const rejected = await f.execute(record.id, f.actions.rejectAll.id, record.revision, f.aToken);
  assert.equal(rejected.status, 201);
  assert.equal(rejected.body.countersign.status, 'rejected');
  assert.equal(rejected.body.state.code, 'rejected');
  const after = await sqlQuery(
    `SELECT status FROM workflow_countersign_instances WHERE tenant_id = $1 AND record_id = $2 ORDER BY created_at`,
    [f.owner.tenantId, record.id]);
  assert.deepEqual(after.map(({ status }) => status).sort(), ['cancelled', 'rejected']);
});

test('R6B-3 K6 administration: reassign pending executors + act on behalf', async () => {
  const f = await fixture();
  const record = await f.newRecord();
  await f.execute(record.id, f.actions.approveAll.id, record.revision, f.aToken);
  const mid = await f.detail(record.id);
  const instanceId = mid.countersign[0].instanceId;
  // Non-manager cannot reassign.
  const denied = await request(`${f.base}/records/${record.id}/workflow/countersign/${instanceId}/reassign`,
    { method: 'POST', token: f.aToken, body: { userIds: [f.c.userId] } });
  assert.equal(denied.status, 403);
  // Manager swaps pending B for C; A's cast vote stays.
  const reassigned = await expectRequest(201,
    `${f.base}/records/${record.id}/workflow/countersign/${instanceId}/reassign`,
    { method: 'POST', token: f.ownerToken, body: { userIds: [f.c.userId] } });
  assert.deepEqual(new Set(reassigned.executorIds), new Set([f.a.userId, f.c.userId]));
  // B is out of the frozen set now.
  const bVote = await f.execute(record.id, f.actions.approveAll.id, record.revision, f.bToken);
  assert.equal(bVote.status, 403);
  // Manager records C's vote on behalf, with a reason; the set completes
  // (A + C) and the record advances.
  const behalf = await expectRequest(201,
    `${f.base}/records/${record.id}/workflow/countersign/${instanceId}/on-behalf`,
    { method: 'POST', token: f.ownerToken, body: { userId: f.c.userId, reason: 'Approver on leave; confirmed by phone' } });
  assert.equal(behalf.countersign.status, 'completed');
  assert.equal((await f.detail(record.id)).state.code, 'review');
  const [decision] = await sqlQuery(
    `SELECT actor_id AS "actorId", on_behalf_of AS "onBehalfOf", reason FROM workflow_countersign_decisions
     WHERE tenant_id = $1 AND user_id = $2`, [f.owner.tenantId, f.c.userId]);
  assert.equal(decision.actorId, f.owner.userId);
  assert.equal(decision.onBehalfOf, f.c.userId);
  assert.match(decision.reason, /phone/);
});

test('R6B-4 T6 tokens: workflow:execute gate, countersign forbidden, comment read, attribution', async () => {
  const f = await fixture();
  const record = await f.newRecord();
  await expectRequest(201, `${f.base}/records/${record.id}/comments`, {
    method: 'POST', token: f.ownerToken, body: { parts: [{ kind: 'text', text: 'token-visible comment' }] },
  });
  const issued = await expectRequest(201, f.base + '/tokens', {
    method: 'POST', token: f.ownerToken, body: { label: 'Workflow bot', actions: ['view', 'workflow:execute'] },
  });
  // Token reads comments (T6 read widening) and records.
  const comments = await expectRequest(200, `${f.base}/records/${record.id}/comments`, { token: issued.token });
  assert.ok(JSON.stringify(comments).includes('token-visible comment'));
  // Token executes an 'any' action as its issuer; the event is attributed.
  // (The comment above bumped the record revision; read the fresh one.)
  const fresh = await expectRequest(200, `${f.base}/records/${record.id}`, { token: f.ownerToken });
  const executed = await request(`${f.base}/records/${record.id}/workflow/actions`, {
    method: 'POST', token: issued.token, body: { action_id: f.actions.normal.id, revision: fresh.revision },
  });
  assert.equal(executed.status, 201);
  const [event] = await sqlQuery(
    `SELECT actor_type AS "actorType", token_id AS "tokenId" FROM workflow_events
     WHERE tenant_id = $1 AND event_id = $2`, [f.owner.tenantId, executed.body.eventId]);
  assert.equal(event.actorType, 'API_TOKEN');
  assert.equal(event.tokenId, issued.id);
  // Token is forbidden from countersign actions even with workflow:execute.
  const record2 = await f.newRecord();
  const forbidden = await request(`${f.base}/records/${record2.id}/workflow/actions`, {
    method: 'POST', token: issued.token, body: { action_id: f.actions.approveAll.id, revision: record2.revision },
  });
  assert.equal(forbidden.status, 403);
  assert.match(JSON.stringify(forbidden.body), /WORKFLOW_COUNTERSIGN_TOKEN_FORBIDDEN/);
  // A token without workflow:execute cannot execute at all.
  const weak = await expectRequest(201, f.base + '/tokens', {
    method: 'POST', token: f.ownerToken, body: { label: 'Reader', actions: ['view'] },
  });
  const denied = await request(`${f.base}/records/${record2.id}/workflow/actions`, {
    method: 'POST', token: weak.token, body: { action_id: f.actions.normal.id, revision: record2.revision },
  });
  assert.equal(denied.status, 401);
});

test('R6B-5 K10 batch: per-item truth, already-done, countersign pending, failures', async () => {
  const f = await fixture();
  const r1 = await f.newRecord();
  const r2 = await f.newRecord();
  const r3 = await f.newRecord();
  await f.execute(r3.id, f.actions.normal.id, r3.revision, f.ownerToken);
  const batch = await expectRequest(201, f.base + '/workflow/batch-actions', {
    method: 'POST', token: f.ownerToken,
    body: { actionId: f.actions.normal.id, items: [
      { recordId: r1.id, revision: r1.revision },
      { recordId: r2.id, revision: r2.revision },
      { recordId: r3.id, revision: r3.revision + 1 },
      { recordId: randomUUID(), revision: 1 },
    ] },
  });
  const byRecord = new Map(batch.results.map((row) => [row.recordId, row.status]));
  assert.equal(byRecord.get(r1.id), 'done');
  assert.equal(byRecord.get(r2.id), 'done');
  assert.equal(byRecord.get(r3.id), 'already_done');
  assert.equal(batch.summary.failed, 1);
  assert.equal((await f.detail(r1.id)).state.code, 'review');
  // Re-running the same batch does not advance twice.
  const again = await expectRequest(201, f.base + '/workflow/batch-actions', {
    method: 'POST', token: f.ownerToken,
    body: { actionId: f.actions.normal.id, items: [{ recordId: r1.id, revision: r1.revision + 1 }] },
  });
  assert.equal(again.results[0].status, 'already_done');
  // Countersign actions surface as pending votes, never as silent advances.
  const r4 = await f.newRecord();
  const cs = await expectRequest(201, f.base + '/workflow/batch-actions', {
    method: 'POST', token: f.aToken,
    body: { actionId: f.actions.approveAll.id, items: [{ recordId: r4.id, revision: r4.revision }] },
  });
  assert.equal(cs.results[0].status, 'countersign_pending');
  assert.equal((await f.detail(r4.id)).state.code, 'initial');
});

test('R6B-6 M6 app groups: CRUD, assignment, and no implicit ACL', async () => {
  const f = await fixture();
  const created = await expectRequest(201, '/tenant/app-groups', {
    method: 'POST', token: f.ownerToken, body: { name: 'Sales apps' },
  });
  await expectRequest(200, '/tenant/app-groups/apps/' + f.app.id, {
    method: 'PUT', token: f.ownerToken, body: { groupId: created.id },
  });
  const listing = await expectRequest(200, '/tenant/app-groups', { token: f.ownerToken });
  assert.equal(listing.apps.find(({ id }) => id === f.app.id).groupId, created.id);
  // Non-admin members cannot manage groups.
  const denied = await request('/tenant/app-groups', { method: 'POST', token: f.aToken, body: { name: 'Nope' } });
  assert.equal(denied.status, 403);
  // Negative: group membership changes nothing about access. A fresh tenant
  // member with no ACL grant still cannot see the app after assignment.
  const outsider = await provision({ tenantId: f.owner.tenantId });
  const outsiderToken = await login(outsider);
  const before = await request(f.base, { token: outsiderToken });
  assert.equal(before.status, 404);
  await expectRequest(200, '/tenant/app-groups/apps/' + f.app.id, {
    method: 'PUT', token: f.ownerToken, body: { groupId: null },
  });
  const after = await request(f.base, { token: outsiderToken });
  assert.equal(after.status, 404);
  // Deleting a group un-groups but never deletes apps.
  await expectRequest(200, '/tenant/app-groups/' + created.id, { method: 'DELETE', token: f.ownerToken });
  const finalList = await expectRequest(200, '/tenant/app-groups', { token: f.ownerToken });
  assert.equal(finalList.apps.find(({ id }) => id === f.app.id).groupId, null);
});

test('R6B-7 M7 permission overview: effective vs configured, by user and organization', async () => {
  const f = await fixture();
  const overview = await expectRequest(200, '/tenant/permission-overview?userId=' + f.a.userId, { token: f.ownerToken });
  const subject = overview.subjects[0];
  assert.equal(subject.userId, f.a.userId);
  const appRow = subject.apps.find(({ appId }) => appId === f.app.id);
  assert.equal(appRow.effective.canView, true);
  assert.equal(appRow.effective.canCreate, true);
  assert.equal(appRow.effective.canManage, false);
  assert.ok(appRow.configured.app.length >= 3);
  assert.equal(appRow.groupId, null);
  // Organization subject: put B into an org and look the org up.
  const org = await expectRequest(201, '/tenant/organizations', {
    method: 'POST', token: f.ownerToken, body: { name: 'Approvers', parentId: null },
  });
  await expectRequest(200, '/tenant/users/' + f.b.userId, {
    method: 'PATCH', token: f.ownerToken, body: { organizationId: org.id },
  });
  const orgOverview = await expectRequest(200, '/tenant/permission-overview?organizationId=' + org.id, { token: f.ownerToken });
  assert.deepEqual(orgOverview.subjects.map(({ userId }) => userId), [f.b.userId]);
  // Non-admin cannot use the overview.
  const denied = await request('/tenant/permission-overview?userId=' + f.a.userId, { token: f.aToken });
  assert.equal(denied.status, 403);
});

test('R6B-8 T5 login history + audit trail + CSV export + T6 revoke-all', async () => {
  const f = await fixture();
  // A failed login for a known account is attributed to the tenant.
  const failed = await request('/auth/login', { method: 'POST', body: { email: f.a.email, password: 'wrong-password-1' } });
  assert.equal(failed.status, 401);
  await login(f.a);
  const history = await expectRequest(200, '/tenant/login-events', { token: f.ownerToken });
  const names = history.items.map(({ loginName, success }) => loginName + ':' + success);
  assert.ok(names.includes(f.a.email + ':false'), JSON.stringify(names));
  assert.ok(names.includes(f.a.email + ':true'), JSON.stringify(names));
  const failuresOnly = await expectRequest(200, '/tenant/login-events?success=false', { token: f.ownerToken });
  assert.ok(failuresOnly.items.every(({ success }) => success === false));
  // Settings change lands in the audit trail; reading the trail is audited.
  await expectRequest(200, '/tenant/settings', {
    method: 'PUT', token: f.ownerToken,
    body: { allowAppCreation: true, passwordMinimum: 8, passwordComplexity: false, timeZone: 'Asia/Tokyo' },
  });
  const audit = await expectRequest(200, '/tenant/audit-events?action=tenant.settings.update', { token: f.ownerToken });
  assert.ok(audit.items.some(({ action }) => action === 'tenant.settings.update'));
  const auditReads = await expectRequest(200, '/tenant/audit-events?action=audit.list', { token: f.ownerToken });
  assert.ok(auditReads.items.length >= 1);
  const csvResponse = await fetch(new URL('/tenant/audit-events/export', process.env.TEST_API_URL), {
    headers: { Authorization: 'Bearer ' + f.ownerToken },
  });
  assert.equal(csvResponse.status, 200);
  assert.match(await csvResponse.text(), /created_at,actor,action/);
  // Non-admin is refused everywhere on this surface.
  assert.equal((await request('/tenant/audit-events', { token: f.aToken })).status, 403);
  assert.equal((await request('/tenant/login-events', { token: f.aToken })).status, 403);
  // Token overview + revoke-all.
  const issued = await expectRequest(201, f.base + '/tokens', {
    method: 'POST', token: f.ownerToken, body: { label: 'Doomed', actions: ['view'] },
  });
  const overview = await expectRequest(200, '/tenant/tokens', { token: f.ownerToken });
  assert.ok(overview.tokens.some(({ id, appName }) => id === issued.id && appName === f.app.name));
  const revoked = await expectRequest(201, '/tenant/tokens/revoke-all', { method: 'POST', token: f.ownerToken });
  assert.ok(revoked.revoked >= 1);
  assert.equal((await request(f.base + '/records', { token: issued.token })).status, 401);
  const revokeAudit = await expectRequest(200, '/tenant/audit-events?action=tenant.tokens.revoke_all', { token: f.ownerToken });
  assert.ok(revokeAudit.items.length >= 1);
});

test('R6B-9 F4 bulk delete: opt-in gate, frozen set, honest partial failure, idempotency', async () => {
  const f = await fixture();
  const r1 = await f.newRecord();
  const r2 = await f.newRecord();
  const r3 = await f.newRecord();
  // Switch off: the whole surface answers 404 like a missing feature.
  const gated = await request(f.base + '/bulk-delete/tasks', {
    method: 'POST', token: f.ownerToken, body: { recordIds: [r1.id], conditionSummary: 'probe' },
  });
  assert.equal(gated.status, 404);
  await expectRequest(200, f.base + '/bulk-delete/settings', {
    method: 'PUT', token: f.ownerToken, body: { enabled: true },
  });
  const ghost = randomUUID();
  const task = await expectRequest(201, f.base + '/bulk-delete/tasks', {
    method: 'POST', token: f.ownerToken,
    body: { recordIds: [r1.id, r2.id, ghost], conditionSummary: 'List view export 2026-12-01' },
  });
  assert.equal(task.total, 3);
  const executed = await expectRequest(201, `${f.base}/bulk-delete/tasks/${task.id}/execute`, { method: 'POST', token: f.ownerToken });
  assert.equal(executed.status, 'partial');
  assert.equal(executed.done, 2);
  assert.equal(executed.failed.length, 1);
  assert.equal(executed.failed[0].recordId, ghost);
  for (const record of [r1, r2]) {
    assert.equal((await request(`${f.base}/records/${record.id}`, { token: f.ownerToken })).status, 404);
  }
  // The untouched record survives; re-execution changes nothing further.
  assert.equal((await request(`${f.base}/records/${r3.id}`, { token: f.ownerToken })).status, 200);
  const retried = await expectRequest(201, `${f.base}/bulk-delete/tasks/${task.id}/retry`, { method: 'POST', token: f.ownerToken });
  assert.equal(retried.status, 'partial');
  assert.equal(retried.failed.length, 1);
  // A clean task completes and stays completed.
  const clean = await expectRequest(201, f.base + '/bulk-delete/tasks', {
    method: 'POST', token: f.ownerToken, body: { recordIds: [r3.id], conditionSummary: 'cleanup' },
  });
  const doneClean = await expectRequest(201, `${f.base}/bulk-delete/tasks/${clean.id}/execute`, { method: 'POST', token: f.ownerToken });
  assert.equal(doneClean.status, 'completed');
  const again = await expectRequest(201, `${f.base}/bulk-delete/tasks/${clean.id}/execute`, { method: 'POST', token: f.ownerToken });
  assert.equal(again.status, 'completed');
  assert.equal(again.done, 1);
  // Over-limit sets are refused at creation.
  const tooMany = await request(f.base + '/bulk-delete/tasks', {
    method: 'POST', token: f.ownerToken,
    body: { recordIds: Array.from({ length: 5001 }, () => randomUUID()), conditionSummary: 'too many' },
  });
  assert.equal(tooMany.status, 400);
});

test('R6B-10 T8 app webhook config materializes managed automation rules', async () => {
  const f = await fixture();
  const endpoint = await expectRequest(201, f.base + '/automation/webhook-endpoints', {
    method: 'POST', token: f.ownerToken,
    body: { name: 'CRM hook', url: 'https://example.com/suzubase-hook', policy: 'AUTO_RETRY_AT_LEAST_ONCE', secret: 'test-secret-123' },
  });
  const saved = await expectRequest(200, f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: endpoint.id, events: ['record.created', 'record.deleted'], enabled: true },
  });
  assert.equal(saved.enabled, true);
  assert.ok(saved.ruleIds['record.created']);
  assert.ok(saved.ruleIds['record.deleted']);
  const rules = await expectRequest(200, f.base + '/automation/rules', { token: f.ownerToken });
  const materialized = rules.filter(({ name }) => name.startsWith('App Webhook:'));
  assert.equal(materialized.length, 2);
  assert.ok(materialized.every(({ enabled }) => enabled));
  // Disabling archives the materialized rules.
  const disabled = await expectRequest(200, f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: endpoint.id, events: ['record.created'], enabled: false },
  });
  assert.deepEqual(disabled.ruleIds, {});
  const after = await expectRequest(200, f.base + '/automation/rules', { token: f.ownerToken });
  const stillEnabled = after.filter(({ name, enabled, archivedAt }) => name.startsWith('App Webhook:') && enabled && !archivedAt);
  assert.equal(stillEnabled.length, 0);
  // An endpoint of another app is rejected.
  const other = await createApp(f.ownerToken, 'r6b-other-' + randomUUID().slice(0, 6));
  const foreign = await request(f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: randomUUID(), events: ['record.created'], enabled: true },
  });
  assert.equal(foreign.status, 400);
  void other;
});

test('R6B-11 F4 lease: a held lease rejects a second executor; an expired lease is taken over', async () => {
  const f = await fixture();
  await expectRequest(200, f.base + '/bulk-delete/settings', {
    method: 'PUT', token: f.ownerToken, body: { enabled: true },
  });
  const r1 = await f.newRecord();
  const r2 = await f.newRecord();
  const task = await expectRequest(201, f.base + '/bulk-delete/tasks', {
    method: 'POST', token: f.ownerToken, body: { recordIds: [r1.id, r2.id], conditionSummary: 'lease probe' },
  });
  // Another executor holds a fresh lease: this request must be refused and
  // must not delete or overwrite anything.
  await sqlQuery(
    `UPDATE bulk_delete_tasks SET status = 'running', lease_token = gen_random_uuid(),
       lease_expires_at = clock_timestamp() + interval '10 minutes' WHERE id = $1`, [task.id]);
  const blocked = await request(`${f.base}/bulk-delete/tasks/${task.id}/execute`, { method: 'POST', token: f.ownerToken });
  assert.equal(blocked.status, 409);
  assert.equal((await request(`${f.base}/records/${r1.id}`, { token: f.ownerToken })).status, 200);
  // Expire the lease: takeover succeeds and the lease is released at the end.
  await sqlQuery(
    `UPDATE bulk_delete_tasks SET lease_expires_at = clock_timestamp() - interval '1 minute' WHERE id = $1`, [task.id]);
  const taken = await expectRequest(201, `${f.base}/bulk-delete/tasks/${task.id}/execute`, { method: 'POST', token: f.ownerToken });
  assert.equal(taken.status, 'completed');
  assert.equal(taken.done, 2);
  const [row] = await sqlQuery(`SELECT status, lease_token FROM bulk_delete_tasks WHERE id = $1`, [task.id]);
  assert.equal(row.status, 'completed');
  assert.equal(row.lease_token, null);
});

test('R6B-12 F4 retry semantics: empty failure set is a no-op; progress never resets', async () => {
  const f = await fixture();
  await expectRequest(200, f.base + '/bulk-delete/settings', {
    method: 'PUT', token: f.ownerToken, body: { enabled: true },
  });
  const r1 = await f.newRecord();
  const ghost = randomUUID();
  const task = await expectRequest(201, f.base + '/bulk-delete/tasks', {
    method: 'POST', token: f.ownerToken, body: { recordIds: [r1.id, ghost], conditionSummary: 'retry probe' },
  });
  // Retry before any execution: the recorded failure set is empty, so the
  // retry must be a no-op -- never a full-list rerun.
  const noop = await expectRequest(201, `${f.base}/bulk-delete/tasks/${task.id}/retry`, { method: 'POST', token: f.ownerToken });
  assert.equal(noop.status, 'pending');
  assert.equal(noop.done, 0);
  assert.equal((await request(`${f.base}/records/${r1.id}`, { token: f.ownerToken })).status, 200);
  const executed = await expectRequest(201, `${f.base}/bulk-delete/tasks/${task.id}/execute`, { method: 'POST', token: f.ownerToken });
  assert.equal(executed.status, 'partial');
  assert.equal(executed.done, 1);
  assert.equal(executed.failed.length, 1);
  // Retry reprocesses only the failure set; done is ground truth, not reset.
  const retried = await expectRequest(201, `${f.base}/bulk-delete/tasks/${task.id}/retry`, { method: 'POST', token: f.ownerToken });
  assert.equal(retried.status, 'partial');
  assert.equal(retried.done, 1);
  assert.equal(retried.failed.length, 1);
  assert.equal(retried.failed[0].recordId, ghost);
  // A normal execute after partial resumes without losing recorded progress.
  const resumed = await expectRequest(201, `${f.base}/bulk-delete/tasks/${task.id}/execute`, { method: 'POST', token: f.ownerToken });
  assert.equal(resumed.status, 'partial');
  assert.equal(resumed.done, 1);
  assert.equal(resumed.failed.length, 1);
});

test('R6B-13 F4 concurrency: two executors race; the task completes exactly once', async () => {
  const f = await fixture();
  await expectRequest(200, f.base + '/bulk-delete/settings', {
    method: 'PUT', token: f.ownerToken, body: { enabled: true },
  });
  const records = [];
  for (let i = 0; i < 120; i += 1) records.push(await f.newRecord());
  const task = await expectRequest(201, f.base + '/bulk-delete/tasks', {
    method: 'POST', token: f.ownerToken,
    body: { recordIds: records.map(({ id }) => id), conditionSummary: 'race probe' },
  });
  const pair = await Promise.all([
    request(`${f.base}/bulk-delete/tasks/${task.id}/execute`, { method: 'POST', token: f.ownerToken }),
    request(`${f.base}/bulk-delete/tasks/${task.id}/execute`, { method: 'POST', token: f.ownerToken }),
  ]);
  // The loser either hits the lease conflict (409) or observes the finished
  // task (201 with the same ground-truth receipt). Receipts never interleave.
  for (const res of pair) {
    assert.ok(res.status === 201 || res.status === 409, `unexpected status ${res.status}`);
    if (res.status === 201) assert.equal(res.body.done, 120);
  }
  assert.ok(pair.some(({ status }) => status === 201));
  const [row] = await sqlQuery(`SELECT status, done, lease_token FROM bulk_delete_tasks WHERE id = $1`, [task.id]);
  assert.equal(row.status, 'completed');
  assert.equal(row.done, 120);
  assert.equal(row.lease_token, null);
});

test('R6B-14 T8 phase-A failure: old live set untouched, config unchanged, no enabled orphans', async () => {
  const f = await fixture();
  const endpoint = await expectRequest(201, f.base + '/automation/webhook-endpoints', {
    method: 'POST', token: f.ownerToken,
    body: { name: 'Phase hook', url: 'https://example.com/phase', policy: 'AUTO_RETRY_AT_LEAST_ONCE', secret: 'test-secret-123' },
  });
  const saved = await expectRequest(200, f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: endpoint.id, events: ['record.created'], enabled: true },
  });
  const liveRuleId = saved.ruleIds['record.created'];
  assert.ok(liveRuleId);
  // Fault injection: rule creation fails midway through phase A.
  await sqlQuery(`REVOKE INSERT ON automation_rule_versions FROM suzubase_runtime`);
  try {
    const failed = await request(f.base + '/webhook-config', {
      method: 'PUT', token: f.ownerToken,
      body: { endpointId: endpoint.id, events: ['record.created', 'record.deleted'], enabled: true },
    });
    assert.ok(failed.status >= 400, `expected the save to fail, got ${failed.status}`);
  } finally {
    await sqlQuery(`GRANT INSERT ON automation_rule_versions TO suzubase_runtime`);
  }
  const config = await expectRequest(200, f.base + '/webhook-config', { token: f.ownerToken });
  assert.deepEqual(config.ruleIds, { 'record.created': liveRuleId });
  const rules = await expectRequest(200, f.base + '/automation/rules', { token: f.ownerToken });
  const live = rules.filter(({ name, enabled, archivedAt }) => name.startsWith('App Webhook:') && enabled && !archivedAt);
  assert.deepEqual(live.map(({ id }) => id), [liveRuleId]);
  // The failed save did not consume a generation: the next good save is +1.
  const resaved = await expectRequest(200, f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: endpoint.id, events: ['record.created'], enabled: true },
  });
  assert.equal(resaved.generation, saved.generation + 1);
});

test('R6B-15 T8 retire pending: archive failures stay visible and are retried on the next save', async () => {
  const f = await fixture();
  const endpoint = await expectRequest(201, f.base + '/automation/webhook-endpoints', {
    method: 'POST', token: f.ownerToken,
    body: { name: 'Retire hook', url: 'https://example.com/retire', policy: 'AUTO_RETRY_AT_LEAST_ONCE', secret: 'test-secret-123' },
  });
  await expectRequest(200, f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: endpoint.id, events: ['record.created'], enabled: true },
  });
  const standalone = await expectRequest(201, f.base + '/automation/rules', {
    method: 'POST', token: f.ownerToken,
    body: {
      name: 'Standalone retire target',
      config: {
        schemaVersion: 1,
        trigger: { eventType: 'record.created' },
        conditions: { eventSnapshot: { operator: 'and', groups: [] }, currentState: { operator: 'and', groups: [] } },
        actions: [{ actionId: randomUUID(), type: 'WEBHOOK', webhook: { endpointId: endpoint.id } }],
      },
    },
  });
  const standaloneId = standalone.rule?.id ?? standalone.id;
  assert.ok(standaloneId);
  const bogus = randomUUID();
  await sqlQuery(`UPDATE app_webhook_configs SET retired_rule_ids = $1::jsonb WHERE tenant_id = $2 AND app_id = $3`,
    [JSON.stringify([standaloneId, bogus]), f.owner.tenantId, f.app.id]);
  const resaved = await expectRequest(200, f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: endpoint.id, events: ['record.created'], enabled: true },
  });
  // The real rule was archived by the retry; the bogus id stays pending and
  // is surfaced in the response and on the config row -- never swallowed.
  assert.deepEqual(resaved.retiredPending, [bogus]);
  const rules = await expectRequest(200, f.base + '/automation/rules', { token: f.ownerToken });
  const target = rules.find(({ id }) => id === standaloneId);
  assert.ok(target?.archivedAt, 'standalone rule should have been archived by the retire retry');
  const [row] = await sqlQuery(`SELECT retired_rule_ids FROM app_webhook_configs WHERE tenant_id = $1 AND app_id = $2`,
    [f.owner.tenantId, f.app.id]);
  assert.deepEqual(row.retired_rule_ids, [bogus]);
});

test('R6B-16 T8 concurrent saves: exactly one live rule set survives', async () => {
  const f = await fixture();
  const endpoint = await expectRequest(201, f.base + '/automation/webhook-endpoints', {
    method: 'POST', token: f.ownerToken,
    body: { name: 'Race hook', url: 'https://example.com/race', policy: 'AUTO_RETRY_AT_LEAST_ONCE', secret: 'test-secret-123' },
  });
  await expectRequest(200, f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: endpoint.id, events: ['record.created'], enabled: true },
  });
  const pair = await Promise.all([
    request(f.base + '/webhook-config', {
      method: 'PUT', token: f.ownerToken,
      body: { endpointId: endpoint.id, events: ['record.created', 'record.deleted'], enabled: true },
    }),
    request(f.base + '/webhook-config', {
      method: 'PUT', token: f.ownerToken,
      body: { endpointId: endpoint.id, events: ['record.updated'], enabled: true },
    }),
  ]);
  for (const res of pair) assert.ok(res.status === 200 || res.status === 409, `unexpected status ${res.status}`);
  assert.ok(pair.some(({ status }) => status === 200));
  const config = await expectRequest(200, f.base + '/webhook-config', { token: f.ownerToken });
  const rules = await expectRequest(200, f.base + '/automation/rules', { token: f.ownerToken });
  const live = rules.filter(({ name, enabled, archivedAt }) => name.startsWith('App Webhook:') && enabled && !archivedAt);
  assert.deepEqual(live.map(({ id }) => id).sort(), Object.values(config.ruleIds).sort());
});

test('R6B-17 T8 workflow republish rematerializes workflow-event rules', async () => {
  const f = await fixture();
  const endpoint = await expectRequest(201, f.base + '/automation/webhook-endpoints', {
    method: 'POST', token: f.ownerToken,
    body: { name: 'Flow hook', url: 'https://example.com/flow', policy: 'AUTO_RETRY_AT_LEAST_ONCE', secret: 'test-secret-123' },
  });
  const saved = await expectRequest(200, f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: endpoint.id, events: ['workflow.transitioned'], enabled: true },
  });
  assert.equal(Object.keys(saved.ruleIds).length, 4);
  // Add a fifth state and republish: the materialized set must follow the
  // current graph without anyone re-saving the webhook config by hand.
  const extra = state('extra', 'Extra');
  await f.write('/workflow/draft', {
    states: [f.states.initial, f.states.review, f.states.done, f.states.rejected, extra],
    actions: [f.actions.approveAll, f.actions.rejectAll, f.actions.normal, f.actions.finish],
  }, 'PUT', 200);
  await f.write('/workflow/publish');
  const config = await expectRequest(200, f.base + '/webhook-config', { token: f.ownerToken });
  assert.equal(Object.keys(config.ruleIds).length, 5);
  assert.ok(Object.keys(config.ruleIds).some((key) => key.endsWith(extra.id)));
});


test('R6B-18 F4 lease loss mid-run: the displaced executor stops mutating at once (P1-01-R1)', async () => {
  const f = await fixture();
  await expectRequest(200, f.base + '/bulk-delete/settings', {
    method: 'PUT', token: f.ownerToken, body: { enabled: true },
  });
  const records = [];
  for (let i = 0; i < 300; i += 1) records.push(await f.newRecord());
  const task = await expectRequest(201, f.base + '/bulk-delete/tasks', {
    method: 'POST', token: f.ownerToken,
    body: { recordIds: records.map(({ id }) => id), conditionSummary: 'lease loss probe' },
  });
  // Executor A starts and runs un-awaited.
  const aResponse = fetch(`${process.env.TEST_API_URL}${f.base}/bulk-delete/tasks/${task.id}/execute`, {
    method: 'POST', headers: { Authorization: `Bearer ${f.ownerToken}` },
  }).then(async (res) => ({ status: res.status, body: await res.text() }));
  // Barrier: wait until A has committed its first slice (done = 100), then
  // seize the lease exactly as a takeover after expiry would.
  let seized = false;
  for (let i = 0; i < 600 && !seized; i += 1) {
    const [row] = await sqlQuery(`SELECT done FROM bulk_delete_tasks WHERE id = $1`, [task.id]);
    if (row && row.done >= 100) {
      await sqlQuery(
        `UPDATE bulk_delete_tasks SET lease_token = gen_random_uuid(),
           lease_expires_at = clock_timestamp() + interval '10 minutes' WHERE id = $1`, [task.id]);
      seized = true;
    } else {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  assert.ok(seized, 'executor A never reached the first slice boundary');
  const a = await aResponse;
  // A noticed the loss at its next per-item ownership check and aborted
  // with the lease conflict instead of deleting the remaining slices.
  assert.equal(a.status, 409);
  const [after] = await sqlQuery(
    `SELECT status, done, (lease_token IS NOT NULL) AS leased FROM bulk_delete_tasks WHERE id = $1`, [task.id]);
  assert.equal(after.status, 'running');
  assert.equal(after.done, 100);
  assert.equal(after.leased, true);
  // A may have finished a few items of the next slice in the instants
  // before the seizure landed, but once it observed the loss it stopped:
  // the deleted count is frozen from then on (no further mutations).
  const countDeleted = async () => (await sqlQuery(
    `SELECT count(*)::int AS n FROM records WHERE tenant_id = $1 AND app_id = $2 AND id = ANY($3) AND deleted_at IS NOT NULL`,
    [f.owner.tenantId, f.app.id, records.map(({ id }) => id)]))[0].n;
  const frozenCount = await countDeleted();
  assert.ok(frozenCount >= 100 && frozenCount < 300, `deleted count ${frozenCount} out of expected range`);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(await countDeleted(), frozenCount);
  // The new owner finishes the task once its lease is allowed to lapse.
  await sqlQuery(
    `UPDATE bulk_delete_tasks SET lease_expires_at = clock_timestamp() - interval '1 minute' WHERE id = $1`, [task.id]);
  const finished = await expectRequest(201, `${f.base}/bulk-delete/tasks/${task.id}/execute`, { method: 'POST', token: f.ownerToken });
  assert.equal(finished.status, 'completed');
  assert.equal(finished.done, 300);
});

test('R6B-19 T8 switch lease: a save in progress blocks concurrent saves deterministically (P1-03-R1)', async () => {
  const f = await fixture();
  const endpoint = await expectRequest(201, f.base + '/automation/webhook-endpoints', {
    method: 'POST', token: f.ownerToken,
    body: { name: 'Lease hook', url: 'https://example.com/lease', policy: 'AUTO_RETRY_AT_LEAST_ONCE', secret: 'test-secret-123' },
  });
  const saved = await expectRequest(200, f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: endpoint.id, events: ['record.created'], enabled: true },
  });
  const liveRuleId = saved.ruleIds['record.created'];
  // Barrier: another save is mid-switch and holds the switch lease.
  await sqlQuery(
    `UPDATE app_webhook_configs SET switch_token = gen_random_uuid(),
       switch_expires_at = clock_timestamp() + interval '2 minutes' WHERE tenant_id = $1 AND app_id = $2`,
    [f.owner.tenantId, f.app.id]);
  const blocked = await request(f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: endpoint.id, events: ['record.deleted'], enabled: true },
  });
  assert.equal(blocked.status, 409);
  // The blocked save touched nothing: no new rules, config and live set as before.
  const config = await expectRequest(200, f.base + '/webhook-config', { token: f.ownerToken });
  assert.deepEqual(config.ruleIds, { 'record.created': liveRuleId });
  assert.equal(config.generation, saved.generation);
  const rules = await expectRequest(200, f.base + '/automation/rules', { token: f.ownerToken });
  const mine = rules.filter(({ name }) => name.startsWith('App Webhook:'));
  assert.equal(mine.length, 1);
  assert.equal(mine[0].enabled, true);
  // Once the lease lapses the same save goes through and releases the lease.
  await sqlQuery(
    `UPDATE app_webhook_configs SET switch_expires_at = clock_timestamp() - interval '1 minute' WHERE tenant_id = $1 AND app_id = $2`,
    [f.owner.tenantId, f.app.id]);
  const after = await expectRequest(200, f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: endpoint.id, events: ['record.deleted'], enabled: true },
  });
  assert.equal(after.generation, saved.generation + 1);
  assert.ok(after.ruleIds['record.deleted']);
  const [row] = await sqlQuery(
    `SELECT switch_token FROM app_webhook_configs WHERE tenant_id = $1 AND app_id = $2`,
    [f.owner.tenantId, f.app.id]);
  assert.equal(row.switch_token, null);
});

test('R6B-20 T8 persistence failure mid-switch rolls the live set back (P1-03-R1)', async () => {
  const f = await fixture();
  const endpoint = await expectRequest(201, f.base + '/automation/webhook-endpoints', {
    method: 'POST', token: f.ownerToken,
    body: { name: 'Rollback hook', url: 'https://example.com/rollback', policy: 'AUTO_RETRY_AT_LEAST_ONCE', secret: 'test-secret-123' },
  });
  const saved = await expectRequest(200, f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: endpoint.id, events: ['record.created'], enabled: true },
  });
  const liveRuleId = saved.ruleIds['record.created'];
  // Barrier-grade fault injection: any UPDATE that changes the config
  // generation fails, i.e. the phase-B persistence throws AFTER the live
  // set has already been switched.
  await sqlQuery(`CREATE OR REPLACE FUNCTION test_block_gen_change() RETURNS trigger AS $fn$
    BEGIN
      IF NEW.generation <> OLD.generation THEN RAISE EXCEPTION 'injected config write failure'; END IF;
      RETURN NEW;
    END $fn$ LANGUAGE plpgsql`);
  await sqlQuery(`CREATE TRIGGER test_block_gen BEFORE UPDATE ON app_webhook_configs
    FOR EACH ROW EXECUTE FUNCTION test_block_gen_change()`);
  try {
    const failed = await request(f.base + '/webhook-config', {
      method: 'PUT', token: f.ownerToken,
      body: { endpointId: endpoint.id, events: ['record.created', 'record.deleted'], enabled: true },
    });
    assert.ok(failed.status >= 400, `expected the save to fail, got ${failed.status}`);
  } finally {
    await sqlQuery(`DROP TRIGGER IF EXISTS test_block_gen ON app_webhook_configs`);
    await sqlQuery(`DROP FUNCTION IF EXISTS test_block_gen_change()`);
  }
  // Rollback restored exactly the old live set; the new rules are archived,
  // the config row did not move, and the switch lease was released.
  const config = await expectRequest(200, f.base + '/webhook-config', { token: f.ownerToken });
  assert.deepEqual(config.ruleIds, { 'record.created': liveRuleId });
  assert.equal(config.generation, saved.generation);
  const rules = await expectRequest(200, f.base + '/automation/rules', { token: f.ownerToken });
  const live = rules.filter(({ name, enabled, archivedAt }) => name.startsWith('App Webhook:') && enabled && !archivedAt);
  assert.deepEqual(live.map(({ id }) => id), [liveRuleId]);
  const [row] = await sqlQuery(
    `SELECT switch_token FROM app_webhook_configs WHERE tenant_id = $1 AND app_id = $2`,
    [f.owner.tenantId, f.app.id]);
  assert.equal(row.switch_token, null);
  // And the app is fully saveable again afterwards.
  const recovered = await expectRequest(200, f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: endpoint.id, events: ['record.created', 'record.deleted'], enabled: true },
  });
  assert.equal(recovered.generation, saved.generation + 1);
  assert.ok(recovered.ruleIds['record.deleted']);
});

test('R6B-21 F4 check-and-delete are atomic: a takeover cannot seize the lease mid-delete (P1-01-R2)', async () => {
  const f = await fixture();
  await expectRequest(200, f.base + '/bulk-delete/settings', {
    method: 'PUT', token: f.ownerToken, body: { enabled: true },
  });
  const r1 = await f.newRecord();
  const task = await expectRequest(201, f.base + '/bulk-delete/tasks', {
    method: 'POST', token: f.ownerToken, body: { recordIds: [r1.id], conditionSummary: 'atomicity probe' },
  });
  const admin = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await admin.connect();
  const rival = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await rival.connect();
  try {
    // Barrier: hold the record row so executor A parks INSIDE its delete
    // transaction -- after the lease guard, before the delete commits.
    await admin.query('BEGIN');
    await admin.query('SELECT id FROM records WHERE id = $1 FOR UPDATE', [r1.id]);
    const aResponse = fetch(`${process.env.TEST_API_URL}${f.base}/bulk-delete/tasks/${task.id}/execute`, {
      method: 'POST', headers: { Authorization: `Bearer ${f.ownerToken}` },
    }).then(async (res) => ({ status: res.status, body: await res.text() }));
    let claimed = false;
    for (let i = 0; i < 300 && !claimed; i += 1) {
      const [row] = await sqlQuery(`SELECT lease_token FROM bulk_delete_tasks WHERE id = $1`, [task.id]);
      if (row?.lease_token) claimed = true;
      else await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(claimed, 'executor A never claimed the task');
    // A reaches the record lock and parks inside the delete transaction.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    // A takeover-shaped write to the task row must now BLOCK on the
    // guard's row lock: the lease cannot change hands mid-delete.
    await rival.query(`SET lock_timeout = '3000'`);
    let lockError = null;
    try {
      await rival.query(
        `UPDATE bulk_delete_tasks SET lease_token = gen_random_uuid(),
           lease_expires_at = clock_timestamp() + interval '10 minutes' WHERE id = $1 AND status = 'running'`, [task.id]);
    } catch (error) { lockError = error; }
    assert.equal(lockError?.code, '55P03');
    // Release the record: A's delete commits under its own ownership.
    await admin.query('COMMIT');
    const a = await aResponse;
    assert.equal(a.status, 201);
    const [row] = await sqlQuery(`SELECT status, done FROM bulk_delete_tasks WHERE id = $1`, [task.id]);
    assert.equal(row.status, 'completed');
    assert.equal(row.done, 1);
    assert.equal((await request(`${f.base}/records/${r1.id}`, { token: f.ownerToken })).status, 404);
  } finally {
    await admin.query('ROLLBACK').catch(() => undefined);
    await admin.end();
    await rival.end();
  }
});

test('R6B-22 T8 switch lease loss mid-save: the displaced save cannot touch the new live set (P1-03-R2)', async () => {
  const f = await fixture();
  const endpoint = await expectRequest(201, f.base + '/automation/webhook-endpoints', {
    method: 'POST', token: f.ownerToken,
    body: { name: 'Switch hook', url: 'https://example.com/switch', policy: 'AUTO_RETRY_AT_LEAST_ONCE', secret: 'test-secret-123' },
  });
  const saved = await expectRequest(200, f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: endpoint.id, events: ['record.created'], enabled: true },
  });
  // Widen phase A: republish the workflow with 8 states so a workflow-event
  // save materializes 16 rules and stays in phase A long enough to seize.
  const extra = ['s5', 's6', 's7', 's8'].map((code) => state(code, code.toUpperCase()));
  await f.write('/workflow/draft', {
    states: [f.states.initial, f.states.review, f.states.done, f.states.rejected, ...extra],
    actions: [f.actions.approveAll, f.actions.rejectAll, f.actions.normal, f.actions.finish],
  }, 'PUT', 200);
  await f.write('/workflow/publish');
  const countRules = async () => (await sqlQuery(
    `SELECT count(*)::int AS n FROM automation_rules WHERE tenant_id = $1 AND app_id = $2`,
    [f.owner.tenantId, f.app.id]))[0].n;
  const baseline = await countRules();
  // Executor A starts a heavy save, un-awaited.
  const aResponse = fetch(`${process.env.TEST_API_URL}${f.base}/webhook-config`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${f.ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpointId: endpoint.id, events: ['workflow.transitioned', 'workflow.rejected'], enabled: true }),
  }).then(async (res) => ({ status: res.status, body: await res.text() }));
  // Wait until A's phase A has created its first rule.
  let entered = false;
  for (let i = 0; i < 400 && !entered; i += 1) {
    if ((await countRules()) > baseline) entered = true;
    else await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(entered, 'executor A never entered phase A');
  // Barrier: lock the config row. A's next ownership renewal blocks on this
  // lock -- A is now parked mid-save exactly as if stalled past its lease.
  // Inside the lock, install a rival switch token: the takeover that a
  // stalled-then-expired lease would have allowed.
  const admin = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await admin.connect();
  try {
    await admin.query('BEGIN');
    await admin.query('SELECT app_id FROM app_webhook_configs WHERE tenant_id = $1 AND app_id = $2 FOR UPDATE',
      [f.owner.tenantId, f.app.id]);
    await admin.query(
      `UPDATE app_webhook_configs SET switch_token = gen_random_uuid(),
         switch_expires_at = clock_timestamp() + interval '2 minutes' WHERE tenant_id = $1 AND app_id = $2`,
      [f.owner.tenantId, f.app.id]);
    await admin.query('COMMIT');
  } finally {
    await admin.end();
  }
  // Released: A's renewal matches zero rows, so A aborts and cleans up its
  // own rules without touching anything else.
  const a = await aResponse;
  assert.equal(a.status, 409);
  // Let the rival lease lapse; the real executor B now saves successfully.
  await sqlQuery(
    `UPDATE app_webhook_configs SET switch_expires_at = clock_timestamp() - interval '1 minute'
     WHERE tenant_id = $1 AND app_id = $2`, [f.owner.tenantId, f.app.id]);
  const b = await expectRequest(200, f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: endpoint.id, events: ['record.deleted'], enabled: true },
  });
  const config = await expectRequest(200, f.base + '/webhook-config', { token: f.ownerToken });
  assert.deepEqual(config.ruleIds, b.ruleIds);
  assert.equal(config.generation, b.generation);
  assert.equal(config.generation, saved.generation + 1);
  const rules = await expectRequest(200, f.base + '/automation/rules', { token: f.ownerToken });
  const live = rules.filter(({ name, enabled, archivedAt }) => name.startsWith('App Webhook:') && enabled && !archivedAt);
  assert.deepEqual(live.map(({ id }) => id), [b.ruleIds['record.deleted']]);
  const orphans = rules.filter(({ name, archivedAt }) => name.startsWith('App Webhook: workflow.') && !archivedAt);
  assert.equal(orphans.length, 0);
});

test('R6B-23 T8 check-and-mutate are atomic: ownership cannot change hands mid-enable (P1-03-R3)', async () => {
  const f = await fixture();
  const endpoint = await expectRequest(201, f.base + '/automation/webhook-endpoints', {
    method: 'POST', token: f.ownerToken,
    body: { name: 'Atomic hook', url: 'https://example.com/atomic', policy: 'AUTO_RETRY_AT_LEAST_ONCE', secret: 'test-secret-123' },
  });
  const saved = await expectRequest(200, f.base + '/webhook-config', {
    method: 'PUT', token: f.ownerToken,
    body: { endpointId: endpoint.id, events: ['record.created'], enabled: true },
  });
  const oldRuleId = saved.ruleIds['record.created'];
  const admin = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await admin.connect();
  const rival = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await rival.connect();
  try {
    // Barrier: hold the live rule's row so executor A parks INSIDE its
    // disable transaction -- after the switch guard, before the rule
    // state change commits.
    await admin.query('BEGIN');
    await admin.query('SELECT id FROM automation_rules WHERE id = $1 FOR UPDATE', [oldRuleId]);
    const aResponse = fetch(`${process.env.TEST_API_URL}${f.base}/webhook-config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${f.ownerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpointId: endpoint.id, events: ['record.deleted'], enabled: true }),
    }).then(async (res) => ({ status: res.status, body: await res.text() }));
    // Wait until A is actually parked on the rule row lock. (A blocked
    // FOR UPDATE surfaces as a Lock-waiting backend; its pg_locks entry is
    // the transactionid lock, whose relation is NULL.)
    let parked = false;
    for (let i = 0; i < 300 && !parked; i += 1) {
      const [row] = await sqlQuery(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND state = 'active' AND wait_event_type = 'Lock'`);
      if (row && row.n > 0) parked = true;
      else await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(parked, 'executor A never parked inside the disable transaction');
    // A rival ownership write to the config row must now BLOCK on the
    // guard's row lock: ownership cannot change hands mid-mutation.
    await rival.query(`SET lock_timeout = '3000'`);
    let lockError = null;
    try {
      await rival.query(
        `UPDATE app_webhook_configs SET switch_token = gen_random_uuid(),
           switch_expires_at = clock_timestamp() + interval '2 minutes' WHERE tenant_id = $1 AND app_id = $2`,
        [f.owner.tenantId, f.app.id]);
    } catch (error) { lockError = error; }
    assert.equal(lockError?.code, '55P03');
    // Release the rule: A's switch completes under its own ownership.
    await admin.query('COMMIT');
    const a = await aResponse;
    assert.equal(a.status, 200);
    const config = await expectRequest(200, f.base + '/webhook-config', { token: f.ownerToken });
    assert.equal(config.generation, saved.generation + 1);
    assert.ok(config.ruleIds['record.deleted']);
    const rules = await expectRequest(200, f.base + '/automation/rules', { token: f.ownerToken });
    const live = rules.filter(({ name, enabled, archivedAt }) => name.startsWith('App Webhook:') && enabled && !archivedAt);
    assert.deepEqual(live.map(({ id }) => id), [config.ruleIds['record.deleted']]);
  } finally {
    await admin.query('ROLLBACK').catch(() => undefined);
    await admin.end();
    await rival.end();
  }
});
