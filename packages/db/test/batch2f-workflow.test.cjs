const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

function state(code, name, props = {}) {
  return { id: randomUUID(), code, name, initial: false, terminal: false, assignees: [], ...props };
}

function transition(name, from, to, props = {}) {
  return { id: randomUUID(), name, fromStateId: from.id, toStateId: to.id, assignees: [], conditions: [], ...props };
}

const userSubject = ({ userId }) => ({ kind: 'user', id: userId });

// Shared fixture: owner (app creator / manager) + one plain member.
// Workflow v1:
//   draft --Submit(required)--> review --Approve(optional)--> done
//   draft --Approve(required)--> done        (same name, other pre-state)
//   draft --Hidden(optional, buttonHidden)--> done
//   review --Send back(disabled)--> draft
async function fixture() {
  const owner = await provision({ isAdmin: true });
  const member = await provision({ tenantId: owner.tenantId });
  const ownerToken = await login(owner);
  const memberToken = await login(member);
  const app = await createApp(ownerToken, 'b2f-' + randomUUID().slice(0, 8));
  const base = '/apps/' + app.id;
  await addField(ownerToken, app.id, 'title', 'text');
  const write = (path, body, method = 'POST', status = 201, token = ownerToken) =>
    expectRequest(status, base + path, { token, body, method });
  await write('/draft/acl', {
    app: ['view', 'edit'].map((action) => ({ action, subject: userSubject(member) })),
    record: [], field: [],
  }, 'PUT', 200);
  await publish(ownerToken, app.id);
  const draft = state('draft', 'Draft', { initial: true, assignees: [{ kind: 'creator' }] });
  const review = state('review', 'Review');
  const done = state('done', 'Done', { terminal: true });
  const submit = transition('Submit', draft, review, { commentMode: 'required' });
  const approveFromDraft = transition('Approve', draft, done, { commentMode: 'required' });
  const approveFromReview = transition('Approve', review, done, { commentMode: 'optional' });
  const hidden = transition('Hidden move', draft, done, { buttonHidden: true });
  const sendBack = transition('Send back', review, draft, { commentMode: 'disabled' });
  await write('/workflow/draft', {
    states: [draft, review, done],
    actions: [submit, approveFromDraft, approveFromReview, hidden, sendBack],
  }, 'PUT', 200);
  await write('/workflow/publish');
  await write('/workflow/enabled', { enabled: true }, 'PATCH', 200);
  const newRecord = async () => write('/records', { data: {} });
  const detail = async (recordId, token = ownerToken) =>
    (await expectRequest(200, `${base}/records/${recordId}/workflow`, { token })).workflow;
  const comments = (recordId, token = ownerToken) =>
    expectRequest(200, `${base}/records/${recordId}/workflow/comments`, { token });
  const history = (recordId, token = ownerToken) =>
    expectRequest(200, `${base}/records/${recordId}/workflow/history`, { token });
  const execute = (recordId, actionId, revision, body = {}, token = ownerToken) =>
    request(`${base}/records/${recordId}/workflow/actions`, {
      method: 'POST', token, body: { action_id: actionId, revision, ...body },
    });
  return {
    owner, member, ownerToken, memberToken, app, base, write, newRecord, detail, comments, history, execute,
    states: { draft, review, done },
    actions: { submit, approveFromDraft, approveFromReview, hidden, sendBack },
  };
}

test('B2F-1 required comment is enforced and lands in the execute transaction', async () => {
  const f = await fixture();
  const record = await f.newRecord();
  const before = await f.detail(record.id);
  // Runtime summary carries the frozen per-(action x pre-state) config.
  const submitChoice = before.actions.find(({ id }) => id === f.actions.submit.id);
  assert.equal(submitChoice.commentMode, 'required');
  assert.equal(submitChoice.buttonHidden, false);
  const hiddenChoice = before.actions.find(({ id }) => id === f.actions.hidden.id);
  assert.equal(hiddenChoice.buttonHidden, true);
  assert.equal(hiddenChoice.commentMode, 'optional');
  // The runtime graph is the record's bound version graph.
  assert.equal(before.graph.version, 1);
  assert.equal(before.graph.states.length, 3);
  assert.ok(before.graph.actions.some(({ id }) => id === f.actions.submit.id));

  // Required without a comment: 400, no transition, no comment row.
  const denied = await f.execute(record.id, f.actions.submit.id, record.revision);
  assert.equal(denied.status, 400);
  assert.match(JSON.stringify(denied.body), /WORKFLOW_COMMENT_REQUIRED/);
  assert.equal((await f.detail(record.id)).state.code, 'draft');
  assert.deepEqual(await f.comments(record.id), []);

  // With a comment: the transition and the comment commit together and
  // the comment is linked to the workflow event of the transition.
  const done = await f.execute(record.id, f.actions.submit.id, record.revision, { comment: 'checked the figures' });
  assert.equal(done.status, 201);
  assert.equal(done.body.state.code, 'review');
  const rows = await f.comments(record.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].body, 'checked the figures');
  assert.equal(rows[0].actionName, 'Submit');
  assert.ok(rows[0].eventId);
  assert.equal(rows[0].redacted, false);
  const events = await f.history(record.id);
  const actionEvent = events.find(({ kind, action }) => kind === 'workflow-action' && action === 'Submit');
  assert.ok(actionEvent);
  assert.equal(actionEvent.comment?.id, rows[0].id);
  assert.equal(actionEvent.comment?.body, 'checked the figures');

  // A stale-revision execution fails and writes no comment either.
  const stale = await f.execute(record.id, f.actions.approveFromReview.id, record.revision, { comment: 'stale attempt' });
  assert.equal(stale.status, 409);
  assert.equal((await f.comments(record.id)).length, 1);
  assert.equal((await f.detail(record.id)).state.code, 'review');
});

test('B2F-2 disabled mode rejects comments; granularity is action name x pre-state', async () => {
  const f = await fixture();
  const record = await f.newRecord();
  const submitted = await f.execute(record.id, f.actions.submit.id, record.revision, { comment: 'go' });
  assert.equal(submitted.status, 201);

  // Disabled action with a comment: 400 and nothing moves.
  const withComment = await f.execute(record.id, f.actions.sendBack.id, submitted.body.revision, { comment: 'not allowed' });
  assert.equal(withComment.status, 400);
  assert.match(JSON.stringify(withComment.body), /WORKFLOW_COMMENT_DISABLED/);
  assert.equal((await f.detail(record.id)).state.code, 'review');
  // Without a comment it runs.
  const back = await f.execute(record.id, f.actions.sendBack.id, submitted.body.revision);
  assert.equal(back.status, 201);
  assert.equal(back.body.state.code, 'draft');

  // Same action name 'Approve': from draft it is required...
  const denied = await f.execute(record.id, f.actions.approveFromDraft.id, back.body.revision);
  assert.equal(denied.status, 400);
  assert.match(JSON.stringify(denied.body), /WORKFLOW_COMMENT_REQUIRED/);
  // ...from review the same-named action is optional.
  const second = await f.newRecord();
  const sub2 = await f.execute(second.id, f.actions.submit.id, second.revision, { comment: 'go' });
  assert.equal(sub2.status, 201);
  const approved = await f.execute(second.id, f.actions.approveFromReview.id, sub2.body.revision);
  assert.equal(approved.status, 201);
  assert.equal(approved.body.state.code, 'done');
});

test('B2F-3 comments are immutable: corrections append, redaction is manager-only', async () => {
  const f = await fixture();
  const record = await f.newRecord();
  const submitted = await f.execute(record.id, f.actions.submit.id, record.revision, { comment: 'original wording' });
  assert.equal(submitted.status, 201);
  const [original] = await f.comments(record.id);
  const root = `${f.base}/records/${record.id}/workflow/comments`;

  // No in-place edit or delete routes exist for comments.
  assert.equal((await request(`${root}/${original.id}`, { method: 'PUT', token: f.ownerToken, body: { body: 'edited' } })).status, 404);
  assert.equal((await request(`${root}/${original.id}`, { method: 'DELETE', token: f.ownerToken })).status, 404);

  // A non-author, non-manager member cannot append a correction.
  const forbidden = await request(`${root}/${original.id}/corrections`, {
    method: 'POST', token: f.memberToken, body: { body: 'member correction', reason: 'member reason' },
  });
  assert.equal(forbidden.status, 403);

  // The author appends a correction; the original row is preserved.
  const correction = await expectRequest(201, `${root}/${original.id}/corrections`, {
    method: 'POST', token: f.ownerToken, body: { body: 'corrected wording', reason: 'typo in the amount' },
  });
  assert.equal(correction.correctionOf, original.id);
  assert.equal(correction.correctionReason, 'typo in the amount');
  const rows = await f.comments(record.id);
  assert.equal(rows.length, 2);
  assert.equal(rows.find(({ id }) => id === original.id).body, 'original wording');
  assert.equal(rows.find(({ id }) => id === correction.id).body, 'corrected wording');

  // A non-manager cannot redact; the manager can, and the row survives
  // with its body wiped. A second redaction conflicts; a redacted
  // comment cannot be corrected.
  const memberRedact = await request(`${root}/${original.id}/redact`, {
    method: 'POST', token: f.memberToken, body: { reason: 'privacy' },
  });
  assert.equal(memberRedact.status, 403);
  const redacted = await expectRequest(201, `${root}/${original.id}/redact`, {
    method: 'POST', token: f.ownerToken, body: { reason: 'privacy request' },
  });
  assert.deepEqual(redacted, { redacted: true });
  const after = await f.comments(record.id);
  const wiped = after.find(({ id }) => id === original.id);
  assert.equal(wiped.body, null);
  assert.equal(wiped.redacted, true);
  assert.equal(wiped.authorId, f.owner.userId);
  const again = await request(`${root}/${original.id}/redact`, {
    method: 'POST', token: f.ownerToken, body: { reason: 'again' },
  });
  assert.equal(again.status, 409);
  const correctRedacted = await request(`${root}/${original.id}/corrections`, {
    method: 'POST', token: f.ownerToken, body: { body: 'too late', reason: 'n/a' },
  });
  assert.equal(correctRedacted.status, 400);
});

test('B2F-4 records stay bound to their workflow version graph after a new publish', async () => {
  const f = await fixture();
  const record = await f.newRecord();
  const fresh = state('fresh', 'Fresh', { initial: true, assignees: [{ kind: 'creator' }] });
  await f.write('/workflow/draft', { states: [fresh], actions: [] }, 'PUT', 200);
  await f.write('/workflow/publish');
  const bound = await f.detail(record.id);
  assert.equal(bound.version, 1);
  assert.equal(bound.graph.version, 1);
  assert.equal(bound.graph.states.length, 3);
  const created = await f.newRecord();
  const current = await f.detail(created.id);
  assert.equal(current.version, 2);
  assert.equal(current.graph.version, 2);
  assert.equal(current.graph.states.length, 1);
});

test('B2F-5 batch execution applies the same comment contract per item', async () => {
  const f = await fixture();
  const first = await f.newRecord();
  const second = await f.newRecord();
  const result = await expectRequest(201, `${f.base}/workflow/batch-actions`, {
    method: 'POST', token: f.ownerToken,
    body: {
      actionId: f.actions.submit.id,
      items: [
        { recordId: first.id, revision: first.revision, comment: 'batch ok' },
        { recordId: second.id, revision: second.revision },
      ],
    },
  });
  assert.deepEqual(result.results.map(({ recordId, status }) => [recordId, status]), [
    [first.id, 'done'], [second.id, 'failed'],
  ]);
  assert.match(result.results[1].error, /WORKFLOW_COMMENT_REQUIRED/);
  assert.deepEqual(result.summary, { done: 1, alreadyDone: 0, countersignPending: 0, failed: 1 });
  assert.equal((await f.comments(first.id)).length, 1);
  assert.deepEqual(await f.comments(second.id), []);
  assert.equal((await f.detail(first.id)).state.code, 'review');
  assert.equal((await f.detail(second.id)).state.code, 'draft');
});

test('B2F-6 countersign votes follow the same contract; partial-vote comments bind to the instance', async () => {
  const owner = await provision({ isAdmin: true });
  const a = await provision({ tenantId: owner.tenantId });
  const b = await provision({ tenantId: owner.tenantId });
  const ownerToken = await login(owner);
  const aToken = await login(a);
  const bToken = await login(b);
  const app = await createApp(ownerToken, 'b2f-cs-' + randomUUID().slice(0, 8));
  const base = '/apps/' + app.id;
  await addField(ownerToken, app.id, 'title', 'text');
  const write = (path, body, method = 'POST', status = 201, token = ownerToken) =>
    expectRequest(status, base + path, { token, body, method });
  await write('/draft/acl', {
    app: [
      ...['view', 'create', 'edit', 'delete', 'import', 'export', 'manage'].map((action) => ({ action, subject: userSubject(owner) })),
      ...[a, b].flatMap((member) => ['view', 'create', 'edit'].map((action) => ({ action, subject: userSubject(member) }))),
    ],
    record: [
      ...['view', 'edit', 'delete'].map((action) => ({ action, subject: userSubject(owner), conditions: [] })),
      ...[a, b].flatMap((member) => ['view', 'edit'].map((action) => ({ action, subject: userSubject(member), conditions: [] }))),
    ],
    field: [],
  }, 'PUT', 200);
  await publish(ownerToken, app.id);
  const draft = state('draft', 'Draft', {
    initial: true, assignees: [userSubject(a), userSubject(b)],
  });
  const review = state('review', 'Review');
  const signAll = transition('Sign off', draft, review, { executorMode: 'all', commentMode: 'required' });
  await write('/workflow/draft', { states: [draft, review], actions: [signAll] }, 'PUT', 200);
  await write('/workflow/publish');
  await write('/workflow/enabled', { enabled: true }, 'PATCH', 200);
  const record = await write('/records', { data: {} });
  const root = `${base}/records/${record.id}/workflow`;
  const execute = (token, body = {}) => request(`${root}/actions`, {
    method: 'POST', token, body: { action_id: signAll.id, revision: record.revision, ...body },
  });
  const comments = () => expectRequest(200, `${root}/comments`, { token: ownerToken });

  // A vote without the required comment is refused before any vote lands.
  const denied = await execute(aToken);
  assert.equal(denied.status, 400);
  assert.match(JSON.stringify(denied.body), /WORKFLOW_COMMENT_REQUIRED/);
  assert.deepEqual(await comments(), []);

  // Partial votes: the record does not move; each comment binds to the
  // countersign instance (no workflow event exists yet).
  const voteA = await execute(aToken, { comment: 'agree from A' });
  assert.equal(voteA.status, 201);
  assert.equal(voteA.body.countersign.status, 'open');
  const voteB = await execute(bToken, { comment: 'agree from B' });
  assert.equal(voteB.status, 201);
  assert.equal(voteB.body.countersign.status, 'open');
  const partial = await comments();
  assert.equal(partial.length, 2);
  assert.ok(partial.every(({ eventId }) => eventId === null));
  assert.deepEqual(partial.map(({ body }) => body).sort(), ['agree from A', 'agree from B']);

  // The completing vote transitions and its comment binds to the event.
  const voteOwner = await execute(ownerToken, { comment: 'final approval' });
  assert.equal(voteOwner.status, 201);
  assert.equal(voteOwner.body.countersign.status, 'completed');
  assert.equal(voteOwner.body.state.code, 'review');
  const all = await comments();
  assert.equal(all.length, 3);
  const final = all.find(({ body }) => body === 'final approval');
  assert.ok(final.eventId);
  const events = await expectRequest(200, `${root}/history`, { token: ownerToken });
  const actionEvent = events.find(({ kind }) => kind === 'workflow-action');
  assert.equal(actionEvent.comment?.body, 'final approval');
});
