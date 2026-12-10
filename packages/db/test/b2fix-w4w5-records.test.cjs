const assert = require('node:assert/strict');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish } = require('./support.cjs');

// Batch 2 fix, segment 1 (B0-W4): restoring a record with a Lookup snapshot
// field writes back the snapshot value recorded at the target version (never
// re-derived from today's source); a user's direct write to a snapshot field
// stays 400 and restore keeps the field edit ACL.
test('B2-W4 restore-revision writes back recorded Lookup snapshot values; direct snapshot writes stay 400', async () => {
  const owner = await provision();
  const editorIdentity = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const editor = await login(editorIdentity);
  const user = (identity) => ({ kind: 'user', id: identity.userId });

  const source = await createApp(token, 'b2w4-source');
  const sBase = '/apps/' + source.id;
  const key = await expectRequest(201, sBase + '/fields', {
    token, method: 'POST', body: { code: 'key', name: 'Key', type: 'text', uniqueValue: true },
  });
  const amount = await addField(token, source.id, 'amount', 'number');
  await publish(token, source.id);

  const dest = await createApp(token, 'b2w4-dest');
  const dBase = '/apps/' + dest.id;
  const call = (status, method, path, body, bearer = token) =>
    expectRequest(status, dBase + path, { method, token: bearer, body });
  const local = await addField(token, dest.id, 'key', 'text');
  const copy = await addField(token, dest.id, 'copy', 'number');
  const lookup = await call(201, 'POST', '/fields', { code: 'lookup', name: 'Lookup', type: 'lookup', lookup: {
    appId: source.id, keyFieldId: key.fieldId, localKeyFieldId: local.fieldId,
    copies: [{ sourceFieldId: amount.fieldId, targetFieldId: copy.fieldId }],
  } });
  // The editor may edit records and the local key, but not the snapshot field.
  await call(200, 'PUT', '/draft/acl', {
    app: [
      { action: 'view', subject: user(editorIdentity) }, { action: 'edit', subject: user(editorIdentity) },
    ],
    record: [
      { action: 'view', subject: user(owner), conditions: [] },
      { action: 'edit', subject: user(owner), conditions: [] },
      { action: 'view', subject: user(editorIdentity), conditions: [] },
      { action: 'edit', subject: user(editorIdentity), conditions: [] },
    ],
    field: [
      { fieldId: copy.fieldId, action: 'edit', subject: user(owner) },
    ],
  });
  await publish(token, dest.id);

  const src = (path = '') => sBase + '/records' + path;
  const abc = await expectRequest(201, src(), { token, method: 'POST', body: { data: { [key.fieldId]: 'ABC', [amount.fieldId]: '1.25' } } });
  await expectRequest(201, src(), { token, method: 'POST', body: { data: { [key.fieldId]: 'DEF', [amount.fieldId]: '9' } } });

  // rev 1: snapshot 1.25 from ABC.
  const created = await call(201, 'POST', '/records', { data: { [local.fieldId]: 'ABC' } });
  assert.equal(created.data[copy.fieldId], '1.25');
  const record = '/records/' + created.id;

  // Existing behavior kept: a user's direct write to the snapshot field is 400.
  const direct = await call(400, 'PUT', record, { revision: created.revision, data: { [local.fieldId]: 'ABC', [copy.fieldId]: '7' } });
  assert.match(JSON.stringify(direct), /Lookup snapshot fields are read-only/);
  assert.equal((await call(200, 'GET', record)).revision, created.revision);

  // Source moves on to 3.75; rev 2 = confirmed refresh (same key, new snapshot).
  await expectRequest(200, src('/' + abc.id), { token, method: 'PUT', body: { revision: abc.revision, data: { [key.fieldId]: 'ABC', [amount.fieldId]: '3.75' } } });
  const refreshPath = record + '/lookups/' + lookup.fieldId + '/refresh';
  const preview = await call(200, 'GET', refreshPath);
  const refreshed = await call(201, 'POST', refreshPath, { revision: preview.revision, confirmation: preview.confirmation });
  assert.equal(refreshed.data[copy.fieldId], '3.75');

  // Same-key restore to rev 1: snapshot returns to the recorded 1.25, not the
  // current 3.75 and not today's source value.
  const restored = await call(201, 'POST', record + '/restore-revision', { revision: refreshed.revision, targetRevision: created.revision });
  assert.equal(restored.data[local.fieldId], 'ABC');
  assert.equal(restored.data[copy.fieldId], '1.25');
  assert.equal(restored.revision, refreshed.revision + 1);
  const readBack = await call(200, 'GET', record);
  assert.equal(readBack.data[copy.fieldId], '1.25');
  const history = await call(200, 'GET', record + '/history');
  assert.equal(history.events.at(-1).kind, 'restored');
  assert.equal(history.events.at(-1).restoredFromRevision, created.revision);
  // The restored snapshot stays a snapshot: a refresh offers today's 3.75 against it.
  const after = await call(200, 'GET', refreshPath);
  assert.deepEqual(after.changes, [{ fieldId: copy.fieldId, name: 'copy', current: '1.25', incoming: '3.75' }]);

  // Re-key to DEF (snapshot 9), then restore to rev 1 again: key and snapshot
  // both come back as recorded (ABC / 1.25) although ABC's source now says 3.75.
  const rekeyed = await call(200, 'PUT', record, { revision: readBack.revision, data: { [local.fieldId]: 'DEF' } });
  assert.equal(rekeyed.data[copy.fieldId], '9');
  const restoredAgain = await call(201, 'POST', record + '/restore-revision', { revision: rekeyed.revision, targetRevision: created.revision });
  assert.equal(restoredAgain.data[local.fieldId], 'ABC');
  assert.equal(restoredAgain.data[copy.fieldId], '1.25');
  assert.equal((await call(200, 'GET', record)).data[copy.fieldId], '1.25');
  // The lookup reference followed the restored key back to ABC.
  assert.deepEqual((await call(200, 'GET', refreshPath)).changes,
    [{ fieldId: copy.fieldId, name: 'copy', current: '1.25', incoming: '3.75' }]);

  // Restore keeps the field edit ACL: the editor cannot edit the snapshot field,
  // so restoring a version that writes it is refused and nothing changes.
  const current = await call(200, 'GET', record);
  await call(403, 'POST', record + '/restore-revision', { revision: current.revision, targetRevision: refreshed.revision }, editor);
  const unchanged = await call(200, 'GET', record);
  assert.equal(unchanged.revision, current.revision);
  assert.equal(unchanged.data[copy.fieldId], '1.25');
  // And the editor's direct snapshot write is still the read-only 400.
  await call(400, 'PUT', record, { revision: current.revision, data: { [local.fieldId]: 'ABC', [copy.fieldId]: '7' } }, editor);
});

// Batch 2 fix, segment 1 (B0-W5 remaining half): a record created on schema
// v1 lists related records for a related field added in v2; masked 404 stays
// for unknown fields and for an unviewable related field or local key.
test('B2-W5 related list on a pre-field (older schemaVersion) record returns 200; masked 404 kept', async () => {
  const owner = await provision();
  const hiddenRelated = await provision({ tenantId: owner.tenantId });
  const hiddenKey = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const noRelated = await login(hiddenRelated);
  const noKey = await login(hiddenKey);
  const user = (identity) => ({ kind: 'user', id: identity.userId });

  const source = await createApp(token, 'b2w5-source');
  const sBase = '/apps/' + source.id;
  const match = await addField(token, source.id, 'match', 'text');
  const rank = await addField(token, source.id, 'rank', 'number');
  await publish(token, source.id);

  const dest = await createApp(token, 'b2w5-dest');
  const dBase = '/apps/' + dest.id;
  const call = (status, method, path, body, bearer = token) =>
    expectRequest(status, dBase + path, { method, token: bearer, body });
  const local = await addField(token, dest.id, 'local_key', 'text');
  await publish(token, dest.id);
  const v1Record = await call(201, 'POST', '/records', { data: { [local.fieldId]: 'K' } });
  const v1 = v1Record.schemaVersion;
  assert.ok(Number.isInteger(v1));

  // v2: add the related field; field ACL hides it from one reader and the
  // local key from another.
  const related = await call(201, 'POST', '/fields', { code: 'related', name: 'Related', type: 'related', related: {
    appId: source.id, localFieldId: local.fieldId, matchFieldId: match.fieldId,
    displayFieldIds: [rank.fieldId], sort: { fieldId: rank.fieldId, direction: 'asc' }, pageSize: 10,
  } });
  await call(200, 'PUT', '/draft/acl', {
    app: [{ action: 'view', subject: user(hiddenRelated) }, { action: 'view', subject: user(hiddenKey) }],
    record: [],
    field: [
      { fieldId: related.fieldId, action: 'view', subject: user(owner) },
      { fieldId: related.fieldId, action: 'view', subject: user(hiddenKey) },
      { fieldId: local.fieldId, action: 'view', subject: user(owner) },
      { fieldId: local.fieldId, action: 'view', subject: user(hiddenRelated) },
    ],
  });
  await publish(token, dest.id);
  const fresh = await call(200, 'GET', '/records/' + v1Record.id);
  assert.equal(fresh.schemaVersion, v1, 'the record keeps its original schema version');
  assert.ok(!Object.hasOwn(fresh.data, related.fieldId));

  const sPost = (key, n) => expectRequest(201, sBase + '/records', { token, method: 'POST', body: { data: { [match.fieldId]: key, [rank.fieldId]: String(n) } } });
  await sPost('K', 1);
  await sPost('K', 2);
  await sPost('other', 3);

  const relatedPath = (fieldId) => '/records/' + v1Record.id + '/related/' + fieldId;
  const page = await call(200, 'GET', relatedPath(related.fieldId));
  assert.equal(page.count, '2');
  assert.deepEqual(page.items.map((item) => item[rank.fieldId]), ['1', '2']);
  assert.equal(page.next, null);

  // Masked 404 semantics kept.
  assert.equal((await call(404, 'GET', relatedPath('00000000-0000-4000-8000-000000000000'))).message, '无权限');
  assert.equal((await call(404, 'GET', relatedPath(local.fieldId))).message, '无权限');
  assert.equal((await call(404, 'GET', relatedPath(related.fieldId), undefined, noRelated)).message, '无权限');
  assert.equal((await call(404, 'GET', relatedPath(related.fieldId), undefined, noKey)).message, '无权限');

  // The fixed half stays fixed: editing the v1 record succeeds and bumps its revision.
  const edited = await call(200, 'PUT', '/records/' + v1Record.id, { revision: fresh.revision, data: { [local.fieldId]: 'other' } });
  assert.equal(edited.revision, fresh.revision + 1);
  const rematched = await call(200, 'GET', relatedPath(related.fieldId));
  assert.deepEqual(rematched.items.map((item) => item[rank.fieldId]), ['3']);
});
