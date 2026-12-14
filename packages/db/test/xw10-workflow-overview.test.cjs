const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish } = require('./support.cjs');

test('X-W10: gates, published graph and caller-visible version-pinned counts', async () => {
  const owner = await provision({ isAdmin: true });
  const member = await provision({ tenantId: owner.tenantId });
  const outsider = await provision({ tenantId: owner.tenantId });
  const [token, memberToken, outsiderToken] = await Promise.all([owner, member, outsider].map(login));
  const app = await createApp(token, 'xw10-' + randomUUID().slice(0, 8));
  const base = '/apps/' + app.id;
  await addField(token, app.id, 'title', 'text');
  const write = (status, path, method, body, actor = token) =>
    expectRequest(status, base + path, { token: actor, method, body });
  const read = (status, actor) => expectRequest(status, base + '/workflow/overview', { token: actor });
  const gate = (state) => expectRequest(200, '/tenant/feature-gates/xw10-workflow-diagram-states', {
    token, method: 'PUT', body: { state },
  });
  await write(200, '/draft/acl', 'PUT', {
    app: ['view', 'create'].map((action) => ({ action, subject: { kind: 'user', id: member.userId } })),
    record: [{ action: 'view', subject: { kind: 'creator' }, conditions: [] }],
    field: [],
  });
  await publish(token, app.id);
  const start = { id: randomUUID(), code: 'start', name: 'Start', initial: true, terminal: false, assignees: [] };
  const end = { id: randomUUID(), code: 'end', name: 'End', initial: false, terminal: true, assignees: [] };
  const action = { id: randomUUID(), name: 'Finish', fromStateId: start.id, toStateId: end.id, eventType: 'transitioned' };
  const save = (name) => write(200, '/workflow/draft', 'PUT', {
    states: [{ ...start, name }, end], actions: [{ ...action, conditions: [], assignees: [] }],
  });
  await save(start.name);
  await write(201, '/workflow/publish', 'POST');
  await write(200, '/workflow/enabled', 'PATCH', { enabled: true });
  await write(201, '/records', 'POST', { data: {} });
  const visible = await write(201, '/records', 'POST', { data: {} }, memberToken);

  const hidden = await read(404, token);
  assert.deepEqual(await read(404, memberToken), hidden);
  await gate('preview');
  assert.deepEqual(await read(404, memberToken), hidden);
  assert.equal((await read(200, token)).version, 1);
  await gate('available');
  assert.deepEqual(await read(404, outsiderToken), hidden);
  const space = await expectRequest(201, '/spaces', {
    token, method: 'POST', body: { name: 'Guest space', visibility: 'members-only' },
  });
  const guestSpace = '/spaces/' + space.id + '/guests';
  await expectRequest(200, guestSpace + '/access', { token, method: 'PATCH', body: { enabled: true } });
  const email = 'guest-' + randomUUID() + '@example.test';
  const invitation = await expectRequest(201, guestSpace + '/invitations', { token, method: 'POST', body: { email } });
  const password = 'Guest-Pass-12345';
  await expectRequest(201, '/guest-invitations/accept', {
    method: 'POST', body: { token: invitation.token, displayName: 'Guest', password },
  });
  assert.deepEqual(await read(404, await login({ email, password })), hidden);
  const overview = await read(200, memberToken);
  assert.deepEqual(overview, {
    version: 1,
    states: [end, start].map(({ assignees, ...state }) => ({ ...state, count: Number(state.initial) })),
    actions: [action],
  });
  const list = await expectRequest(200, base + '/records?workflowState=start', { token: memberToken });
  assert.deepEqual(list.items.map(({ id }) => id), [visible.id]);

  await save('New Start');
  assert.deepEqual(await read(200, memberToken), overview);
  await write(201, '/workflow/publish', 'POST');
  const updated = await read(200, memberToken);
  assert.equal(updated.version, 2);
  assert.equal(updated.states.find(({ code }) => code === 'start').name, 'New Start');
  assert.ok(updated.states.every(({ count }) => count === 0));
  await write(201, '/records', 'POST', { data: {} }, memberToken);
  assert.equal((await read(200, memberToken)).states.find(({ code }) => code === 'start').count, 1);
  await gate('deferred');
  assert.deepEqual(await read(404, memberToken), hidden);
  const audit = await expectRequest(200, '/tenant/audit-events?action=feature-gate.state.update', { token });
  assert.equal(audit.items.length, 3);
});
