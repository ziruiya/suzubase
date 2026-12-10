// NB-G01: designer composite save is ONE server transaction.
// POST /apps/:appId/draft/composite applies the designer's multi-write saves
// (field create + layout insert; field PATCH + default list view) inside one
// withTenantTransaction. These tests prove atomicity at the API level: when a
// LATER part fails inside the transaction (after an earlier part already
// wrote), nothing is committed -- the draft reads back unchanged, revision
// counters included -- and when every part is valid all parts land together.
// The failing parts are chosen to pass request-schema validation (valid
// uuids, valid shapes) so the failure happens inside the transaction, not
// before it opens.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

async function fixture(code) {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token, code);
  const first = await addField(token, app.id, 'first', 'text');
  const second = await addField(token, app.id, 'second', 'text');
  await publish(token, app.id);
  return { token, app, first, second };
}

const draft = (token, appId) => expectRequest(200, `/apps/${appId}/draft`, { token });
const composite = (token, appId, body, headers) => request(`/apps/${appId}/draft/composite`, {
  method: 'POST', token, body, headers,
});
// Everything a composite save can touch, for before/after equality.
const snapshot = (d) => ({
  version: d.version, revision: d.revision, layoutRevision: d.layoutRevision,
  fields: d.fields, formLayout: d.formLayout, views: d.views, defaultId: d.defaultId,
});
const fieldName = (d, fieldId) => (d.fields.find((f) => f.fieldId === fieldId)
  ?? d.publishedFields.find((f) => f.fieldId === fieldId))?.name;

test('NB-G01: field create + layout -- invalid layout (second part) rolls back the created field', async () => {
  const { token, app } = await fixture('nbg01-add-fail');
  const before = await draft(token, app.id);
  assert.equal(before.version, null, 'fixture starts with no open draft');
  const fieldId = randomUUID();
  const res = await composite(token, app.id, {
    addField: { fieldId, field: { code: 'third', name: 'third', type: 'text' } },
    // Schema-valid, but names a field that exists in neither the draft nor
    // the request: saveLayout rejects it AFTER addField inserted its row.
    layout: [{ id: randomUUID(), cells: [{ fieldId: randomUUID(), width: 12 }] }],
  });
  assert.equal(res.status, 400, JSON.stringify(res.body));
  const after = await draft(token, app.id);
  assert.deepEqual(snapshot(after), snapshot(before), 'draft must read back exactly as before the request');
  assert.ok(!after.fields.some((f) => f.fieldId === fieldId || f.code === 'third'));
  // The rolled-back id and code are free again: the same create now succeeds.
  const retry = await composite(token, app.id, {
    addField: { fieldId, field: { code: 'third', name: 'third', type: 'text' } },
    layout: [{ id: randomUUID(), cells: [{ fieldId, width: 12 }] }],
  });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
});

test('NB-G01: field create + layout -- stale layout base revision (409) rolls back the created field', async () => {
  const { token, app, first } = await fixture('nbg01-add-409');
  const before = await draft(token, app.id);
  const fieldId = randomUUID();
  const res = await composite(token, app.id, {
    addField: { fieldId, field: { code: 'third', name: 'third', type: 'text' } },
    layout: [{ id: randomUUID(), cells: [{ fieldId: first.fieldId, width: 6 }, { fieldId, width: 6 }] }],
  }, { 'x-draft-layout-base-revision': String(before.layoutRevision + 5) });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, 'DRAFT_CONFLICT');
  assert.deepEqual(snapshot(await draft(token, app.id)), snapshot(before));
});

test('NB-G01: field create + layout -- success applies both parts in one request', async () => {
  const { token, app, first, second } = await fixture('nbg01-add-ok');
  const before = await draft(token, app.id);
  const fieldId = randomUUID();
  const layout = [
    { id: randomUUID(), cells: [{ fieldId: first.fieldId, width: 6 }, { fieldId, width: 6 }] },
    { id: randomUUID(), cells: [{ fieldId: second.fieldId, width: 12 }] },
  ];
  const result = await expectRequest(200, `/apps/${app.id}/draft/composite`, {
    method: 'POST', token, body: { addField: { fieldId, field: { code: 'third', name: 'Third', type: 'text' } }, layout },
  });
  assert.equal(result.field.fieldId, fieldId);
  assert.equal(result.field.name, 'Third');
  const after = await draft(token, app.id);
  assert.equal(after.fields.find((f) => f.fieldId === fieldId)?.code, 'third');
  assert.deepEqual(after.formLayout, layout);
  assert.equal(after.revision, before.revision + 1, 'fields channel advanced once');
  assert.equal(after.layoutRevision, before.layoutRevision + 1, 'layout channel advanced once');
  assert.equal(result.revision, after.revision);
  assert.equal(result.layoutRevision, after.layoutRevision);
  // A client-chosen id can never overwrite an existing field.
  const dup = await composite(token, app.id, {
    addField: { fieldId: first.fieldId, field: { code: 'fourth', name: 'fourth', type: 'text' } },
  });
  assert.equal(dup.status, 409, JSON.stringify(dup.body));
  assert.equal(fieldName(await draft(token, app.id), first.fieldId), 'first');
});

test('NB-G01: field PATCH + list view -- invalid view column (second part) rolls back the PATCH', async () => {
  const { token, app, first } = await fixture('nbg01-edit-fail');
  const before = await draft(token, app.id);
  const res = await composite(token, app.id, {
    editField: { fieldId: first.fieldId, patch: { name: 'Renamed' } },
    // Schema-valid uuid, but no such field: validateView rejects it AFTER
    // editField already wrote the draft row and bumped the revision.
    listView: { value: { name: 'List', columns: [{ fieldId: randomUUID(), width: 160 }], conditions: [] }, makeDefault: true },
  }, { 'x-draft-base-revision': String(before.revision) });
  assert.equal(res.status, 400, JSON.stringify(res.body));
  const after = await draft(token, app.id);
  assert.deepEqual(snapshot(after), snapshot(before), 'draft must read back exactly as before the request');
  assert.equal(fieldName(after, first.fieldId), 'first');
  // The base revision the client holds is still valid: nothing advanced.
  await expectRequest(200, `/apps/${app.id}/draft/fields/${first.fieldId}`, {
    method: 'PATCH', token, body: { name: 'Plain patch' }, headers: { 'x-draft-base-revision': String(before.revision) },
  });
});

test('NB-G01: field PATCH + list view -- unknown view id (404) rolls back the PATCH', async () => {
  const { token, app, first } = await fixture('nbg01-edit-404');
  const before = await draft(token, app.id);
  const res = await composite(token, app.id, {
    editField: { fieldId: first.fieldId, patch: { name: 'Renamed' } },
    listView: { viewId: randomUUID(), value: { name: 'List', columns: [{ fieldId: first.fieldId, width: 160 }], conditions: [] } },
  }, { 'x-draft-base-revision': String(before.revision) });
  assert.equal(res.status, 404, JSON.stringify(res.body));
  assert.deepEqual(snapshot(await draft(token, app.id)), snapshot(before));
});

test('NB-G01: field PATCH + list view -- success applies both parts; hiding then works on the created default view', async () => {
  const { token, app, first, second } = await fixture('nbg01-edit-ok');
  const before = await draft(token, app.id);
  const created = await expectRequest(200, `/apps/${app.id}/draft/composite`, {
    method: 'POST', token, headers: { 'x-draft-base-revision': String(before.revision) },
    body: {
      editField: { fieldId: first.fieldId, patch: { name: 'Shown' } },
      listView: {
        value: { name: 'List', columns: [{ fieldId: first.fieldId, width: 160 }, { fieldId: second.fieldId, width: 160 }], conditions: [] },
        makeDefault: true,
      },
    },
  });
  let after = await draft(token, app.id);
  assert.equal(fieldName(after, first.fieldId), 'Shown');
  const view = after.views.find((v) => v.id === after.defaultId);
  assert.ok(view, 'the created view is the default');
  assert.deepEqual(view.columns.map((c) => c.fieldId), [first.fieldId, second.fieldId]);
  assert.equal(after.revision, before.revision + 1);
  assert.equal(created.revision, after.revision);
  assert.equal(created.views.defaultId, view.id);

  // Second composite on the existing default view: rename + hide `second`.
  await expectRequest(200, `/apps/${app.id}/draft/composite`, {
    method: 'POST', token, headers: { 'x-draft-base-revision': String(after.revision) },
    body: {
      editField: { fieldId: second.fieldId, patch: { name: 'Hidden' } },
      listView: { viewId: view.id, value: { name: 'List', columns: [{ fieldId: first.fieldId, width: 160 }], conditions: [] } },
    },
  });
  after = await draft(token, app.id);
  assert.equal(fieldName(after, second.fieldId), 'Hidden');
  assert.deepEqual(after.views.find((v) => v.id === view.id).columns.map((c) => c.fieldId), [first.fieldId]);
  assert.equal(after.defaultId, view.id);
});

test('NB-G01: composite request guards -- stale fields base revision, invalid header and mixed create/edit write nothing', async () => {
  const { token, app, first } = await fixture('nbg01-guards');
  const before = await draft(token, app.id);
  const stale = await composite(token, app.id, {
    editField: { fieldId: first.fieldId, patch: { name: 'Stale' } },
    listView: { value: { name: 'List', columns: [{ fieldId: first.fieldId, width: 160 }], conditions: [] }, makeDefault: true },
  }, { 'x-draft-base-revision': String(before.revision + 3) });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.code, 'DRAFT_CONFLICT');
  const badHeader = await composite(token, app.id, {
    editField: { fieldId: first.fieldId, patch: { name: 'Blind' } },
  }, { 'x-draft-layout-base-revision': 'abc' });
  assert.equal(badHeader.status, 400, JSON.stringify(badHeader.body));
  const mixed = await composite(token, app.id, {
    addField: { fieldId: randomUUID(), field: { code: 'x', name: 'x', type: 'text' } },
    editField: { fieldId: first.fieldId, patch: { name: 'Mixed' } },
  });
  assert.equal(mixed.status, 400, JSON.stringify(mixed.body));
  const empty = await composite(token, app.id, {});
  assert.equal(empty.status, 400, JSON.stringify(empty.body));
  assert.deepEqual(snapshot(await draft(token, app.id)), snapshot(before));
});
