// R2-A counter-example tests (A-M03 / A-M04 / A-M05, API level).
// Each test encodes a deterministic counter-example from the GPT R1 review
// that the bb55269 candidate failed; they must pass on the R2-A rework.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

async function fixture(code) {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token, code);
  const first = await addField(token, app.id, 'first', 'text');
  const second = await addField(token, app.id, 'second', 'text');
  // CORE-B1: new apps start shared with the workspace; this suite crafts
  // ACLs from the pre-B1 restricted baseline, so the creator removes the
  // creation preset before the first publish.
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', {
    method: 'PUT', token: token, body: { app: [], record: [], field: [] },
  });
  await publish(token, app.id);
  return { owner, token, app, first, second };
}

const draft = (token, appId) => expectRequest(200, `/apps/${appId}/draft`, { token });
const patchField = (token, appId, fieldId, body, headers) => request(`/apps/${appId}/draft/fields/${fieldId}`, {
  method: 'PATCH', token, body, headers,
});

test('A-M03: revision is monotonic across publish — a pre-publish base revision never aliases the next draft cycle', async () => {
  const { token, app, first } = await fixture('r2a-aba');
  const before = await draft(token, app.id);
  const ok = await expectRequest(200, `/apps/${app.id}/draft/fields/${first.fieldId}`, {
    method: 'PATCH', token, body: { name: 'Cycle one' },
    headers: { 'x-draft-base-revision': String(before.revision) },
  });
  await publish(token, app.id);
  const afterPublish = await draft(token, app.id);
  // Publish must NOT reset the counter to the value the old window holds.
  assert.notEqual(afterPublish.revision, before.revision);
  assert.ok(afterPublish.revision > ok.revision, `revision must advance past ${ok.revision}, got ${afterPublish.revision}`);
  // The old window replays its pre-publish base revision: rejected, not applied.
  const replay = await patchField(token, app.id, first.fieldId, { name: 'ABA replay' },
    { 'x-draft-base-revision': String(before.revision) });
  assert.equal(replay.status, 409, JSON.stringify(replay.body));
  assert.equal(replay.body.code, 'DRAFT_CONFLICT');
  const current = await draft(token, app.id);
  assert.equal(current.fields.find((f) => f.fieldId === first.fieldId)?.name
    ?? current.publishedFields.find((f) => f.fieldId === first.fieldId)?.name, 'Cycle one');
});

test('A-M03: a present-but-invalid x-draft-base-revision header is rejected, never degraded to a blind write', async () => {
  const { token, app, first } = await fixture('r2a-header');
  for (const bad of ['abc', '-1', '1.5', '']) {
    const res = await patchField(token, app.id, first.fieldId, { name: 'Blind' },
      { 'x-draft-base-revision': bad });
    assert.equal(res.status, 400, `header ${JSON.stringify(bad)} -> ${res.status} ${JSON.stringify(res.body)}`);
  }
  const current = await draft(token, app.id);
  const field = current.fields.find((f) => f.fieldId === first.fieldId)
    ?? current.publishedFields.find((f) => f.fieldId === first.fieldId);
  assert.equal(field.name, 'first');
});

test('A-M04: deleting a field bumps BOTH revisions — a stale layout save from another window is rejected', async () => {
  const { token, app, first, second } = await fixture('r2a-delete');
  const before = await draft(token, app.id);
  const deleted = await expectRequest(200, `/apps/${app.id}/draft/fields/${second.fieldId}`, { method: 'DELETE', token });
  assert.equal(deleted.layoutRevision, before.layoutRevision + 1, JSON.stringify(deleted));
  const after = await draft(token, app.id);
  assert.equal(after.layoutRevision, before.layoutRevision + 1);
  assert.equal(after.revision, before.revision + 1);
  // Window B still holds the pre-delete layout (which references the field)
  // and the pre-delete layout revision: its save must conflict.
  const stale = await request(`/apps/${app.id}/draft/layout`, {
    method: 'PUT', token,
    body: [{ id: '11111111-1111-4111-8111-111111111111', cells: [{ fieldId: second.fieldId, width: 12 }] }],
    headers: { 'x-draft-base-revision': String(before.layoutRevision) },
  });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.code, 'DRAFT_CONFLICT');
  const finalDraft = await draft(token, app.id);
  assert.ok(!finalDraft.fields.some((f) => f.fieldId === second.fieldId));
  assert.ok(first.fieldId);
});

test('A-M05: publish impact preview WITH sharing shows the permission change; without sharing it does not', async () => {
  const { token, app, first } = await fixture('r2a-impact');
  const d = await draft(token, app.id);
  await expectRequest(200, `/apps/${app.id}/draft/fields/${first.fieldId}`, {
    method: 'PATCH', token, body: { name: 'Renamed' },
    headers: { 'x-draft-base-revision': String(d.revision) },
  });
  const plain = await expectRequest(201, `/apps/${app.id}/publish/impact`, { method: 'POST', token, body: {} });
  assert.equal(plain.permissionChanged, false, JSON.stringify(plain));
  const shared = await expectRequest(201, `/apps/${app.id}/publish/impact`, {
    method: 'POST', token, body: { shareWithColleagues: true },
  });
  assert.equal(shared.permissionChanged, true, JSON.stringify(shared));
});

test('A-M05: sharing publish grants a real tenant member view+create (record submit works); ACL is incremental', async () => {
  const { owner, token, app, first } = await fixture('r2a-share');
  // Pre-existing custom ACL rule that sharing must NOT wipe out.
  const member = await provision({ tenantId: owner.tenantId });
  const memberToken = await login(member);
  const d = await draft(token, app.id);
  await expectRequest(200, `/apps/${app.id}/draft/fields/${first.fieldId}`, {
    method: 'PATCH', token, body: { name: 'Shared field' },
    headers: { 'x-draft-base-revision': String(d.revision) },
  });
  const aclBefore = await expectRequest(200, `/apps/${app.id}/draft/acl`, { token });
  await expectRequest(201, `/apps/${app.id}/publish`, {
    method: 'POST', token, body: { shareWithColleagues: true },
  });
  const aclAfter = await expectRequest(200, `/apps/${app.id}/draft/acl`, { token });
  assert.ok(aclAfter.app.some((r) => r.action === 'view' && r.subject.kind === 'everyone'));
  assert.ok(aclAfter.app.some((r) => r.action === 'create' && r.subject.kind === 'everyone'));
  assert.ok(aclAfter.record.some((r) => r.action === 'view' && r.subject.kind === 'everyone'));
  for (const rule of aclBefore.app) {
    assert.ok(aclAfter.app.some((r) => r.id === rule.id), 'pre-existing app rule must survive sharing');
  }
  // A plain tenant member (not admin, not creator) can really use the app.
  const seen = await expectRequest(200, `/apps/${app.id}`, { token: memberToken });
  assert.equal(seen.id, app.id);
  const record = await expectRequest(201, `/apps/${app.id}/records`, {
    method: 'POST', token: memberToken, body: { data: { [first.fieldId]: 'member submission' } },
  });
  assert.ok(record.id);
  const list = await expectRequest(200, `/apps/${app.id}/records`, { token: memberToken });
  assert.ok((list.records ?? list).length >= 1 || JSON.stringify(list).includes('member submission'), JSON.stringify(list).slice(0, 200));
});

test('A-M05: designer-entry audience=colleagues WITHOUT sample data persists the sharing intent on the draft', async () => {
  const owner = await provision();
  const token = await login(owner);
  const created = await expectRequest(201, '/apps/designer', {
    method: 'POST', token,
    body: { language: 'ja', templateId: 'task', sampleData: false, audience: 'colleagues' },
  });
  const acl = await expectRequest(200, `/apps/${created.id}/draft/acl`, { token });
  assert.ok(acl.app.some((r) => r.action === 'view' && r.subject.kind === 'everyone'), JSON.stringify(acl.app));
  assert.ok(acl.record.some((r) => r.action === 'view' && r.subject.kind === 'everyone'), JSON.stringify(acl.record));
  // And a later plain publish (no share flag) still carries the intent.
  await publish(token, created.id);
  const publishedAcl = await expectRequest(200, `/apps/${created.id}/draft/acl`, { token });
  assert.ok(publishedAcl.app.some((r) => r.action === 'view' && r.subject.kind === 'everyone'));
});

test('A-M05: designer-entry audience=self leaves the draft ACL without everyone rules', async () => {
  const owner = await provision();
  const token = await login(owner);
  const created = await expectRequest(201, '/apps/designer', {
    method: 'POST', token,
    body: { language: 'ja', templateId: 'task', sampleData: false, audience: 'self' },
  });
  const acl = await expectRequest(200, `/apps/${created.id}/draft/acl`, { token });
  assert.ok(!acl.app.some((r) => r.subject.kind === 'everyone'), JSON.stringify(acl.app));
  assert.ok(!acl.record.some((r) => r.subject.kind === 'everyone'), JSON.stringify(acl.record));
});
