'use strict';
// B2-B segment 1b: locks the redaction branch of the management exception
// queue (GET /tenant/member-transfer-exceptions). An item whose app/record the
// requesting administrator cannot view is still listed (and stays actionable
// by id), but app name, record id and record number are withheld and the item
// is only marked restricted. A visible item in the same response is the
// control and keeps its details.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { createApp, expectRequest, login, provision } = require('./support.cjs');

function state(code, name, props = {}) {
  return { id: randomUUID(), code, name, initial: false, terminal: false, assignees: [], ...props };
}

// A published workflow app (optionally inside a space) whose initial state is
// assigned to `assigneeId`, with one live record carrying that assignment.
async function assignedRecord(token, assigneeId, code, spaceId) {
  const app = spaceId
    ? await expectRequest(201, '/apps', { method: 'POST', token, body: { code, name: 'App ' + code, spaceId, acceptRestrictedSpacePlacement: true } })
    : await createApp(token, code);
  const base = '/apps/' + app.id;
  const send = (path, body, method = 'POST', status = 201) => expectRequest(status, path, { token, method, body });
  const assigned = state('assigned', 'Assigned', { initial: true, assignees: [{ kind: 'user', id: assigneeId }] });
  await send(base + '/workflow/draft', { states: [assigned], actions: [] }, 'PUT', 200);
  await send(base + '/workflow/publish');
  await send(base + '/workflow/enabled', { enabled: true }, 'PATCH', 200);
  const record = await send(base + '/records', { data: {} });
  return { app, record, base };
}

test('B2B-S1b-01 exception queue redacts app name and record for items the administrator cannot view', async (t) => {
  const admin = await provision({ isAdmin: true });
  const owner = await provision({ tenantId: admin.tenantId });
  const leaver = await provision({ tenantId: admin.tenantId });
  const adminToken = await login(admin);
  const ownerToken = await login(owner);

  // Control item: an app the administrator can view.
  const open = await assignedRecord(adminToken, leaver.userId, 'seg1b-open');
  // Hidden item: an app inside a members-only space the administrator is not
  // a member of. Ground truth: the administrator really has no view access.
  const space = await expectRequest(201, '/spaces', { method: 'POST', token: ownerToken, body: { name: 'Seg1b Vault', visibility: 'members-only' } });
  const hidden = await assignedRecord(ownerToken, leaver.userId, 'seg1b-vault', space.id);
  await expectRequest(404, hidden.base + '/records/' + hidden.record.id, { token: adminToken });
  await expectRequest(200, open.base + '/records/' + open.record.id, { token: adminToken });

  const result = await expectRequest(201, '/tenant/users/' + leaver.userId + '/disable', { method: 'POST', token: adminToken });
  assert.equal(result.status, 'deactivation_pending_transfer');
  assert.deepEqual(result.transfer, { transferred: 0, queued: 2 });

  const queue = await expectRequest(200, '/tenant/member-transfer-exceptions?status=open&userId=' + leaver.userId, { token: adminToken });
  t.diagnostic(JSON.stringify(queue.items));
  assert.equal(queue.items.length, 2, 'the restricted item is still listed, never dropped');

  const visible = queue.items.filter(({ restricted }) => !restricted);
  const redacted = queue.items.filter(({ restricted }) => restricted);
  assert.equal(visible.length, 1);
  assert.equal(redacted.length, 1);

  // Control: full details for the item the administrator can view.
  assert.equal(visible[0].appId, open.app.id);
  assert.equal(visible[0].appName, open.app.name);
  assert.equal(visible[0].recordId, open.record.id);
  assert.equal(visible[0].recordNo, String(open.record.recordNo));

  // Redacted: app name, record id and record number are withheld.
  const item = redacted[0];
  assert.equal(item.restricted, true);
  assert.equal(item.appName, null);
  assert.equal(item.recordId, null);
  assert.equal(item.recordNo, null);
  assert.equal(item.userId, leaver.userId);
  assert.equal(item.reason, 'no_preset_transferee');
  assert.ok(item.id, 'still actionable by exception id');
  // Nothing identifying the hidden record leaks anywhere in the payload.
  const serialized = JSON.stringify(item);
  assert.ok(!serialized.includes(hidden.record.id), 'hidden record id not leaked');
  assert.ok(!serialized.includes(hidden.app.name), 'hidden app name not leaked');
});
