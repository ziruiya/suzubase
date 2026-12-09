const assert = require('node:assert/strict');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish } = require('./support.cjs');

// Track C counterexamples (DESIGNER-ROUND2-PACKAGE A2/A3 + Dot round-3b §3).
// All scenarios run against the real API so the preview/impact answers are
// checked against real logins, not against the preview's own claims.

async function setAcl(token, appId, acl) {
  return expectRequest(200, `/apps/${appId}/draft/acl`, { method: 'PUT', token, body: acl });
}

test('TC-A2 compare matches the real login after publish (everyone -> assignee only)', async (t) => {
  const owner = await provision({ isAdmin: true });
  const sato = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const satoToken = await login(sato);
  const app = await createApp(token, 'tc-a2');
  const base = '/apps/' + app.id;
  const assignee = await addField(token, app.id, 'assignee', 'user');
  await addField(token, app.id, 'title', 'text');
  await setAcl(token, app.id, {
    app: [{ action: 'view', subject: { kind: 'everyone' } }, { action: 'create', subject: { kind: 'everyone' } }],
    record: [{ action: 'view', subject: { kind: 'everyone' }, conditions: [] }],
    field: [],
  });
  await publish(token, app.id);
  const record = await expectRequest(201, base + '/records', {
    method: 'POST', token, body: { data: { [assignee.fieldId]: owner.userId } },
  });
  // Draft: only the assignee may view records now.
  await setAcl(token, app.id, {
    app: [{ action: 'view', subject: { kind: 'everyone' } }, { action: 'create', subject: { kind: 'everyone' } }],
    record: [{ action: 'view', subject: { kind: 'user-field', id: assignee.fieldId }, conditions: [] }],
    field: [],
  });
  const compare = await expectRequest(201, base + '/permissions/compare', {
    method: 'POST', token, body: { userId: sato.userId, recordId: record.id },
  });
  const row = compare.rows.find(({ key }) => key === 'record.view');
  assert.equal(row.published, 'allowed');
  assert.equal(row.draft, 'denied');
  assert.equal(row.changed, true);
  assert.equal(compare.summary.changedForTarget, true);
  // Publish for real and check with Sato's own session: list hides the
  // record and a direct open is refused — the preview must not be two-faced.
  await publish(token, app.id);
  const list = await expectRequest(200, base + '/records', { token: satoToken });
  assert.ok(!list.items.some(({ id }) => id === record.id), 'record must disappear from Sato list');
  await expectRequest(404, base + '/records/' + record.id, { token: satoToken });
  t.diagnostic(JSON.stringify({ row }));
});

test('TC-A2 indeterminate: field-based rule with an empty assignee value is not a definite answer', async (t) => {
  const owner = await provision({ isAdmin: true });
  const sato = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const app = await createApp(token, 'tc-indeterminate');
  const base = '/apps/' + app.id;
  const assignee = await addField(token, app.id, 'assignee', 'user');
  await setAcl(token, app.id, {
    app: [{ action: 'view', subject: { kind: 'everyone' } }, { action: 'create', subject: { kind: 'everyone' } }],
    record: [{ action: 'view', subject: { kind: 'everyone' }, conditions: [] }],
    field: [],
  });
  await publish(token, app.id);
  const record = await expectRequest(201, base + '/records', {
    method: 'POST', token, body: { data: {} },
  });
  await setAcl(token, app.id, {
    app: [{ action: 'view', subject: { kind: 'everyone' } }, { action: 'create', subject: { kind: 'everyone' } }],
    record: [{ action: 'view', subject: { kind: 'user-field', id: assignee.fieldId }, conditions: [] }],
    field: [],
  });
  const compare = await expectRequest(201, base + '/permissions/compare', {
    method: 'POST', token, body: { userId: sato.userId, recordId: record.id },
  });
  const row = compare.rows.find(({ key }) => key === 'record.view');
  assert.equal(row.draft, 'indeterminate');
  const hit = compare.indeterminate.draft.find(({ object }) => object === assignee.fieldId);
  assert.ok(hit, 'indeterminate must name the object');
  assert.ok(hit.reason && hit.nextStep, 'indeterminate must carry reason and next step');
  t.diagnostic(JSON.stringify({ row, hit }));
});

test('TC-A3 stale impact: publishing with an old expectedBaseVersion is recomputed and blocked', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'tc-stale');
  const base = '/apps/' + app.id;
  const field = await addField(token, app.id, 'title', 'text');
  const v1 = await publish(token, app.id);
  // Admin A edits and reads the impact statement (baseVersion = current).
  await expectRequest(200, base + '/draft/fields/' + field.fieldId, {
    method: 'PATCH', token, body: { name: 'Title A' },
  });
  const impact = await expectRequest(201, base + '/publish/impact', { method: 'POST', token });
  assert.equal(impact.baseVersion, v1.publishedSchemaVersion);
  // Admin B (same session user, second change) publishes first.
  const v2 = await publish(token, app.id);
  // A new draft appears; A tries to publish it against the stale statement.
  const extra = await addField(token, app.id, 'memo', 'text');
  assert.ok(extra.fieldId);
  const stale = await expectRequest(409, base + '/publish', {
    method: 'POST', token, body: { expectedBaseVersion: impact.baseVersion },
  });
  assert.equal(stale.staleImpact, true);
  assert.equal(stale.impact.baseVersion, v2.publishedSchemaVersion);
});

test('TC-A3 blocking unknown: unverifiable access blocks publish even with acknowledgements', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'tc-blocking');
  const base = '/apps/' + app.id;
  const assignee = await addField(token, app.id, 'assignee', 'user');
  await setAcl(token, app.id, {
    app: [{ action: 'view', subject: { kind: 'everyone' } }, { action: 'create', subject: { kind: 'everyone' } }],
    record: [{ action: 'view', subject: { kind: 'everyone' }, conditions: [] }],
    field: [],
  });
  await publish(token, app.id);
  await expectRequest(201, base + '/records', { method: 'POST', token, body: { data: {} } });
  await setAcl(token, app.id, {
    app: [{ action: 'view', subject: { kind: 'everyone' } }, { action: 'create', subject: { kind: 'everyone' } }],
    record: [{ action: 'view', subject: { kind: 'user-field', id: assignee.fieldId }, conditions: [] }],
    field: [],
  });
  const impact = await expectRequest(201, base + '/publish/impact', { method: 'POST', token });
  assert.equal(impact.hasBlockingUnknowns, true);
  const blocking = impact.unknowns.filter(({ level }) => level === 'blocking');
  assert.ok(blocking.some(({ category }) => category === 'access'));
  const refused = await expectRequest(409, base + '/publish', {
    method: 'POST', token,
    body: { expectedBaseVersion: impact.baseVersion, acknowledgeLowRiskUnknowns: impact.unknowns.map(({ id }) => id) },
  });
  assert.ok(refused.blockingUnknowns.length >= 1);
});

test('TC-A3 low-risk unknown: needs acknowledgement, then publishes', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'tc-lowrisk');
  const base = '/apps/' + app.id;
  const amount = await addField(token, app.id, 'amount', 'number');
  await publish(token, app.id);
  const view = await expectRequest(201, base + '/draft/views', {
    method: 'POST', token,
    body: { name: 'By amount', columns: [{ fieldId: amount.fieldId, width: 140 }], conditions: [], sort: { fieldId: amount.fieldId, direction: 'asc' } },
  });
  assert.ok(view.views.length >= 1);
  await publish(token, app.id);
  await expectRequest(200, base + '/draft/fields/' + amount.fieldId, {
    method: 'PATCH', token, body: { name: 'Amount renamed' },
  });
  const impact = await expectRequest(201, base + '/publish/impact', { method: 'POST', token });
  const low = impact.unknowns.filter(({ level }) => level === 'low');
  assert.ok(low.some(({ id }) => id === `view-reference:${amount.fieldId}`), JSON.stringify(impact.unknowns));
  await expectRequest(409, base + '/publish', {
    method: 'POST', token, body: { expectedBaseVersion: impact.baseVersion },
  });
  const published = await expectRequest(201, base + '/publish', {
    method: 'POST', token,
    body: { expectedBaseVersion: impact.baseVersion, acknowledgeLowRiskUnknowns: low.map(({ id }) => id) },
  });
  assert.ok(published.publishedSchemaVersion >= 3);
});

test('TC-A3 pure label rename: no warnings, one guarded publish succeeds', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'tc-label');
  const base = '/apps/' + app.id;
  const field = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  await expectRequest(200, base + '/draft/fields/' + field.fieldId, {
    method: 'PATCH', token, body: { name: 'Title renamed' },
  });
  const impact = await expectRequest(201, base + '/publish/impact', { method: 'POST', token });
  assert.deepEqual(impact.unknowns, []);
  assert.equal(impact.affected.removedOptionUsage.length, 0);
  assert.equal(impact.affected.removedFieldValues.length, 0);
  const rename = impact.changes.find(({ kind }) => kind === 'field-renamed');
  assert.equal(rename.labelOnly, true);
  const published = await expectRequest(201, base + '/publish', {
    method: 'POST', token, body: { expectedBaseVersion: impact.baseVersion },
  });
  assert.equal(published.publishedSchemaVersion, impact.baseVersion + 1);
});

test('TC share-in-one-publish: shareWithColleagues takes effect in the same publish', async () => {
  const owner = await provision({ isAdmin: true });
  const colleague = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const colleagueToken = await login(colleague);
  const app = await createApp(token, 'tc-share');
  const base = '/apps/' + app.id;
  await addField(token, app.id, 'title', 'text');
  await expectRequest(404, base, { token: colleagueToken });
  const published = await expectRequest(201, base + '/publish', {
    method: 'POST', token, body: { shareWithColleagues: true },
  });
  assert.ok(published.publishedSchemaVersion >= 1);
  const seen = await expectRequest(200, base, { token: colleagueToken });
  assert.equal(seen.id, app.id);
  const created = await expectRequest(201, base + '/records', {
    method: 'POST', token: colleagueToken, body: { data: {} },
  });
  assert.ok(created.id);
});

test('TC delete-at-initiation: dependencies of a field are named on request', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'tc-dependencies');
  const base = '/apps/' + app.id;
  const price = await addField(token, app.id, 'price', 'number');
  await expectRequest(201, base + '/fields', {
    method: 'POST', token,
    body: { code: 'total', name: 'total', type: 'calculation', formula: [{ kind: 'field', fieldId: price.fieldId }] },
  });
  await publish(token, app.id);
  await expectRequest(201, base + '/records', {
    method: 'POST', token, body: { data: { [price.fieldId]: '10' } },
  });
  const deps = await expectRequest(201, base + '/draft/dependencies', {
    method: 'POST', token, body: { fieldId: price.fieldId },
  });
  assert.equal(deps.hasDependencies, true);
  assert.equal(deps.recordCount, 1);
  assert.ok(deps.affected.some(({ kind }) => kind === 'formula'));
});
