const assert = require('node:assert/strict');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish } = require('./support.cjs');

test('G2-08 comments are ACL-scoped, preserve structured mentions and retain a deletion event', async (t) => {
  const owner = await provision();
  const author = await provision({ tenantId: owner.tenantId });
  const peer = await provision({ tenantId: owner.tenantId });
  const outsider = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const authorToken = await login(author);
  const peerToken = await login(peer);
  const outsiderToken = await login(outsider);
  const app = await createApp(token, 'comments');
  const root = '/apps/' + app.id;
  const write = (path, body, method = 'POST', status = 201, bearer = token) =>
    expectRequest(status, root + path, { token: bearer, body, method });
  await write('/draft/acl', { app: [author, peer].map(({ userId }) => ({ action: 'view', subject: { kind: 'user', id: userId } })),
    record: [], field: [] }, 'PUT', 200);
  await publish(token, app.id);
  const record = await write('/records', { data: {} });
  const entry = '/records/' + record.id;
  const path = entry + '/comments';
  await write(path, undefined, 'GET', 404, outsiderToken);
  const content = { parts: [
    { kind: 'text', text: 'Please look <%> ' }, { kind: 'mention', userId: peer.userId },
    { kind: 'text', text: ' text @[' + outsider.userId + ']' },
  ] };
  const created = await write(path, content, 'POST', 201, authorToken);
  const visible = (await write(path, undefined, 'GET', 200, peerToken)).items[0];
  assert.equal(visible.canDelete, false);
  assert.deepEqual(visible.parts, [content.parts[0], { ...content.parts[1], name: peer.email }, content.parts[2]]);
  await write(path + '/' + created.id, undefined, 'DELETE', 404, peerToken);

  await write('/settings', { commentsEnabled: false }, 'PATCH', 200);
  await write(path, undefined, 'GET', 403, authorToken);
  await write(path, content, 'POST', 403, authorToken);
  await write('/settings', { commentsEnabled: true }, 'PATCH', 200);
  assert.equal((await write(path, undefined, 'GET', 200, authorToken)).items.length, 1);
  const removed = await write(path + '/' + created.id, undefined, 'DELETE', 200, authorToken);
  const deleted = (await write(path, undefined, 'GET', 200)).items[0];
  assert.equal(deleted.deleted, true);
  assert.deepEqual(deleted.parts, []);
  const history = await write(entry + '/history', undefined, 'GET', 200);
  const evidence = history.events.filter(({ objectId }) => objectId === created.id);
  assert.deepEqual(evidence.map(({ kind, objectType, recordRevision }) => [kind, objectType, recordRevision]),
    [['comment-created', 'comment', created.revision], ['comment-deleted', 'comment', removed.revision]]);
  assert.ok(!JSON.stringify(history).includes('Please look'));
  t.diagnostic(JSON.stringify({ created, removed, deleted, structuredMention: visible.parts[1] }));
});


test('N1 replies share the record ACL and keep sanitized formatting alongside mentions', async () => {
  const owner = await provision();
  const reader = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const readerToken = await login(reader);
  const app = await createApp(token, 'comment-threads');
  const field = await addField(token, app.id, 'visibility', 'text');
  const root = '/apps/' + app.id;
  const send = (status, path, method, body, bearer = token) =>
    expectRequest(status, root + path, { method, body, token: bearer });
  const recordPath = async (visibility) => {
    const record = await send(201, '/records', 'POST', { data: { [field.fieldId]: visibility } });
    return '/records/' + record.id + '/comments';
  };
  // Fixture order (round 3): publish the schema first, then a draft ACL that also
  // grants the owner create/edit (admins do not bypass ACL), publish the ACL, and
  // only then create the records the ACL governs.
  await publish(token, app.id);
  const subject = { kind: 'user', id: reader.userId };
  const ownerSubject = { kind: 'user', id: owner.userId };
  await send(200, '/draft/acl', 'PUT', {
    app: [
      { action: 'view', subject },
      { action: 'create', subject: ownerSubject },
      { action: 'edit', subject: ownerSubject },
    ],
    record: [
      { action: 'view', subject, conditions: [{ fieldId: field.fieldId, operator: 'eq', value: 'visible' }] },
      { action: 'view', subject: ownerSubject, conditions: [] },
      { action: 'edit', subject: ownerSubject, conditions: [] },
    ],
    field: [],
  });
  await publish(token, app.id);
  const path = await recordPath('visible');
  const hidden = await recordPath('hidden');
  const plain = { parts: [{ kind: 'text', text: 'Parent' }] };
  const parent = await send(201, path, 'POST', plain);
  const hiddenParent = await send(201, hidden, 'POST', plain);
  const hiddenReply = await send(201, hidden, 'POST', { ...plain, parentId: hiddenParent.id });
  await send(400, hidden, 'POST', { ...plain, parentId: parent.id });
  await send(400, path, 'POST', { ...plain, parentId: hiddenParent.id }, readerToken);

  const reply = await send(201, path, 'POST', { parentId: parent.id, parts: [
    { kind: 'text', text: 'Before ' },
    { kind: 'formatted', html: '<p onclick="evil()"><strong>Bold</strong><script>evil()</script></p><ul><li><a href="https://example.test" onmouseover="evil()">Link</a></li></ul>' },
    { kind: 'mention', userId: owner.userId },
    { kind: 'text', text: ' after' },
  ] }, readerToken);
  await send(400, path, 'POST', { ...plain, parentId: reply.id }, readerToken);
  const visible = (await send(200, path, 'GET', undefined, readerToken)).items;
  assert.equal(visible.find(({ id }) => id === parent.id).parentId, null);
  const linked = visible.find(({ id }) => id === reply.id);
  assert.equal(linked.parentId, parent.id);
  assert.deepEqual(linked.parts, [
    { kind: 'text', text: 'Before ' },
    { kind: 'formatted', html: '<p><strong>Bold</strong></p><ul><li><a href="https://example.test">Link</a></li></ul>' },
    { kind: 'mention', userId: owner.userId, name: owner.email },
    { kind: 'text', text: ' after' },
  ]);
  assert.ok((await send(200, hidden, 'GET')).items.some(({ id }) => id === hiddenReply.id));
  await send(404, hidden, 'GET', undefined, readerToken);
  await send(404, hidden + '?after=' + hiddenReply.id, 'GET', undefined, readerToken);
  await send(404, hidden, 'POST', { ...plain, parentId: hiddenParent.id }, readerToken);

  await send(200, path + '/' + parent.id, 'DELETE');
  await send(400, path, 'POST', { ...plain, parentId: parent.id }, readerToken);
  const thread = (await send(200, path, 'GET', undefined, readerToken)).items;
  assert.equal(thread.find(({ id }) => id === parent.id).deleted, true);
  assert.equal(thread.find(({ id }) => id === reply.id).parentId, parent.id);
});
