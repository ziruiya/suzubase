const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { provision, request, expectRequest, login, publish } = require('./support.cjs');

async function sql(text, params = []) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

const addField = (token, appId, body) =>
  expectRequest(201, `/apps/${appId}/fields`, { method: 'POST', token, body });
const createAppIn = (token, body) =>
  expectRequest(201, '/apps', { method: 'POST', token, body });

function state(code, name, props = {}) {
  return { id: randomUUID(), code, name, initial: false, terminal: false, assignees: [], ...props };
}

async function publishedFields(token, appId) {
  const app = await expectRequest(200, '/apps/' + appId, { token });
  return app.fields ?? [];
}
const fieldByCode = async (token, appId, code) =>
  (await publishedFields(token, appId)).find((field) => field.code === code);

/** Source fixture: a space with apps A (customers) and B (orders), plus an
 * outside app C. B looks up A (in-template) and C (outside), relates to A,
 * has a record action targeting A, and a workflow mixing a concrete user
 * assignee with a creator assignee. */
async function buildSource(token, owner) {
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token, body: { name: '営業スペース', visibility: 'public' },
  });
  const appA = await createAppIn(token, { code: 'tpl-customers', name: '顧客マスタ', spaceId: space.id });
  const aKey = await addField(token, appA.id, { code: 'key', name: '顧客ID', type: 'text', uniqueValue: true });
  const aName = await addField(token, appA.id, { code: 'name', name: '顧客名', type: 'text' });
  await publish(token, appA.id);

  const appC = await createAppIn(token, { code: 'tpl-external', name: '外部マスタ' });
  const cKey = await addField(token, appC.id, { code: 'key', name: '外部ID', type: 'text', uniqueValue: true });
  await publish(token, appC.id);

  const appB = await createAppIn(token, { code: 'tpl-orders', name: '注文', spaceId: space.id });
  const bKey = await addField(token, appB.id, { code: 'cust_key', name: '顧客ID', type: 'text' });
  const bCopied = await addField(token, appB.id, { code: 'cust_name', name: '顧客名', type: 'text' });
  await addField(token, appB.id, {
    code: 'cust_lookup', name: '顧客Lookup', type: 'lookup',
    lookup: {
      appId: appA.id, keyFieldId: aKey.fieldId, localKeyFieldId: bKey.fieldId,
      copies: [{ sourceFieldId: aName.fieldId, targetFieldId: bCopied.fieldId }],
    },
  });
  const bExtKey = await addField(token, appB.id, { code: 'ext_key', name: '外部ID', type: 'text' });
  const bExtCopy = await addField(token, appB.id, { code: 'ext_copy', name: '外部コピー', type: 'text' });
  await addField(token, appB.id, {
    code: 'ext_lookup', name: '外部Lookup', type: 'lookup',
    lookup: {
      appId: appC.id, keyFieldId: cKey.fieldId, localKeyFieldId: bExtKey.fieldId,
      copies: [{ sourceFieldId: cKey.fieldId, targetFieldId: bExtCopy.fieldId }],
    },
  });
  await addField(token, appB.id, {
    code: 'cust_related', name: '顧客関連', type: 'related',
    related: {
      appId: appA.id, localFieldId: bKey.fieldId, matchFieldId: aKey.fieldId,
      displayFieldIds: [aName.fieldId], pageSize: 10,
    },
  });
  const open = state('open', 'Open', { initial: true, assignees: [{ kind: 'creator' }] });
  const review = state('review', 'Review', { assignees: [{ kind: 'user', id: owner.userId }] });
  const done = state('done', 'Done', { terminal: true });
  const submit = {
    id: randomUUID(), name: 'Submit', fromStateId: open.id, toStateId: review.id,
    assignees: [{ kind: 'user', id: owner.userId }], conditions: [],
  };
  await expectRequest(200, `/apps/${appB.id}/workflow/draft`, {
    method: 'PUT', token, body: { states: [open, review, done], actions: [submit] },
  });
  await expectRequest(201, `/apps/${appB.id}/workflow/publish`, { method: 'POST', token });
  await expectRequest(200, `/apps/${appB.id}/workflow/enabled`, {
    method: 'PATCH', token, body: { enabled: true },
  });
  await expectRequest(200, `/apps/${appB.id}/draft/actions`, {
    method: 'PUT', token,
    body: {
      actions: [{
        name: 'Follow-up customer', targetAppId: appA.id,
        mappings: [{ targetFieldId: aName.fieldId, source: { kind: 'field', fieldId: bCopied.fieldId } }],
      }],
    },
  });
  await publish(token, appB.id);
  return { space, appA, appB, appC, aKey, aName };
}

test('E-01: space template round trip remaps in-template references and discloses every loss', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const src = await buildSource(token, owner);

  const created = await expectRequest(201, '/space-templates', {
    method: 'POST', token, body: { spaceId: src.space.id, name: '営業テンプレート' },
  });
  assert.equal(created.template.appCount, 2);
  assert.deepEqual(created.skippedApps, []);

  const built = await expectRequest(201, `/space-templates/${created.template.id}/create-space`, {
    method: 'POST', token, body: { name: '支店スペース' },
  });
  assert.equal(built.apps.length, 2);
  const newA = built.apps.find((app) => app.sourceAppId === src.appA.id);
  const newB = built.apps.find((app) => app.sourceAppId === src.appB.id);
  assert.ok(newA && newB && newA.appId !== src.appA.id && newB.appId !== src.appB.id);
  assert.equal(newA.code, 'tpl-customers-2', 'tenant-wide code collision gets a deterministic suffix');

  const newAKey = await fieldByCode(token, newA.appId, 'key');
  const newAName = await fieldByCode(token, newA.appId, 'name');
  const lookup = await fieldByCode(token, newB.appId, 'cust_lookup');
  assert.equal(lookup.type, 'lookup');
  assert.equal(lookup.lookup.appId, newA.appId, 'in-template lookup target remapped to the new app');
  assert.equal(lookup.lookup.keyFieldId, newAKey.fieldId);
  assert.equal(lookup.lookup.copies[0].sourceFieldId, newAName.fieldId);
  const related = await fieldByCode(token, newB.appId, 'cust_related');
  assert.equal(related.related.appId, newA.appId);
  assert.equal(related.related.matchFieldId, newAKey.fieldId);
  assert.deepEqual(related.related.displayFieldIds, [newAName.fieldId]);

  const external = await fieldByCode(token, newB.appId, 'ext_lookup');
  assert.equal(external.type, 'text', 'outside lookup converted to text');
  assert.equal(external.lookup ?? null, null);
  assert.ok(built.convertedFields.some((entry) => entry.fieldCode === 'ext_lookup'));

  const newBApp = await expectRequest(200, '/apps/' + newB.appId, { token });
  assert.equal(newBApp.actions.length, 1);
  assert.equal(newBApp.actions[0].targetAppId, newA.appId, 'record action target remapped');
  assert.equal(newBApp.actions[0].mappings[0].targetFieldId, newAName.fieldId);

  assert.ok(built.strippedAssignees.some((entry) => entry.appCode === newB.code && entry.count >= 1));
  const states = await sql(
    'SELECT assignees FROM workflow_states WHERE tenant_id = $1 AND app_id = $2',
    [owner.tenantId, newB.appId]);
  const allAssignees = states.flatMap((row) => row.assignees);
  assert.ok(allAssignees.some((entry) => entry.kind === 'creator'), 'creator assignee survives');
  assert.ok(!allAssignees.some((entry) => entry.kind === 'user'), 'concrete user assignees are stripped');

  const record = await expectRequest(201, `/apps/${newA.appId}/records`, {
    method: 'POST', token, body: { data: { [newAKey.fieldId]: 'C-1', [newAName.fieldId]: '山田' } },
  });
  assert.ok(record.id, 'the built app is published and usable');
});

test('E-06: a built workflow application creates records and runs its workflow (E-CODE-01)', async () => {
  const owner = await provision({ isAdmin: true });
  const ownerToken = await login(owner);
  const { space, appB } = await buildSource(ownerToken, owner);
  const created = await expectRequest(201, '/space-templates', {
    token: ownerToken, method: 'POST', body: { spaceId: space.id, name: 'E6 template' },
  });
  const built = await expectRequest(201, '/space-templates/' + created.template.id + '/create-space', {
    token: ownerToken, method: 'POST', body: { name: 'E6 built space' },
  });
  assert.ok(Array.isArray(built.workflowNotes));
  const newB = built.apps.find((entry) => entry.sourceAppId === appB.id);
  assert.ok(await fieldByCode(ownerToken, newB.appId, 'cust_name'), 'the built orders app carries its fields');
  // The regression: workflowEnabled=true with only a draft definition made
  // record creation throw "Enabled workflow has no published version".
  // (Empty data: the fixture's plain fields are lookup snapshot targets.)
  const record = await expectRequest(201, '/apps/' + newB.appId + '/records', {
    token: ownerToken, method: 'POST', body: { data: {} },
  });
  const view = (await expectRequest(200, '/apps/' + newB.appId + '/records/' + record.id + '/workflow', { token: ownerToken })).workflow;
  assert.equal(view.state.code, 'open');
  assert.deepEqual(view.assignees.map(({ id }) => id), [owner.userId]);
  const submit = view.actions.find((action) => action.name === 'Submit') ?? view.actions.find((action) => !action.reason);
  assert.ok(submit, 'the submit action is executable from the initial state');
  await expectRequest(201, '/apps/' + newB.appId + '/records/' + record.id + '/workflow/actions', {
    token: ownerToken, method: 'POST', body: { action_id: submit.id, revision: record.revision },
  });
  const after = (await expectRequest(200, '/apps/' + newB.appId + '/records/' + record.id + '/workflow', { token: ownerToken })).workflow;
  assert.equal(after.state.code, 'review');
});

test('E-07: enablement happens only after publish — the persisted state is safe at every instant (E-CODE-01-R1)', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  // Scenario 1: source workflow enabled. After instantiation the built app
  // must be enabled WITH a published workflow, and the global invariant
  // (enabled without a published workflow) must hold for the whole space.
  const src = await buildSource(token, owner);
  const created = await expectRequest(201, '/space-templates', {
    token, method: 'POST', body: { spaceId: src.space.id, name: 'E7 template' },
  });
  const built = await expectRequest(201, '/space-templates/' + created.template.id + '/create-space', {
    token, method: 'POST', body: { name: 'E7 built space' },
  });
  const violations = await sql(
    `SELECT count(*)::int AS n FROM apps a WHERE a.space_id = $1 AND a.workflow_enabled
       AND NOT EXISTS (SELECT 1 FROM workflow_definitions d
         WHERE d.tenant_id = a.tenant_id AND d.app_id = a.id AND d.status = 'published')`,
    [built.space.id]);
  assert.equal(violations[0].n, 0);
  const builtB = built.apps.find((entry) => entry.sourceAppId === src.appB.id);
  const bRow = await sql('SELECT workflow_enabled FROM apps WHERE id = $1', [builtB.appId]);
  assert.equal(bRow[0].workflow_enabled, true);

  // Scenario 2: source workflow published but NOT enabled. The built app
  // must end with a published workflow that stays disabled, records must
  // work normally, and no workflow note may be produced.
  const space2 = await expectRequest(201, '/spaces', {
    token, method: 'POST', body: { name: 'E7 source two', visibility: 'public' },
  });
  const appW = await createAppIn(token, { code: 'e7-disabled', name: 'Disabled WF', spaceId: space2.id });
  await addField(token, appW.id, { code: 'title', name: 'Title', type: 'text' });
  const open = state('open', 'Open', { initial: true, assignees: [{ kind: 'creator' }] });
  const done = state('done', 'Done', { terminal: true });
  await expectRequest(200, '/apps/' + appW.id + '/workflow/draft', {
    method: 'PUT', token,
    body: { states: [open, done], actions: [{ id: randomUUID(), name: 'Finish', fromStateId: open.id, toStateId: done.id, assignees: [{ kind: 'creator' }], conditions: [] }] },
  });
  await expectRequest(201, '/apps/' + appW.id + '/workflow/publish', { method: 'POST', token });
  await publish(token, appW.id);
  const created2 = await expectRequest(201, '/space-templates', {
    token, method: 'POST', body: { spaceId: space2.id, name: 'E7 template two' },
  });
  const built2 = await expectRequest(201, '/space-templates/' + created2.template.id + '/create-space', {
    token, method: 'POST', body: { name: 'E7 built space two' },
  });
  assert.deepEqual(built2.workflowNotes, []);
  const newW = built2.apps[0];
  const wRow = await sql(
    `SELECT a.workflow_enabled, (SELECT d.status FROM workflow_definitions d
       WHERE d.tenant_id = a.tenant_id AND d.app_id = a.id ORDER BY d.version DESC LIMIT 1) AS def_status
     FROM apps a WHERE a.id = $1`, [newW.appId]);
  assert.equal(wRow[0].workflow_enabled, false);
  assert.equal(wRow[0].def_status, 'published');
  const record = await expectRequest(201, '/apps/' + newW.appId + '/records', {
    token, method: 'POST', body: { data: {} },
  });
  const view = await expectRequest(200, '/apps/' + newW.appId + '/records/' + record.id + '/workflow', { token });
  assert.equal(view.workflow, null);
});

test('E-02: rename and delete manage the catalog; deletion leaves built spaces untouched', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const src = await buildSource(token, owner);
  const created = await expectRequest(201, '/space-templates', {
    method: 'POST', token, body: { spaceId: src.space.id, name: 'Before' },
  });
  const renamed = await expectRequest(200, `/space-templates/${created.template.id}`, {
    method: 'PATCH', token, body: { name: 'After' },
  });
  assert.equal(renamed.name, 'After');
  const built = await expectRequest(201, `/space-templates/${created.template.id}/create-space`, {
    method: 'POST', token, body: { name: '残るスペース' },
  });
  const removed = await expectRequest(200, `/space-templates/${created.template.id}`, {
    method: 'DELETE', token,
  });
  assert.equal(removed.deleted, true);
  const gone = await request(`/space-templates/${created.template.id}`, { token });
  assert.equal(gone.status, 404);
  const spaceAfter = await expectRequest(200, '/spaces/' + built.space.id, { token });
  assert.equal(spaceAfter.space.name, '残るスペース');
});

test('E-03: permission gates — space managers create, app creators instantiate, tenants are isolated', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const src = await buildSource(token, owner);
  const created = await expectRequest(201, '/space-templates', {
    method: 'POST', token, body: { spaceId: src.space.id, name: '権限確認' },
  });

  const member = await provision({ tenantId: owner.tenantId });
  const memberToken = await login(member);
  const memberCreate = await request('/space-templates', {
    method: 'POST', token: memberToken, body: { spaceId: src.space.id, name: 'Nope' },
  });
  assert.equal(memberCreate.status, 404, 'a non-manager of the space cannot snapshot it');

  const noCreate = await provision({ tenantId: owner.tenantId, canCreateApps: false });
  const noCreateToken = await login(noCreate);
  const use = await request(`/space-templates/${created.template.id}/create-space`, {
    method: 'POST', token: noCreateToken, body: { name: '作れない' },
  });
  assert.equal(use.status, 403, 'instantiation requires the app-creation right');

  const outsider = await provision();
  const outsiderToken = await login(outsider);
  const peek = await request(`/space-templates/${created.template.id}`, { token: outsiderToken });
  assert.equal(peek.status, 404, 'templates are invisible across tenants');
  const list = await expectRequest(200, '/space-templates', { token: outsiderToken });
  assert.deepEqual(list, []);
});

test('E-04: the snapshot is frozen — later edits to the source do not leak into builds', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const src = await buildSource(token, owner);
  const created = await expectRequest(201, '/space-templates', {
    method: 'POST', token, body: { spaceId: src.space.id, name: '凍結確認' },
  });
  await expectRequest(200, `/apps/${src.appA.id}/draft/fields/${src.aName.fieldId}`, {
    method: 'PATCH', token, body: { name: '改名後' },
  });
  await publish(token, src.appA.id);
  const built = await expectRequest(201, `/space-templates/${created.template.id}/create-space`, {
    method: 'POST', token, body: { name: '凍結スペース' },
  });
  const newA = built.apps.find((app) => app.sourceAppId === src.appA.id);
  const nameField = await fieldByCode(token, newA.appId, 'name');
  assert.equal(nameField.name, '顧客名', 'the build uses the snapshot, not the edited source');
});

test('E-05: an unpublished application in the space is skipped and reported, not silently dropped', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const src = await buildSource(token, owner);
  await createAppIn(token, { code: 'tpl-draft', name: '未公開', spaceId: src.space.id });
  const created = await expectRequest(201, '/space-templates', {
    method: 'POST', token, body: { spaceId: src.space.id, name: '未公開含む' },
  });
  assert.equal(created.template.appCount, 2);
  assert.deepEqual(created.skippedApps.map((entry) => entry.name), ['未公開']);
});
