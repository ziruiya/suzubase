const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const { addField, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

// R2 TRACK-B counterexamples for B-M01..B-M07 (GPT code review R1).
// Every scenario is a case the R1 candidate got wrong; the assertions run
// against the real API so the fixes are checked against real behaviour.

async function setAcl(token, appId, acl) {
  return expectRequest(200, `/apps/${appId}/draft/acl`, { method: 'PUT', token, body: acl });
}
const everyoneAcl = {
  app: [{ action: 'view', subject: { kind: 'everyone' } }, { action: 'create', subject: { kind: 'everyone' } }],
  record: [{ action: 'view', subject: { kind: 'everyone' }, conditions: [] }],
  field: [],
};

// ---------- B-M01: publish guard is a server invariant ----------

test('B-M01 blocking unknown blocks publish even when the guard is omitted entirely', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'bm01-omit');
  const base = '/apps/' + app.id;
  const assignee = await addField(token, app.id, 'assignee', 'user');
  await setAcl(token, app.id, everyoneAcl);
  await publish(token, app.id);
  await expectRequest(201, base + '/records', { method: 'POST', token, body: { data: {} } });
  await setAcl(token, app.id, {
    app: everyoneAcl.app,
    record: [{ action: 'view', subject: { kind: 'user-field', id: assignee.fieldId }, conditions: [] }],
    field: [],
  });
  // No expectedBaseVersion, no digest, no acknowledgements: the old API
  // shape must still be refused because a blocking unknown exists.
  const refused = await request(base + '/publish', { method: 'POST', token, body: {} });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.ok(refused.body.blockingUnknowns?.length >= 1, JSON.stringify(refused.body));
});

test('B-M01 confirmation is bound to the draft digest: same base, changed draft, stale digest refused', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'bm01-digest');
  const base = '/apps/' + app.id;
  const field = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  await expectRequest(200, base + '/draft/fields/' + field.fieldId, {
    method: 'PATCH', token, body: { name: 'Title A' },
  });
  const impact = await expectRequest(201, base + '/publish/impact', { method: 'POST', token, body: {} });
  assert.ok(impact.impactDigest, 'impact must carry a digest');
  assert.equal(impact.draftVersion, impact.baseVersion + 1);
  // Another edit on the SAME published base: base version does not move,
  // but the reviewed content does.
  const extra = await addField(token, app.id, 'memo', 'text');
  assert.ok(extra.fieldId);
  const stale = await request(base + '/publish', {
    method: 'POST', token,
    body: { expectedBaseVersion: impact.baseVersion, expectedImpactDigest: impact.impactDigest },
  });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.staleImpact, true);
  assert.notEqual(stale.body.impact.impactDigest, impact.impactDigest);
  // The fresh digest publishes fine.
  const ok = await expectRequest(201, base + '/publish', {
    method: 'POST', token,
    body: { expectedBaseVersion: stale.body.impact.baseVersion, expectedImpactDigest: stale.body.impact.impactDigest },
  });
  assert.equal(ok.publishedSchemaVersion, impact.baseVersion + 1);
});

test('B-M01 sharing is inside the confirmed snapshot and a failed publish leaves no sharing ACL behind', async () => {
  const owner = await provision({ isAdmin: true });
  const colleague = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const app = await createApp(token, 'bm01-share');
  const base = '/apps/' + app.id;
  const amount = await addField(token, app.id, 'amount', 'text');
  // CORE-B1: new apps start shared with the workspace; this suite crafts
  // ACLs from the pre-B1 restricted baseline, so the creator removes the
  // creation preset before the first publish.
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', {
    method: 'PUT', token: token, body: { app: [], record: [], field: [] },
  });
  await publish(token, app.id);
  await expectRequest(201, base + '/records', { method: 'POST', token, body: { data: { [amount.fieldId]: 'abc' } } });
  // Draft: retype amount text -> number. Publishing without a migration
  // strategy must fail; the share intent rides along on the same request.
  await expectRequest(200, base + '/draft/fields/' + amount.fieldId, {
    method: 'PATCH', token, body: { type: 'number' },
  });
  const impactPlain = await expectRequest(201, base + '/publish/impact', { method: 'POST', token, body: {} });
  const impactShare = await expectRequest(201, base + '/publish/impact', { method: 'POST', token, body: { shareWithColleagues: true } });
  assert.notEqual(impactPlain.impactDigest, impactShare.impactDigest, 'sharing must change the confirmed digest');
  assert.ok(impactShare.changes.some(({ kind }) => kind === 'share-colleagues'));
  const failed = await request(base + '/publish', {
    method: 'POST', token,
    body: { expectedBaseVersion: impactShare.baseVersion, expectedImpactDigest: impactShare.impactDigest, shareWithColleagues: true },
  });
  assert.equal(failed.status, 409, JSON.stringify(failed.body));
  const aclAfter = await expectRequest(200, base + '/draft/acl', { token });
  assert.ok(!JSON.stringify(aclAfter).includes('"everyone"'), 'failed publish must not leave sharing ACL in the draft: ' + JSON.stringify(aclAfter));
  // With an explicit migration strategy the same confirmed snapshot goes through.
  const published = await expectRequest(201, base + '/publish', {
    method: 'POST', token,
    body: {
      expectedBaseVersion: impactShare.baseVersion, expectedImpactDigest: impactShare.impactDigest,
      shareWithColleagues: true, migration: { incompatible: 'clear-optional' },
    },
  });
  assert.ok(published.publishedSchemaVersion >= 2);
  const colleagueToken = await login(colleague);
  const seen = await expectRequest(200, base, { token: colleagueToken });
  assert.equal(seen.id, app.id);
});

test('B-M01 share-only publish: sharing intent alone is a change (no other draft edits)', async () => {
  const owner = await provision({ isAdmin: true });
  const colleague = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const app = await createApp(token, 'bm01-share-only');
  const base = '/apps/' + app.id;
  await addField(token, app.id, 'title', 'text');
  // CORE-B1: new apps start shared with the workspace; this suite crafts
  // ACLs from the pre-B1 restricted baseline, so the creator removes the
  // creation preset before the first publish.
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', {
    method: 'PUT', token: token, body: { app: [], record: [], field: [] },
  });
  // The ACL exactly as it will be published (fetched from the live draft).
  const publishedAcl = await expectRequest(200, base + '/draft/acl', { token });
  await publish(token, app.id);
  // Before sharing, the colleague cannot see the app.
  const colleagueToken = await login(colleague);
  const before = await request(base, { token: colleagueToken });
  assert.notEqual(before.status, 200, 'colleague must not see the app before sharing');
  // Open a draft whose content is identical to the published version:
  // writing the published ACL back verbatim changes nothing in any layer
  // the publish gate compares.
  await setAcl(token, app.id, publishedAcl);
  const plainImpact = await expectRequest(201, base + '/publish/impact', { method: 'POST', token, body: {} });
  assert.deepEqual(plainImpact.changes, [], 'zero-change draft must report no changes: ' + JSON.stringify(plainImpact.changes));
  assert.equal(plainImpact.permissionChanged, false);
  // A no-share publish of that draft is a true no-change publish and must
  // still be refused as such (the gate is not weakened).
  const noShare = await request(base + '/publish', { method: 'POST', token, body: {} });
  // A refused publish returns the failure report (its message field), not a
  // published app object.
  assert.equal(noShare.body.failure?.message ?? noShare.body.message, 'Draft has no changes', JSON.stringify(noShare.body));
  assert.equal(noShare.body.publishedSchemaVersion, undefined, JSON.stringify(noShare.body));
  // The impact statement prices the sharing intent into changes/digest.
  const impact = await expectRequest(201, base + '/publish/impact', { method: 'POST', token, body: { shareWithColleagues: true } });
  assert.equal(impact.permissionChanged, true, JSON.stringify(impact));
  assert.ok(impact.changes.some(({ kind }) => kind === 'share-colleagues'), JSON.stringify(impact.changes));
  // Publishing with ONLY the sharing intent must go through: the changes
  // gate judges the draft as it will be published (effective ACL), exactly
  // like the digest does.
  const published = await expectRequest(201, base + '/publish', {
    method: 'POST', token,
    body: { expectedBaseVersion: impact.baseVersion, expectedImpactDigest: impact.impactDigest, shareWithColleagues: true },
  });
  assert.equal(published.failure, undefined, JSON.stringify(published));
  assert.equal(published.publishedSchemaVersion, impact.baseVersion + 1);
  const seen = await expectRequest(200, base, { token: colleagueToken });
  assert.equal(seen.id, app.id);
  // Sharing is now live in the published ACL.
  const sharedAcl = await expectRequest(200, base + '/draft/acl', { token });
  assert.ok(JSON.stringify(sharedAcl).includes('"everyone"'), JSON.stringify(sharedAcl));
  // NOTE: a second share-only attempt on an identical draft cannot be
  // constructed through the API — rewriting the ACL assigns fresh rule ids,
  // and the established raw comparison (same as computeImpact's
  // permissionChanged) counts that churn as a change for every layer.
  // Idempotence of the share helper itself (no duplicate everyone rules
  // when they already exist) is guarded by its has() checks.
});

// ---------- B-M02: impact coverage ----------

test('B-M02 multi-select option usage is counted by containment, and data migration is not claimed unchanged', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'bm02-multi');
  const base = '/apps/' + app.id;
  const tags = await expectRequest(201, base + '/fields', {
    token, method: 'POST',
    body: { code: 'tags', name: 'tags', type: 'checkbox', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
  });
  await publish(token, app.id);
  await expectRequest(201, base + '/records', {
    method: 'POST', token, body: { data: { [tags.fieldId]: JSON.stringify(['a', 'b']) } },
  });
  // Remove option "a" in the draft. Same-type patches must retain existing
  // option values, so the removal rides on a checkbox -> multiselect type
  // change (the other removal path the product allows).
  await expectRequest(200, base + '/draft/fields/' + tags.fieldId, {
    method: 'PATCH', token, body: { type: 'multiselect', options: [{ value: 'b', label: 'B' }] },
  });
  const impact = await expectRequest(201, base + '/publish/impact', { method: 'POST', token, body: {} });
  const usage = impact.affected.removedOptionUsage.find(({ optionValue }) => optionValue === 'a');
  assert.ok(usage, JSON.stringify(impact.affected));
  assert.equal(usage.recordCount, 1);
  assert.equal(impact.affected.dataMigration, true);
  assert.ok(!impact.unchanged.includes('existing-records'), 'records must not be claimed unchanged: ' + JSON.stringify(impact.unchanged));
});

test('B-M02 formula change is itemised; pure label rename plus layout move stays no-impact', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'bm02-formula');
  const base = '/apps/' + app.id;
  const price = await addField(token, app.id, 'price', 'number');
  const total = await expectRequest(201, base + '/fields', {
    token, method: 'POST',
    body: { code: 'total', name: 'total', type: 'calculation', formula: [{ kind: 'field', fieldId: price.fieldId }] },
  });
  await publish(token, app.id);
  await expectRequest(200, base + '/draft/fields/' + total.fieldId, {
    method: 'PATCH', token, body: { formula: [{ kind: 'field', fieldId: price.fieldId }, { kind: 'number', value: '1' }, { kind: 'operator', operator: '+' }] },
  });
  const impact = await expectRequest(201, base + '/publish/impact', { method: 'POST', token, body: {} });
  assert.ok(impact.changes.some(({ kind }) => kind === 'formula-changed'), JSON.stringify(impact.changes));

  const app2 = await createApp(token, 'bm02-label');
  const base2 = '/apps/' + app2.id;
  const f1 = await addField(token, app2.id, 'one', 'text');
  const f2 = await addField(token, app2.id, 'two', 'text');
  await publish(token, app2.id);
  await expectRequest(200, base2 + '/draft/fields/' + f1.fieldId, { method: 'PATCH', token, body: { name: 'One renamed' } });
  const impact2 = await expectRequest(201, base2 + '/publish/impact', { method: 'POST', token, body: {} });
  assert.deepEqual(impact2.unknowns, []);
  assert.equal(impact2.noImpact, true, JSON.stringify(impact2));
  void f2;
});

test('B-M02 losing access counts the app gate, not only record scope', async () => {
  const owner = await provision({ isAdmin: true });
  const member = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const app = await createApp(token, 'bm02-gate');
  const base = '/apps/' + app.id;
  await addField(token, app.id, 'title', 'text');
  await setAcl(token, app.id, everyoneAcl);
  await publish(token, app.id);
  // Draft: the app-level view grant for everyone disappears; record ACL is
  // byte-identical, so a record-scope-only comparison would see no loss.
  await setAcl(token, app.id, {
    app: [{ action: 'view', subject: { kind: 'user', id: owner.userId } }],
    record: everyoneAcl.record,
    field: [],
  });
  const impact = await expectRequest(201, base + '/publish/impact', { method: 'POST', token, body: {} });
  assert.ok(impact.affected.losingAccessUserIds.includes(member.userId),
    'member must be counted as losing access: ' + JSON.stringify(impact.affected));
});

test('B-M02 cross-app: deleting a field another app copies from is a blocking unknown (independent case)', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const target = await createApp(token, 'bm02-x-target');
  const tKey = await expectRequest(201, `/apps/${target.id}/fields`, {
    token, method: 'POST', body: { code: 'x_code', name: 'x_code', type: 'text', uniqueValue: true },
  });
  const tLabel = await addField(token, target.id, 'x_label', 'text');
  await publish(token, target.id);
  const source = await createApp(token, 'bm02-x-source');
  const local = await addField(token, source.id, 'x_key', 'text');
  const copy = await addField(token, source.id, 'x_copy', 'text');
  await expectRequest(201, `/apps/${source.id}/fields`, {
    token, method: 'POST', body: {
      code: 'x_lookup', name: 'Lookup', type: 'lookup',
      lookup: { appId: target.id, keyFieldId: tKey.fieldId, localKeyFieldId: local.fieldId,
        copies: [{ sourceFieldId: tLabel.fieldId, targetFieldId: copy.fieldId }] },
    },
  });
  await publish(token, source.id);
  // Delete the copied-from field in the target's draft.
  await expectRequest(200, `/apps/${target.id}/draft/fields/${tLabel.fieldId}`, { method: 'DELETE', token });
  const impact = await expectRequest(201, `/apps/${target.id}/publish/impact`, { method: 'POST', token, body: {} });
  const cross = impact.unknowns.filter(({ category }) => category === 'cross-app');
  assert.ok(cross.some(({ level }) => level === 'blocking'), JSON.stringify(impact.unknowns));
  assert.ok(cross.some(({ dependentAppId }) => dependentAppId === source.id), JSON.stringify(cross));
  const refused = await request(`/apps/${target.id}/publish`, { method: 'POST', token, body: {} });
  assert.equal(refused.status, 409);
});

test('B-M02 delete initiation names the real formula, view and permission-rule objects', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'bm02-names');
  const base = '/apps/' + app.id;
  const price = await addField(token, app.id, 'price', 'number');
  await expectRequest(201, base + '/fields', {
    token, method: 'POST',
    body: { code: 'total', name: 'Total price', type: 'calculation', formula: [{ kind: 'field', fieldId: price.fieldId }] },
  });
  const view = await expectRequest(201, base + '/draft/views', {
    method: 'POST', token,
    body: { name: 'Price board', columns: [{ fieldId: price.fieldId, width: 120 }], conditions: [] },
  });
  assert.ok(view.views.length >= 1);
  await setAcl(token, app.id, {
    app: everyoneAcl.app,
    record: [{ action: 'view', subject: { kind: 'everyone' }, conditions: [{ fieldId: price.fieldId, operator: 'eq', value: '10' }] }],
    field: [],
  });
  await publish(token, app.id);
  const deps = await expectRequest(201, base + '/draft/dependencies', {
    method: 'POST', token, body: { fieldId: price.fieldId },
  });
  const names = deps.affected.map(({ name }) => name);
  assert.ok(names.some((name) => name === 'Total price'), JSON.stringify(deps.affected));
  assert.ok(names.some((name) => name === 'Price board'), JSON.stringify(deps.affected));
  assert.ok(names.some((name) => name.includes('permission rule')), JSON.stringify(deps.affected));
  assert.ok(!names.includes('view') && !names.includes('permission-rule'), 'placeholders must not appear: ' + JSON.stringify(names));
});

// ---------- B-M03: permission comparison ----------

test('B-M03 without a record selection, record cells are indeterminate on both sides', async () => {
  const owner = await provision({ isAdmin: true });
  const sato = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const app = await createApp(token, 'bm03-norecord');
  const base = '/apps/' + app.id;
  await addField(token, app.id, 'title', 'text');
  await setAcl(token, app.id, everyoneAcl);
  await publish(token, app.id);
  const compare = await expectRequest(201, base + '/permissions/compare', {
    method: 'POST', token, body: { userId: sato.userId },
  });
  const row = compare.rows.find(({ key }) => key === 'record.view');
  assert.equal(row.published, 'indeterminate');
  assert.equal(row.draft, 'indeterminate');
  assert.equal(compare.summary.canViewRecord.published, 'indeterminate');
  assert.ok(compare.indeterminate.published.some(({ reason }) => reason === 'no-record-selected'));
  assert.ok(compare.indeterminate.draft.some(({ reason }) => reason === 'no-record-selected'));
  const ghost = await expectRequest(201, base + '/permissions/compare', {
    method: 'POST', token, body: { userId: sato.userId, recordId: randomUUID() },
  });
  const ghostRow = ghost.rows.find(({ key }) => key === 'record.view');
  assert.equal(ghostRow.draft, 'indeterminate');
  assert.ok(ghost.indeterminate.draft.some(({ reason }) => reason === 'record-not-found'));
});

test('B-M03 published side reports indeterminate symmetrically; disabled member is indeterminate, never denied', async () => {
  const owner = await provision({ isAdmin: true });
  const sato = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const app = await createApp(token, 'bm03-symmetry');
  const base = '/apps/' + app.id;
  const assignee = await addField(token, app.id, 'assignee', 'user');
  await setAcl(token, app.id, everyoneAcl);
  await publish(token, app.id);
  const record = await expectRequest(201, base + '/records', {
    method: 'POST', token, body: { data: { [assignee.fieldId]: owner.userId } },
  });
  await setAcl(token, app.id, {
    app: [...everyoneAcl.app, { action: 'edit', subject: { kind: 'everyone' } }],
    record: [
      { action: 'view', subject: { kind: 'user-field', id: assignee.fieldId }, conditions: [] },
      { action: 'edit', subject: { kind: 'user', id: owner.userId }, conditions: [] },
    ],
    field: [],
  });
  await publish(token, app.id);
  // Clearing the deciding field AFTER publication is what makes the
  // published side honestly indeterminate (publishing with the value
  // already empty is blocked by the B-M01 guard, by design). The clear is
  // done at the database layer: the published ACL grants the owner no
  // record-edit path that survives emptying the deciding field, which is
  // precisely the production situation this state arises from (imports,
  // integrations and legacy data all write below the ACL layer).
  const clearSql = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await clearSql.connect();
  try {
    await clearSql.query('UPDATE records SET data = data - $1 WHERE id = $2', [assignee.fieldId, record.id]);
  } finally {
    await clearSql.end();
  }
  const compare = await expectRequest(201, base + '/permissions/compare', {
    method: 'POST', token, body: { userId: sato.userId, recordId: record.id },
  });
  const row = compare.rows.find(({ key }) => key === 'record.view');
  assert.equal(row.published, 'indeterminate', JSON.stringify(compare.rows));
  assert.equal(row.draft, 'indeterminate');
  assert.ok(compare.indeterminate.published.some(({ object }) => object === assignee.fieldId), JSON.stringify(compare.indeterminate));

  const sql = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await sql.connect();
  try {
    await sql.query('UPDATE tenant_members SET disabled_at = now(), status = \'inactive\' WHERE tenant_id = $1 AND user_id = $2', [owner.tenantId, sato.userId]);
    const disabled = await expectRequest(201, base + '/permissions/compare', {
      method: 'POST', token, body: { userId: sato.userId, recordId: record.id },
    });
    assert.ok(disabled.rows.every(({ published, draft }) => published === 'indeterminate' && draft === 'indeterminate'),
      JSON.stringify(disabled.rows));
    assert.ok(disabled.indeterminate.draft.some(({ reason }) => reason === 'member-inactive-or-missing'));
  } finally {
    await sql.end();
  }
});

test('B-M03 recheck binds the published version and the same target x record', async () => {
  const owner = await provision({ isAdmin: true });
  const sato = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const app = await createApp(token, 'bm03-recheck');
  const base = '/apps/' + app.id;
  const assignee = await addField(token, app.id, 'assignee', 'user');
  await setAcl(token, app.id, everyoneAcl);
  await publish(token, app.id);
  const record = await expectRequest(201, base + '/records', {
    method: 'POST', token, body: { data: { [assignee.fieldId]: owner.userId } },
  });
  await setAcl(token, app.id, {
    app: everyoneAcl.app,
    record: [{ action: 'view', subject: { kind: 'user-field', id: assignee.fieldId }, conditions: [] }],
    field: [],
  });
  const compare = await expectRequest(201, base + '/permissions/compare', {
    method: 'POST', token, body: { userId: sato.userId, recordId: record.id },
  });
  // Recheck before publishing: the compared draft is not live yet.
  const early = await expectRequest(201, base + '/permissions/compare/recheck', {
    method: 'POST', token, body: { userId: sato.userId, recordId: record.id, draftVersion: compare.draftVersion },
  });
  assert.equal(early.ok, false);
  assert.equal(early.reason, 'draft-not-published');
  const noRecord = await expectRequest(201, base + '/permissions/compare/recheck', {
    method: 'POST', token, body: { userId: sato.userId, draftVersion: compare.draftVersion },
  });
  assert.equal(noRecord.ok, false);
  await publish(token, app.id);
  const after = await expectRequest(201, base + '/permissions/compare/recheck', {
    method: 'POST', token, body: { userId: sato.userId, recordId: record.id, draftVersion: compare.draftVersion },
  });
  assert.equal(after.ok, true, JSON.stringify(after));
  assert.equal(after.publishedVersion, compare.draftVersion);
});

// ---------- B-M04: test-run lookup authorization ----------

async function lookupFixture() {
  const owner = await provision({ isAdmin: true });
  const operator = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const operatorToken = await login(operator);
  const target = await createApp(token, 'bm04-target');
  const tKey = await expectRequest(201, `/apps/${target.id}/fields`, {
    token, method: 'POST', body: { code: 'm_code', name: 'm_code', type: 'text', uniqueValue: true },
  });
  const tLabel = await addField(token, target.id, 'm_label', 'text');
  const tAssignee = await addField(token, target.id, 'm_assignee', 'user');
  await publish(token, target.id);
  const source = await createApp(token, 'bm04-source');
  const title = await addField(token, source.id, 'm_title', 'text');
  const local = await addField(token, source.id, 'm_key', 'text');
  const copy = await addField(token, source.id, 'm_copy', 'text');
  const lookupField = await expectRequest(201, `/apps/${source.id}/fields`, {
    token, method: 'POST', body: {
      code: 'm_lookup', name: 'Lookup', type: 'lookup',
      lookup: { appId: target.id, keyFieldId: tKey.fieldId, localKeyFieldId: local.fieldId,
        copies: [{ sourceFieldId: tLabel.fieldId, targetFieldId: copy.fieldId }] },
    },
  });
  // Target: everyone may view the app, but records are visible only to
  // their assignee. Source: the operator manages the app (designer), which
  // must NOT widen their target-record access.
  await setAcl(token, target.id, {
    app: [{ action: 'view', subject: { kind: 'everyone' } }, { action: 'create', subject: { kind: 'everyone' } }],
    record: [{ action: 'view', subject: { kind: 'user-field', id: tAssignee.fieldId }, conditions: [] }],
    field: [],
  });
  await publish(token, target.id);
  await setAcl(token, source.id, {
    app: [
      { action: 'view', subject: { kind: 'everyone' } },
      { action: 'manage', subject: { kind: 'user', id: operator.userId } },
    ],
    record: [{ action: 'view', subject: { kind: 'everyone' }, conditions: [] }],
    field: [],
  });
  await publish(token, source.id);
  const post = (path, body, status = 201, tk = token) => expectRequest(status, path, { token: tk, method: 'POST', body });
  // Each record is created by its own assignee: creating a record the
  // creator cannot view under the user-field rule is refused, so the
  // owner cannot plant the operator's record.
  const mine = await post(`/apps/${target.id}/records`, { data: { [tKey.fieldId]: 'EQ-MINE', [tLabel.fieldId]: 'Mine', [tAssignee.fieldId]: operator.userId } }, 201, operatorToken);
  const theirs = await post(`/apps/${target.id}/records`, { data: { [tKey.fieldId]: 'EQ-THEIRS', [tLabel.fieldId]: 'Theirs', [tAssignee.fieldId]: owner.userId } });
  return { owner, operator, token, operatorToken, target, source, tKey, tLabel, lookupField, title, mine, theirs };
}

test('B-M04 lookup refs follow the operator record authorization, not app management or the preset role', async () => {
  const f = await lookupFixture();
  const tr = `/apps/${f.source.id}/testrun`;
  await expectRequest(201, `${tr}/session`, { token: f.operatorToken, method: 'POST', body: {} });
  const refs = await expectRequest(200, `${tr}/lookup-refs?fieldId=${f.lookupField.fieldId}`, { token: f.operatorToken });
  assert.equal(refs.source, 'formal-authorized');
  assert.deepEqual(refs.items.map(({ id }) => id), [f.mine.id], JSON.stringify(refs.items));
  assert.equal(refs.items[0].label, 'EQ-MINE');
  // Switching the preset role must not change formal-data visibility.
  await expectRequest(200, `${tr}/session/role`, { token: f.operatorToken, method: 'PUT', body: { role: 'approver' } });
  const refs2 = await expectRequest(200, `${tr}/lookup-refs?fieldId=${f.lookupField.fieldId}`, { token: f.operatorToken });
  assert.deepEqual(refs2.items.map(({ id }) => id), [f.mine.id]);
  // The owner, who is the assignee of the other record only via admin
  // rights on their own session, still goes through the same surface.
  const ownerRefs = await expectRequest(200, `${tr}/lookup-refs?fieldId=${f.lookupField.fieldId}`, { token: f.token });
  assert.ok(ownerRefs.items.some(({ id }) => id === f.theirs.id));
});

test('B-M04 hidden display field yields no label and no fallback value', async () => {
  const f = await lookupFixture();
  // Dedicated fixture: the lookup key field is viewable only by the owner
  // at field level; the operator may view the app and its records.
  const owner = f.owner;
  const operator = f.operator;
  const token = f.token;
  const target2 = await createApp(token, 'bm04-target2');
  const k2 = await expectRequest(201, `/apps/${target2.id}/fields`, {
    token, method: 'POST', body: { code: 'n_code', name: 'n_code', type: 'text', uniqueValue: true },
  });
  await setAcl(token, target2.id, {
    app: [{ action: 'view', subject: { kind: 'everyone' } }, { action: 'create', subject: { kind: 'everyone' } }],
    record: [{ action: 'view', subject: { kind: 'everyone' }, conditions: [] }],
    field: [{ fieldId: k2.fieldId, action: 'view', subject: { kind: 'user', id: owner.userId } }],
  });
  await publish(token, target2.id);
  const source2 = await createApp(token, 'bm04-source2');
  const local2 = await addField(token, source2.id, 'n_key', 'text');
  const copy2 = await addField(token, source2.id, 'n_copy', 'text');
  const label2 = await addField(token, target2.id, 'n_label', 'text');
  void label2;
  const lookup2 = await expectRequest(201, `/apps/${source2.id}/fields`, {
    token, method: 'POST', body: {
      code: 'n_lookup', name: 'Lookup', type: 'lookup',
      lookup: { appId: target2.id, keyFieldId: k2.fieldId, localKeyFieldId: local2.fieldId,
        copies: [{ sourceFieldId: k2.fieldId, targetFieldId: copy2.fieldId }] },
    },
  });
  await setAcl(token, source2.id, {
    app: [{ action: 'view', subject: { kind: 'everyone' } }, { action: 'manage', subject: { kind: 'user', id: operator.userId } }],
    record: [{ action: 'view', subject: { kind: 'everyone' }, conditions: [] }],
    field: [],
  });
  await publish(token, source2.id);
  await expectRequest(201, `/apps/${target2.id}/records`, {
    token, method: 'POST', body: { data: { [k2.fieldId]: 'SECRET-KEY-1' } },
  });
  const tr2 = `/apps/${source2.id}/testrun`;
  await expectRequest(201, `${tr2}/session`, { token: f.operatorToken, method: 'POST', body: {} });
  const refs = await expectRequest(200, `${tr2}/lookup-refs?fieldId=${lookup2.fieldId}`, { token: f.operatorToken });
  assert.equal(refs.items.length, 1, JSON.stringify(refs));
  assert.equal(refs.items[0].label, null);
  assert.equal(refs.items[0].labelHidden, true);
  assert.ok(!JSON.stringify(refs).includes('SECRET-KEY-1'), 'hidden key value must not leak through any field');
});

// ---------- B-M05: honest test-run simulation ----------

const emptyGroup = { operator: 'and', groups: [] };
const ruleConfig = (trigger, actions, conditions) => ({
  schemaVersion: 1, trigger, conditions: conditions ?? { eventSnapshot: emptyGroup, currentState: emptyGroup }, actions,
});

async function automationApp(token, code, ruleDefs) {
  const app = await createApp(token, code);
  const title = await addField(token, app.id, 't_title', 'text');
  const amount = await addField(token, app.id, 't_amount', 'number');
  await publish(token, app.id);
  const base = `/apps/${app.id}/automation`;
  const post = (path, body, status = 201) => expectRequest(status, path, { token, method: 'POST', body });
  const savedRules = [];
  for (const def of ruleDefs) {
    const saved = await post(`${base}/rules`, { name: def.name, config: def.config(title, amount) });
    if (def.publish !== false) {
      const version = saved.version.version;
      await post(`${base}/rules/${saved.rule.id}/grants`, {
        version, sourceAppId: app.id, readableFieldIds: [title.fieldId, amount.fieldId],
        targetAppIds: [], writableFieldIds: [amount.fieldId, title.fieldId],
        allowedOperations: def.operations,
      });
      const preflight = await post(`${base}/rules/${saved.rule.id}/preflight`, { version });
      assert.equal(preflight.publishable, true, JSON.stringify(preflight.findings));
      await post(`${base}/rules/${saved.rule.id}/publish`, { version });
      await post(`${base}/rules/${saved.rule.id}/enable`, { enabled: true });
    }
    savedRules.push(saved);
  }
  return { app, title, amount };
}

test('B-M05 create validates required and option membership; conditions are evaluated; fidelity is explicit', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const { app, title, amount } = await automationApp(token, 'bm05-basic', [{
    name: 'only when title is X',
    operations: ['NOTIFY'],
    config: (titleField) => ruleConfig({ eventType: 'record.created' }, [
      { actionId: randomUUID(), type: 'NOTIFY', notify: { recipientUserIds: [owner.userId], title: 'hit', body: 'hit' } },
    ], {
      eventSnapshot: emptyGroup,
      currentState: { operator: 'and', groups: [{ conditions: [{ fieldId: titleField.fieldId, operator: 'eq', value: 'X' }] }] },
    }),
  }]);
  const tr = `/apps/${app.id}/testrun`;
  await expectRequest(201, `${tr}/session`, { token, method: 'POST', body: {} });
  // Condition does not hold -> no notification action at all.
  const miss = await expectRequest(201, `${tr}/records`, { token, method: 'POST', body: { data: { [title.fieldId]: 'Y', [amount.fieldId]: '1' } } });
  assert.ok(!miss.actions.some(({ kind }) => kind === 'notify'), JSON.stringify(miss.actions));
  // Condition holds -> simulated with the real rule semantics.
  const hit = await expectRequest(201, `${tr}/records`, { token, method: 'POST', body: { data: { [title.fieldId]: 'X', [amount.fieldId]: '1' } } });
  const notify = hit.actions.find(({ kind }) => kind === 'notify');
  assert.ok(notify, JSON.stringify(hit.actions));
  assert.equal(notify.fidelity, 'simulated');
  assert.equal(notify.executed, false);
});

test('B-M05 required field missing is a validation failure, and an unevaluable trigger condition is indeterminate', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'bm05-validate');
  const base = '/apps/' + app.id;
  const req = await expectRequest(201, base + '/fields', {
    token, method: 'POST', body: { code: 'req_field', name: 'req_field', type: 'text', required: true },
  });
  await publish(token, app.id);
  const autoBase = base + '/automation';
  const post = (path, body, status = 201) => expectRequest(status, path, { token, method: 'POST', body });
  // 'changed_to' needs a before/after pair; a create event has no prior
  // state, so the condition cannot be evaluated and the rule must surface
  // as indeterminate instead of firing or silently skipping.
  const conditions = { eventSnapshot: { operator: 'and', groups: [{ conditions: [
    { fieldId: req.fieldId, operator: 'changed_to', value: 'ok' }] }] }, currentState: emptyGroup };
  const saved = await post(`${autoBase}/rules`, {
    name: 'needs prior state',
    config: ruleConfig({ eventType: 'record.created' }, [
      { actionId: randomUUID(), type: 'NOTIFY', notify: { recipientAssignee: true } },
    ], conditions),
  });
  const version = saved.version.version;
  await post(`${autoBase}/rules/${saved.rule.id}/grants`, {
    version, sourceAppId: app.id, readableFieldIds: [req.fieldId], targetAppIds: [],
    writableFieldIds: [], allowedOperations: ['NOTIFY'],
  });
  const preflight = await post(`${autoBase}/rules/${saved.rule.id}/preflight`, { version });
  assert.equal(preflight.publishable, true, JSON.stringify(preflight.findings));
  await post(`${autoBase}/rules/${saved.rule.id}/publish`, { version });
  await post(`${autoBase}/rules/${saved.rule.id}/enable`, { enabled: true });

  const tr = base + '/testrun';
  await expectRequest(201, `${tr}/session`, { token, method: 'POST', body: {} });
  const missing = await request(`${tr}/records`, { token, method: 'POST', body: { data: {} } });
  assert.equal(missing.status, 400, JSON.stringify(missing.body));
  assert.ok(JSON.stringify(missing.body).includes(req.fieldId));
  const created = await expectRequest(201, `${tr}/records`, {
    token, method: 'POST', body: { data: { [req.fieldId]: 'ok' } },
  });
  const shadow = created.actions.find(({ kind }) => kind === 'other');
  assert.ok(shadow, JSON.stringify(created.actions));
  assert.equal(shadow.fidelity, 'indeterminate');
  assert.ok(!created.actions.some(({ kind, fidelity }) => kind === 'notify' && fidelity === 'simulated'),
    'an unevaluable rule must not present as a simulated notification');
});

test('B-M05 custom published workflow: a transition it does not define is indeterminate, not a success', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'bm05-workflow');
  const root = '/apps/' + app.id;
  await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  const from = randomUUID(); const to = randomUUID(); const action = randomUUID();
  const graph = {
    states: [
      { id: from, code: 'open', name: 'Open', initial: true, terminal: false, assignees: [{ kind: 'creator' }] },
      { id: to, code: 'closed', name: 'Closed', initial: false, terminal: true, assignees: [] },
    ],
    actions: [{ id: action, name: 'Close', fromStateId: from, toStateId: to, assignees: [{ kind: 'creator' }], conditions: [] }],
  };
  await expectRequest(200, root + '/workflow/draft', { token, method: 'PUT', body: graph });
  await expectRequest(201, root + '/workflow/publish', { token, method: 'POST' });
  await expectRequest(200, root + '/workflow/enabled', { token, method: 'PATCH', body: { enabled: true } });
  const tr = root + '/testrun';
  const opened = await expectRequest(201, `${tr}/session`, { token, method: 'POST', body: {} });
  void opened;
  const created = await expectRequest(201, `${tr}/records`, { token, method: 'POST', body: { data: {} } });
  const refused = await request(`${tr}/records/${created.record.id}/transition`, {
    token, method: 'POST', body: { to: 'submitted' },
  });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.fidelity, 'indeterminate');
  const payload = await expectRequest(200, `${tr}/session`, { token });
  assert.equal(payload.records.find(({ id }) => id === created.record.id).status, 'draft');
});

// ---------- B-M06: session generation binding + DB integrity ----------

test('B-M06 editing the draft invalidates the session server-side; publish wipes it without any browser DELETE', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'bm06-session');
  const base = '/apps/' + app.id;
  const title = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  const tr = base + '/testrun';
  const opened = await expectRequest(201, `${tr}/session`, { token, method: 'POST', body: {} });
  assert.ok(opened.session.configDigest);
  await expectRequest(201, `${tr}/records`, { token, method: 'POST', body: { data: { [title.fieldId]: 'shadow' } } });
  // Draft edit moves the generation on: the old session must be gone.
  await addField(token, app.id, 'extra', 'text');
  const stale = await request(`${tr}/session`, { token });
  assert.equal(stale.status, 404, JSON.stringify(stale.body));
  // A fresh session binds to the new draft; publishing wipes it server-side.
  const reopened = await expectRequest(201, `${tr}/session`, { token, method: 'POST', body: {} });
  assert.notEqual(reopened.session.id, opened.session.id);
  await expectRequest(201, `${tr}/records`, { token, method: 'POST', body: { data: { [title.fieldId]: 'shadow2' } } });
  await publish(token, app.id);
  const afterPublish = await request(`${tr}/session`, { token });
  assert.equal(afterPublish.status, 404);
  const sql = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await sql.connect();
  try {
    const remaining = await sql.query('SELECT count(*) AS n FROM testrun_records WHERE tenant_id = $1', [owner.tenantId]);
    assert.equal(Number(remaining.rows[0].n), 0);
    const sessions = await sql.query('SELECT count(*) AS n FROM testrun_sessions WHERE tenant_id = $1', [owner.tenantId]);
    assert.equal(Number(sessions.rows[0].n), 0);
  } finally {
    await sql.end();
  }
});

test('B-M06 database enforces composite tenant/session references and executed=false', async () => {
  const owner = await provision({ isAdmin: true });
  const other = await provision();
  const token = await login(owner);
  const app = await createApp(token, 'bm06-db');
  await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  const tr = `/apps/${app.id}/testrun`;
  const opened = await expectRequest(201, `${tr}/session`, { token, method: 'POST', body: {} });
  const created = await expectRequest(201, `${tr}/records`, { token, method: 'POST', body: { data: {} } });
  const sql = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await sql.connect();
  try {
    // executed=true is impossible at the DB level.
    await assert.rejects(sql.query(
      'INSERT INTO testrun_actions (id, tenant_id, session_id, record_id, kind, summary, executed) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [randomUUID(), owner.tenantId, opened.session.id, created.record.id, 'other', '{}', true]));
    // An action cannot point at a record of another session.
    const opened2 = await expectRequest(201, `${tr}/session`, { token, method: 'POST', body: {} });
    void opened2;
    await sql.query('DELETE FROM testrun_sessions WHERE tenant_id = $1', [other.tenantId]).catch(() => undefined);
    await assert.rejects(sql.query(
      'INSERT INTO testrun_actions (id, tenant_id, session_id, record_id, kind, summary, executed) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [randomUUID(), other.tenantId, opened.session.id, created.record.id, 'other', '{}', false]));
    // A record cannot be planted into a session under another tenant.
    await assert.rejects(sql.query(
      'INSERT INTO testrun_records (id, tenant_id, session_id, app_id, data, status, created_by_role) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [randomUUID(), other.tenantId, opened.session.id, app.id, '{}', 'draft', 'submitter']));
  } finally {
    await sql.end();
  }
});

// ---------- B-M03 supplement: guest comparison (evidence gap closure) ----------
// support.cjs provision() cannot mint a guest, but the product's real guest
// mechanism can: a space guest invitation -> accept creates a tenant member
// with member_kind 'guest' plus an active guest_memberships row (R7 sub-gate
// B; see r7-guests.test.cjs). That identity is a legal target for
// POST /permissions/compare, so the guest comparison IS covered at API level
// here — no downgrade to a previewVersion-only case was needed.
// Engine semantics asserted below (authorization.ts):
//  - 'everyone' subjects match member principals only, never guests;
//  - a guest enters a space only when the space has guest access enabled
//    AND the guest holds an active guest membership (spaceAccess /
//    guestBoundary); outside that boundary every app action is closed on
//    BOTH engines (published preview via appScope, draft previewVersion),
//    so the comparison must report denied/denied — a definite answer that
//    comes from the space boundary, not from any ACL rule — and must never
//    dress the guest up as allowed.

const COMPARE_GUEST_PASSWORD = 'Guest-Compare-9x-long';

async function inviteGuest(token, spaceId, email) {
  const invitation = await expectRequest(201, '/spaces/' + spaceId + '/guests/invitations', {
    method: 'POST', token, body: { email },
  });
  const accepted = await expectRequest(201, '/guest-invitations/accept', {
    method: 'POST', body: { token: invitation.token, displayName: 'Compare Guest', password: COMPARE_GUEST_PASSWORD },
  });
  return accepted.userId;
}

test('B-M03 guest: guest outside the space boundary is denied on both sides; inside it, explicit grants are allowed', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);

  // Two spaces: one the guest is invited into (guest access on), one the
  // guest has no membership in (guest access off).
  const openSpace = await expectRequest(201, '/spaces', {
    method: 'POST', token, body: { name: 'Guest compare open', visibility: 'members-only' },
  });
  await expectRequest(200, '/spaces/' + openSpace.id + '/guests/access', {
    method: 'PATCH', token, body: { enabled: true },
  });
  const closedSpace = await expectRequest(201, '/spaces', {
    method: 'POST', token, body: { name: 'Guest compare closed', visibility: 'members-only' },
  });
  // The owner enters both spaces as a regular space member so they can
  // create the sample records (tenant admin alone does not grant data
  // entry). This changes nothing for the guest: guests never use
  // space_members — their only entry ticket is the guest_memberships row
  // in the open space created by the invitation above.
  for (const space of [openSpace, closedSpace]) {
    await expectRequest(201, '/spaces/' + space.id + '/members', {
      method: 'POST', token, body: { subjectKind: 'user', subjectId: owner.userId, role: 'admin' },
    });
  }

  const guestEmail = 'guest-compare-' + randomUUID() + '@example.test';
  const guestId = await inviteGuest(token, openSpace.id, guestEmail);
  const guestToken = await login({ email: guestEmail, password: COMPARE_GUEST_PASSWORD });

  // Ground truth: the target really is a guest, with an active membership
  // in the open space only.
  const sql = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await sql.connect();
  try {
    const member = (await sql.query(
      'SELECT member_kind, disabled_at FROM tenant_members WHERE tenant_id = $1 AND user_id = $2',
      [owner.tenantId, guestId])).rows[0];
    assert.equal(member.member_kind, 'guest');
    assert.equal(member.disabled_at, null);
    const memberships = (await sql.query(
      'SELECT space_id, status FROM guest_memberships WHERE tenant_id = $1 AND user_id = $2',
      [owner.tenantId, guestId])).rows;
    assert.deepEqual(memberships, [{ space_id: openSpace.id, status: 'active' }]);
  } finally {
    await sql.end();
  }

  // Both apps carry the SAME explicit ACL grant for the guest user, so the
  // only difference between the two comparisons is the space boundary.
  // The owner is granted alongside the guest so the owner can plant the
  // sample record (record creation requires the creator to be able to view
  // the created record); the guest's own grants are identical in both apps.
  const guestAcl = (guestUserId) => ({
    app: [
      { action: 'view', subject: { kind: 'user', id: guestUserId } },
      { action: 'create', subject: { kind: 'user', id: guestUserId } },
      { action: 'view', subject: { kind: 'user', id: owner.userId } },
      { action: 'create', subject: { kind: 'user', id: owner.userId } },
    ],
    record: [
      { action: 'view', subject: { kind: 'user', id: guestUserId }, conditions: [] },
      { action: 'view', subject: { kind: 'user', id: owner.userId }, conditions: [] },
    ],
    field: [],
  });
  async function guestApp(code, spaceId) {
    const created = await expectRequest(201, '/apps', {
      method: 'POST', token, body: { code, name: code, spaceId, acceptRestrictedSpacePlacement: true },
    });
    await addField(token, created.id, 'title', 'text');
    await setAcl(token, created.id, guestAcl(guestId));
    await publish(token, created.id);
    const record = await expectRequest(201, '/apps/' + created.id + '/records', {
      method: 'POST', token, body: { data: {} },
    });
    return { app: created, record };
  }
  const inside = await guestApp('bm03-g-open', openSpace.id);
  const outside = await guestApp('bm03-g-closed', closedSpace.id);

  // Real-login ground truth aligns with what the comparison must say
  // (guests read data through the records surface, as in r7-guests).
  const seenInside = await expectRequest(200, '/apps/' + inside.app.id + '/records', { token: guestToken });
  assert.ok(seenInside.items.some(({ id }) => id === inside.record.id), JSON.stringify(seenInside.items));
  const seenOutside = await request('/apps/' + outside.app.id + '/records', { token: guestToken });
  assert.equal(seenOutside.status, 404);

  // Inside the boundary: the explicit grants hold on both sides.
  const openCompare = await expectRequest(201, '/apps/' + inside.app.id + '/permissions/compare', {
    method: 'POST', token, body: { userId: guestId, recordId: inside.record.id },
  });
  for (const key of ['app.view', 'app.create', 'record.view']) {
    const row = openCompare.rows.find(({ key: k }) => k === key);
    assert.equal(row.published, 'allowed', key + ' published: ' + JSON.stringify(openCompare.rows));
    assert.equal(row.draft, 'allowed', key + ' draft: ' + JSON.stringify(openCompare.rows));
  }
  assert.equal(openCompare.summary.canViewRecord.published, 'allowed');
  assert.equal(openCompare.summary.canCreate.draft, 'allowed');

  // Outside the boundary: despite the identical ACL grant, the guest cannot
  // enter the space, so EVERY cell is denied on both sides (the engines'
  // space-boundary semantics) — never allowed, and never upgraded to a
  // fabricated conclusion beyond what the boundary decides.
  const closedCompare = await expectRequest(201, '/apps/' + outside.app.id + '/permissions/compare', {
    method: 'POST', token, body: { userId: guestId, recordId: outside.record.id },
  });
  assert.ok(closedCompare.rows.length >= 7, JSON.stringify(closedCompare.rows));
  for (const row of closedCompare.rows) {
    assert.equal(row.published, 'denied', row.key + ' published: ' + JSON.stringify(closedCompare.rows));
    assert.equal(row.draft, 'denied', row.key + ' draft: ' + JSON.stringify(closedCompare.rows));
    assert.equal(row.changed, false, row.key);
  }
  assert.equal(closedCompare.summary.canViewRecord.published, 'denied');
  assert.equal(closedCompare.summary.canViewRecord.draft, 'denied');
  assert.equal(closedCompare.summary.canCreate.published, 'denied');
  assert.equal(closedCompare.summary.changedForTarget, false);

  // Without a record selection the app cells stay denied while the record
  // cells honestly degrade to indeterminate (no-record-selected) on both
  // sides — the boundary denial is not inflated into a record verdict.
  const noRecord = await expectRequest(201, '/apps/' + outside.app.id + '/permissions/compare', {
    method: 'POST', token, body: { userId: guestId },
  });
  for (const row of noRecord.rows.filter(({ scope }) => scope === 'app')) {
    assert.equal(row.published, 'denied', row.key);
    assert.equal(row.draft, 'denied', row.key);
  }
  for (const row of noRecord.rows.filter(({ scope }) => scope === 'record')) {
    assert.equal(row.published, 'indeterminate', row.key);
    assert.equal(row.draft, 'indeterminate', row.key);
  }
  assert.ok(noRecord.indeterminate.published.some(({ reason }) => reason === 'no-record-selected'));
  assert.ok(noRecord.indeterminate.draft.some(({ reason }) => reason === 'no-record-selected'));
});

// ---------- B-M05 supplement: fidelity 'potential' for draft-only rule versions ----------
// The test-run engine picks, per enabled rule, the newest PUBLISHED version;
// when a newer version exists only as an unpublished draft, the draft is
// what gets shadow-evaluated and every resulting action is downgraded to
// fidelity 'potential' (testrun.ts shadowAutomationActions). A rule that was
// never published at all is not enabled (enable requires a published
// version), so it must contribute nothing. This case asserts 'potential'
// independently of the 'simulated' cases above.

test('B-M05 draft-only automation version: test run reports fidelity potential, not simulated, and writes no formal data', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const { app, title, amount } = await automationApp(token, 'bm05-potential', []);
  const base = '/apps/' + app.id + '/automation';
  const post = (path, body, status = 201) => expectRequest(status, path, { token, method: 'POST', body });
  const notifyConfig = (text) => ruleConfig({ eventType: 'record.created' }, [
    { actionId: randomUUID(), type: 'NOTIFY', notify: { recipientUserIds: [owner.userId], title: text, body: text } },
  ]);

  // v1: published + enabled, so the rule is live in the formal engine.
  const saved = await post(base + '/rules', { name: 'evolving rule', config: notifyConfig('published-v1') });
  const ruleId = saved.rule.id;
  const v1 = saved.version.version;
  await post(`${base}/rules/${ruleId}/grants`, {
    version: v1, sourceAppId: app.id, readableFieldIds: [title.fieldId, amount.fieldId],
    targetAppIds: [], writableFieldIds: [amount.fieldId, title.fieldId], allowedOperations: ['NOTIFY'],
  });
  const preflight = await post(`${base}/rules/${ruleId}/preflight`, { version: v1 });
  assert.equal(preflight.publishable, true, JSON.stringify(preflight.findings));
  await post(`${base}/rules/${ruleId}/publish`, { version: v1 });
  await post(`${base}/rules/${ruleId}/enable`, { enabled: true });

  // v2: saved as a draft ONLY — never granted, preflighted or published.
  const draft = await expectRequest(200, `${base}/rules/${ruleId}/draft`, {
    method: 'PUT', token, body: { config: notifyConfig('draft-v2-unpublished') },
  });
  assert.equal(draft.version, v1 + 1, JSON.stringify(draft));

  // A second rule that exists only as a never-published draft.
  await post(base + '/rules', { name: 'never published rule', config: notifyConfig('never-published') });

  const sql = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await sql.connect();
  try {
    const versions = (await sql.query(
      'SELECT version, status FROM automation_rule_versions WHERE tenant_id = $1 AND rule_id = $2 ORDER BY version',
      [owner.tenantId, ruleId])).rows;
    assert.deepEqual(versions, [
      { version: v1, status: 'published' },
      { version: v1 + 1, status: 'draft' },
    ]);
    const rule = (await sql.query(
      'SELECT current_version, enabled FROM automation_rules WHERE tenant_id = $1 AND id = $2',
      [owner.tenantId, ruleId])).rows[0];
    assert.equal(rule.current_version, v1, 'the draft must not become the current version');
    assert.equal(rule.enabled, true);
    const formalBefore = (await sql.query(
      'SELECT count(*) AS n FROM records WHERE tenant_id = $1 AND app_id = $2',
      [owner.tenantId, app.id])).rows[0];
    assert.equal(Number(formalBefore.n), 0);
  } finally {
    await sql.end();
  }

  const tr = '/apps/' + app.id + '/testrun';
  await expectRequest(201, tr + '/session', { token, method: 'POST', body: {} });
  const created = await expectRequest(201, tr + '/records', {
    token, method: 'POST', body: { data: { [title.fieldId]: 'X', [amount.fieldId]: '1' } },
  });
  const notifies = created.actions.filter(({ kind }) => kind === 'notify');
  assert.equal(notifies.length, 1, JSON.stringify(created.actions));
  // The single notification comes from the UNPUBLISHED draft config (its
  // title exists nowhere else), and its fidelity is exactly 'potential'.
  assert.equal(notifies[0].summary.title, 'draft-v2-unpublished');
  assert.equal(notifies[0].fidelity, 'potential');
  assert.equal(notifies[0].summary.fidelity, 'potential');
  assert.notEqual(notifies[0].fidelity, 'simulated');
  assert.equal(notifies[0].executed, false);
  assert.ok(!created.actions.some(({ fidelity }) => fidelity === 'simulated'),
    'no action may claim simulated fidelity here: ' + JSON.stringify(created.actions));
  assert.ok(!JSON.stringify(created.actions).includes('never-published'),
    'a never-published, never-enabled draft rule must not fire: ' + JSON.stringify(created.actions));

  // Zero formal writes: the app still has no formal records after the run.
  const formalList = await expectRequest(200, '/apps/' + app.id + '/records', { token });
  assert.equal(formalList.items.length, 0, JSON.stringify(formalList.items));
  const sqlAfter = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await sqlAfter.connect();
  try {
    const formalAfter = (await sqlAfter.query(
      'SELECT count(*) AS n FROM records WHERE tenant_id = $1 AND app_id = $2',
      [owner.tenantId, app.id])).rows[0];
    assert.equal(Number(formalAfter.n), 0);
  } finally {
    await sqlAfter.end();
  }
});

test('B-M01 subject-only ACL change moves the digest: a confirmation reviewed against subject A cannot publish subject B', async () => {
  const owner = await provision({ isAdmin: true });
  const colleagueA = await provision({ tenantId: owner.tenantId });
  const colleagueB = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const app = await createApp(token, 'bm01-subject');
  const base = '/apps/' + app.id;
  const aclFor = (userId) => ({
    app: [{ action: 'view', subject: { kind: 'user', id: userId } }],
    record: [{ action: 'view', subject: { kind: 'user', id: userId }, conditions: [] }],
    field: [],
  });
  // v1 goes live granting subject A.
  await setAcl(token, app.id, aclFor(colleagueA.userId));
  await publish(token, app.id);
  // A fresh draft whose ACL still names A: this is the reviewed state.
  await setAcl(token, app.id, aclFor(colleagueA.userId));
  const impact = await expectRequest(201, base + '/publish/impact', { method: 'POST', token, body: {} });
  assert.ok(impact.impactDigest, 'impact must carry a digest');
  // Change ONLY who the rules name: identical structure, subject A -> B.
  // If nested subject ids were stripped from the digest, nothing would
  // move and the A-reviewed confirmation would silently publish B.
  await setAcl(token, app.id, aclFor(colleagueB.userId));
  const stale = await request(base + '/publish', {
    method: 'POST', token,
    body: { expectedBaseVersion: impact.baseVersion, expectedImpactDigest: impact.impactDigest },
  });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.staleImpact, true);
  assert.notEqual(stale.body.impact.impactDigest, impact.impactDigest,
    'swapping the ACL subject must change the digest');
  // The fresh confirmation publishes, and the grant really moved to B.
  await expectRequest(201, base + '/publish', {
    method: 'POST', token,
    body: { expectedBaseVersion: stale.body.impact.baseVersion, expectedImpactDigest: stale.body.impact.impactDigest },
  });
  const seenB = await expectRequest(200, base, { token: await login(colleagueB) });
  assert.equal(seenB.id, app.id);
  const seenA = await request(base, { token: await login(colleagueA) });
  assert.notEqual(seenA.status, 200, 'subject A must no longer have access after the swap');
});
