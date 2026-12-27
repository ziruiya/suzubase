// B11: transition paths must honor the TARGET state's assignee rules.
// Before this batch every transition path resolved assignees from
// action.assignees only, so a workflow configured kintone-style
// (assignees on the state) silently arrived as 担当者：なし.
// Contract under test: state rules non-empty -> state wins; state rules
// empty -> action rules remain the fallback; initial-state attach and
// the action-carried G2-06 contract are unchanged.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { createApp, expectRequest, login, provision, publish } = require('./support.cjs');

function state(code, name, props = {}) {
  return { id: randomUUID(), code, name, initial: false, terminal: false, assignees: [], ...props };
}

function transition(name, from, to, props = {}) {
  return { id: randomUUID(), name, fromStateId: from.id, toStateId: to.id, assignees: [], conditions: [], ...props };
}

async function fixture() {
  const owner = await provision();
  const supervisor = await provision({ tenantId: owner.tenantId });
  const manager = await provision({ tenantId: owner.tenantId });
  const checker = await provision({ tenantId: owner.tenantId });
  const tokens = {
    owner: await login(owner), supervisor: await login(supervisor),
    manager: await login(manager), checker: await login(checker),
  };
  const app = await createApp(tokens.owner, 'b11-' + randomUUID().slice(0, 8));
  const base = '/apps/' + app.id;
  const write = (path, body, method = 'POST', status = 201, token = tokens.owner) =>
    expectRequest(status, base + path, { token, body, method });
  await write('/draft/acl', {
    app: [supervisor, manager, checker].flatMap(({ userId }) =>
      ['view', 'edit'].map((action) => ({ action, subject: { kind: 'user', id: userId } }))),
    record: [], field: [],
  }, 'PUT', 200);
  await publish(tokens.owner, app.id);
  const enableWorkflow = async (graph) => {
    await write('/workflow/draft', graph, 'PUT', 200);
    await write('/workflow/publish');
    await write('/workflow/enabled', { enabled: true }, 'PATCH', 200);
  };
  const newRecord = async () => write('/records', { data: {} });
  const run = (record, action, token = tokens.owner) =>
    write('/records/' + record.id + '/workflow/actions',
      { action_id: action.id, revision: record.revision }, 'POST', 201, token);
  const read = async (record, token = tokens.owner) =>
    (await expectRequest(200, base + '/records/' + record.id + '/workflow', { token })).workflow;
  return { owner, supervisor, manager, checker, tokens, app, base, write, enableWorkflow, newRecord, run, read };
}

test('B11-01 state user rule resolves on transition when the action carries none', async () => {
  const f = await fixture();
  const initial = state('applicant', 'Applicant', { initial: true, assignees: [{ kind: 'creator' }] });
  const review = state('review', 'Review', { assignees: [{ kind: 'user', id: f.supervisor.userId }] });
  const done = state('done', 'Complete', { terminal: true });
  const submit = transition('Submit', initial, review);
  await f.enableWorkflow({ states: [initial, review, done], actions: [submit] });
  const record = await f.newRecord();
  assert.deepEqual((await f.read(record)).assignees.map(({ id }) => id), [f.owner.userId]);
  const moved = await f.run(record, submit);
  assert.equal(moved.state.code, 'review');
  assert.deepEqual(moved.assigneeIds, [f.supervisor.userId]);
  assert.deepEqual((await f.read(record, f.tokens.supervisor)).assignees.map(({ id }) => id),
    [f.supervisor.userId]);
});

test('B11-02 state creator rule resolves to the record creator, not the executor', async () => {
  const f = await fixture();
  const initial = state('applicant', 'Applicant', {
    initial: true, assignees: [{ kind: 'user', id: f.manager.userId }],
  });
  const review = state('review', 'Review', { assignees: [{ kind: 'creator' }] });
  const done = state('done', 'Complete', { terminal: true });
  const submit = transition('Submit', initial, review);
  await f.enableWorkflow({ states: [initial, review, done], actions: [submit] });
  const record = await f.newRecord();
  assert.deepEqual((await f.read(record)).assignees.map(({ id }) => id), [f.manager.userId]);
  // The manager executes; the creator rule must still resolve to the owner
  // who created the record.
  const moved = await f.run(record, submit, f.tokens.manager);
  assert.equal(moved.state.code, 'review');
  assert.deepEqual(moved.assigneeIds, [f.owner.userId]);
});

test('B11-03 state rules win over action rules when both are configured', async () => {
  const f = await fixture();
  const initial = state('applicant', 'Applicant', { initial: true, assignees: [{ kind: 'creator' }] });
  const review = state('review', 'Review', { assignees: [{ kind: 'user', id: f.supervisor.userId }] });
  const done = state('done', 'Complete', { terminal: true });
  const submit = transition('Submit', initial, review, {
    assignees: [{ kind: 'user', id: f.manager.userId }],
  });
  await f.enableWorkflow({ states: [initial, review, done], actions: [submit] });
  const record = await f.newRecord();
  const moved = await f.run(record, submit);
  assert.equal(moved.state.code, 'review');
  assert.deepEqual(moved.assigneeIds, [f.supervisor.userId]);
});

test('B11-04 countersign (executorMode=all) completion honors the target state rules', async () => {
  const f = await fixture();
  const initial = state('draft', 'Draft', {
    initial: true,
    assignees: [{ kind: 'user', id: f.supervisor.userId }, { kind: 'user', id: f.manager.userId }],
  });
  const review = state('review', 'Review', { assignees: [{ kind: 'user', id: f.checker.userId }] });
  const signAll = transition('Sign off', initial, review, { executorMode: 'all' });
  await f.enableWorkflow({ states: [initial, review], actions: [signAll] });
  const record = await f.newRecord();
  const execute = (token) => f.write('/records/' + record.id + '/workflow/actions',
    { action_id: signAll.id, revision: record.revision }, 'POST', 201, token);
  const voteSupervisor = await execute(f.tokens.supervisor);
  assert.equal(voteSupervisor.countersign.status, 'open');
  assert.equal(voteSupervisor.state.code, 'draft');
  const voteManager = await execute(f.tokens.manager);
  assert.equal(voteManager.countersign.status, 'open');
  // The app manager (owner) is part of the frozen executor set, as in B2F-6.
  const voteOwner = await execute(f.tokens.owner);
  assert.equal(voteOwner.countersign.status, 'completed');
  assert.equal(voteOwner.state.code, 'review');
  assert.deepEqual(voteOwner.assigneeIds, [f.checker.userId]);
});

test('B11-05 initial-state attach and action fallback are unchanged', async () => {
  const f = await fixture();
  // Part A: initial state rules still resolve at record creation.
  const initial = state('applicant', 'Applicant', {
    initial: true, assignees: [{ kind: 'user', id: f.supervisor.userId }],
  });
  const review = state('review', 'Review');
  const done = state('done', 'Complete', { terminal: true });
  const submit = transition('Submit', initial, review, {
    assignees: [{ kind: 'user', id: f.manager.userId }],
  });
  await f.enableWorkflow({ states: [initial, review, done], actions: [submit] });
  const record = await f.newRecord();
  assert.deepEqual((await f.read(record)).assignees.map(({ id }) => id), [f.supervisor.userId]);
  // Part B: a target state with no rules still falls back to the action's
  // rules (the G2-06 action-carried contract).
  const moved = await f.run(record, submit, f.tokens.supervisor);
  assert.equal(moved.state.code, 'review');
  assert.deepEqual(moved.assigneeIds, [f.manager.userId]);
});
