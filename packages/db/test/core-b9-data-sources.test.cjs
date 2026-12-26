'use strict';
// CORE-B9 -- audit U-06 data-source completion batch (six items).
// Item 1: spaces.description (B3 section 7 item 1 / B6 section 6-2).
// Item 2: app icon value domain (B3 section 7 item 2).
// Item 3: per-space app ordering persistence (B3 section 7 item 3).
// Item 4: field help text slot (B5 section 6-2).
// Item 5: member -> spaces payload on the people directory (B5 section 6-1).
// Item 6: app list recordUpdatedAt (B6 section 6-3).
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

test('B9-1 space description: create, patch, list and detail read back the same value', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const created = await expectRequest(201, '/spaces', {
    method: 'POST', token,
    body: { name: 'B9 Space', description: 'Orders and invoices live here.' },
  });
  assert.equal(created.description, 'Orders and invoices live here.');

  const listed = await expectRequest(200, '/spaces', { token });
  const row = listed.find((space) => space.id === created.id);
  assert.ok(row, 'created space must appear in the list');
  assert.equal(row.description, 'Orders and invoices live here.');

  const patched = await expectRequest(200, '/spaces/' + created.id, {
    method: 'PATCH', token, body: { description: 'Updated description.' },
  });
  assert.equal(patched.description, 'Updated description.');

  const detail = await expectRequest(200, '/spaces/' + created.id, { token });
  assert.equal(detail.space.description, 'Updated description.');

  const cleared = await expectRequest(200, '/spaces/' + created.id, {
    method: 'PATCH', token, body: { description: '' },
  });
  assert.equal(cleared.description, '');

  const plain = await expectRequest(201, '/spaces', {
    method: 'POST', token, body: { name: 'B9 Plain Space' },
  });
  assert.equal(plain.description, '', 'description defaults to empty string, never null');
});

test('B9-1 space description: overlong value is rejected', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const result = await request('/spaces', {
    method: 'POST', token, body: { name: 'B9 Long', description: 'x'.repeat(2001) },
  });
  assert.equal(result.status, 400);
});

test('B9-3 space app order: reorder persists to the space detail and the space app list', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token, body: { name: 'B9 Order Space' },
  });
  const mk = async (code, name) => expectRequest(201, '/apps', {
    method: 'POST', token, body: { code, name, spaceId: space.id },
  });
  const alpha = await mk('b9-ord-alpha', 'Alpha');
  const beta = await mk('b9-ord-beta', 'Beta');
  const gamma = await mk('b9-ord-gamma', 'Gamma');

  const before = await expectRequest(200, '/spaces/' + space.id, { token });
  assert.deepEqual(before.apps.map((app) => app.name), ['Alpha', 'Beta', 'Gamma'],
    'unordered apps keep the name order');
  assert.equal(before.apps[0].sortOrder, null);

  const reordered = await expectRequest(200, '/spaces/' + space.id + '/apps/order', {
    method: 'PATCH', token, body: { appIds: [gamma.id, alpha.id, beta.id] },
  });
  assert.equal(reordered.ordered, 3);

  const after = await expectRequest(200, '/spaces/' + space.id, { token });
  assert.deepEqual(after.apps.map((app) => app.name), ['Gamma', 'Alpha', 'Beta']);
  assert.deepEqual(after.apps.map((app) => app.sortOrder), [0, 1, 2]);

  // A fresh session reads the same persisted order back (the value
  // lives in apps.sort_order, not in any client state).
  const freshToken = await login(admin);
  const reread = await expectRequest(200, '/spaces/' + space.id, { token: freshToken });
  assert.deepEqual(reread.apps.map((app) => app.name), ['Gamma', 'Alpha', 'Beta']);
});

test('B9-3 space app order: foreign ids and non-managers are refused', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token, body: { name: 'B9 Order Guard Space' },
  });
  const inside = await expectRequest(201, '/apps', {
    method: 'POST', token, body: { code: 'b9-ord-in', name: 'Inside', spaceId: space.id },
  });
  const outside = await expectRequest(201, '/apps', {
    method: 'POST', token, body: { code: 'b9-ord-out', name: 'Outside' },
  });
  const foreign = await request('/spaces/' + space.id + '/apps/order', {
    method: 'PATCH', token, body: { appIds: [inside.id, outside.id] },
  });
  assert.equal(foreign.status, 400, 'an app from outside the space must be refused');

  const member = await provision({ tenantId: admin.tenantId });
  const memberToken = await login(member);
  await expectRequest(201, '/spaces/' + space.id + '/members', {
    method: 'POST', token, body: { subjectKind: 'user', subjectId: member.userId, role: 'member' },
  });
  const denied = await request('/spaces/' + space.id + '/apps/order', {
    method: 'PATCH', token: memberToken, body: { appIds: [inside.id] },
  });
  assert.equal(denied.status, 404, 'a plain member cannot reorder (metadata managers only)');
});

test('B9-4 field help text: stored on the field, read back, refused on layout fields', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const app = await createApp(token, 'b9-help');
  const field = await expectRequest(201, '/apps/' + app.id + '/fields', {
    method: 'POST', token,
    body: { code: 'subject', name: 'Subject', type: 'text', attributes: { helpText: 'Use the customer code, not the name.' } },
  });
  assert.equal(field.attributes.helpText, 'Use the customer code, not the name.');

  await publish(token, app.id);

  const layout = await request('/apps/' + app.id + '/fields', {
    method: 'POST', token,
    body: { code: 'sep', name: 'Separator', type: 'layout', layoutElement: { kind: 'separator', text: 'sep' }, attributes: { helpText: 'nope' } },
  });
  assert.equal(layout.status, 400, 'layout fields cannot carry help text');

  const tooLong = await request('/apps/' + app.id + '/fields', {
    method: 'POST', token,
    body: { code: 'other', name: 'Other', type: 'text', attributes: { helpText: 'x'.repeat(1001) } },
  });
  assert.equal(tooLong.status, 400, 'help text is capped at 1000 characters');
});

test('B9-5 member spaces payload: membership is listed, members-only names never leak to non-members', async () => {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const alice = await provision({ tenantId: admin.tenantId });
  const bob = await provision({ tenantId: admin.tenantId });
  const aliceToken = await login(alice);
  const bobToken = await login(bob);

  const open = await expectRequest(201, '/spaces', {
    method: 'POST', token: adminToken, body: { name: 'B9 Open Space' },
  });
  const secret = await expectRequest(201, '/spaces', {
    method: 'POST', token: adminToken, body: { name: 'B9 Secret Space', visibility: 'members-only' },
  });
  for (const space of [open, secret]) {
    await expectRequest(201, '/spaces/' + space.id + '/members', {
      method: 'POST', token: adminToken,
      body: { subjectKind: 'user', subjectId: alice.userId, role: 'member' },
    });
  }

  const bobIndex = await expectRequest(200, '/people/members', { token: bobToken });
  const aliceForBob = bobIndex.members.find((member) => member.userId === alice.userId);
  assert.ok(aliceForBob, 'alice must appear in the member index');
  assert.deepEqual(aliceForBob.spaces.map((space) => space.name), ['B9 Open Space'],
    'a non-member viewer sees only the spaces they may enter');

  const aliceIndex = await expectRequest(200, '/people/members', { token: aliceToken });
  const aliceForAlice = aliceIndex.members.find((member) => member.userId === alice.userId);
  assert.deepEqual(aliceForAlice.spaces.map((space) => space.name), ['B9 Open Space', 'B9 Secret Space'],
    'the member herself sees both of her spaces');

  const bobPage = await expectRequest(200, '/people/users/' + alice.userId, { token: bobToken });
  assert.deepEqual(bobPage.profile.spaces.map((space) => space.name), ['B9 Open Space'],
    'the member page applies the same restriction');
});

test('B9-6 app list recordUpdatedAt: follows visible record writes, ignores deleted records', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const app = await createApp(token, 'b9-updated');
  const empty = await createApp(token, 'b9-never-written');
  const title = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);

  const listRow = async (id) => {
    const listed = await expectRequest(200, '/apps', { token });
    return listed.find((entry) => entry.id === id);
  };
  assert.equal((await listRow(app.id)).recordUpdatedAt, null, 'no records yet: null, not the app creation time');
  assert.equal((await listRow(empty.id)).recordUpdatedAt, null);

  const record = await expectRequest(201, '/apps/' + app.id + '/records', {
    method: 'POST', token, body: { data: { [title.fieldId]: 'first' } },
  });
  const afterCreate = (await listRow(app.id)).recordUpdatedAt;
  // The record payload renders updatedAt in PostgreSQL text form while
  // the app list renders ISO; compare the instants (the list value is
  // truncated to milliseconds, the record value carries microseconds).
  assert.ok(Math.abs(new Date(afterCreate).getTime() - new Date(record.updatedAt).getTime()) < 1000,
    'the newest visible record update is reported');

  const updated = await expectRequest(200, '/apps/' + app.id + '/records/' + record.id, {
    method: 'PUT', token, body: { revision: record.revision, data: { [title.fieldId]: 'second' } },
  });
  const afterPatch = (await listRow(app.id)).recordUpdatedAt;
  assert.ok(afterPatch >= afterCreate, 'a record edit advances the timestamp');

  await expectRequest(200, '/apps/' + app.id + '/records/' + record.id, {
    method: 'DELETE', token, body: { revision: updated.revision },
  });
  assert.equal((await listRow(app.id)).recordUpdatedAt, null,
    'soft-deleted records no longer count');
});

test('B9-2 app icon: create and settings accept domain keys, reject free text', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token,
    body: { code: 'b9-icon-app', name: 'Icon App', icon: 'calendar', description: 'Wizard fields' },
  });
  assert.equal(app.icon, 'calendar');
  assert.equal(app.description, 'Wizard fields');

  const bad = await request('/apps', {
    method: 'POST', token, body: { code: 'b9-icon-bad', name: 'Bad Icon', icon: 'rocket' },
  });
  assert.equal(bad.status, 400, 'out-of-domain icon must be refused at create');

  const settings = await expectRequest(200, '/apps/' + app.id + '/settings', {
    method: 'PATCH', token, body: { icon: 'chart' },
  });
  assert.equal(settings.icon, 'chart');

  const badSettings = await request('/apps/' + app.id + '/settings', {
    method: 'PATCH', token, body: { icon: 'not-an-icon' },
  });
  assert.equal(badSettings.status, 400, 'out-of-domain icon must be refused at settings');

  const cleared = await expectRequest(200, '/apps/' + app.id + '/settings', {
    method: 'PATCH', token, body: { icon: null },
  });
  assert.equal(cleared.icon, null);

  const listed = await expectRequest(200, '/apps', { token });
  const row = listed.find((entry) => entry.id === app.id);
  assert.ok(row, 'created app must appear in the app list');
  assert.equal(row.icon, null, 'app list payload carries the icon column');
});
