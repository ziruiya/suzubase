'use strict';
// J1 form variants (Web-side scene forms): definition surface,
// subject resolution, write-path enforcement, gate behavior and the
// draft/publish lifecycle (brief 8 C1-C5, C7, C8, C10; C6/C9 are
// covered by the browser suite and docs checks).
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const {
  configureRuntime, createApp, expectRequest, login, provision, publish, request,
} = require('./support.cjs');

configureRuntime();

async function db(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

const layoutOf = (...entries) => entries.map((entry) => (typeof entry === 'string'
  ? { id: randomUUID(), cells: [{ fieldId: entry, width: 12 }] }
  : { id: randomUUID(), cells: [entry] }));

async function setGate(adminToken, state) {
  await expectRequest(200, '/tenant/feature-gates/j1-form-variants', {
    method: 'PUT', token: adminToken, body: { state },
  });
}

/**
 * World: tenant admin (app manager) + members A and B with identical
 * app grants. Fields: title (text, required), contact (email),
 * amount (number), choice (radio a/b), docs (attachment).
 */
async function buildWorld(code) {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const memberA = await provision({ tenantId: admin.tenantId });
  const tokenA = await login(memberA);
  const memberB = await provision({ tenantId: admin.tenantId });
  const tokenB = await login(memberB);
  const app = await createApp(adminToken, code);
  const base = '/apps/' + app.id;
  const add = async (body) => expectRequest(201, base + '/fields', { method: 'POST', token: adminToken, body });
  const title = await add({ code: 'title', name: 'Title', type: 'text', required: true });
  const contact = await add({ code: 'contact', name: 'Contact', type: 'email' });
  const amount = await add({ code: 'amount', name: 'Amount', type: 'number' });
  const choice = await add({
    code: 'choice', name: 'Choice', type: 'radio',
    options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }],
  });
  const docs = await add({ code: 'docs', name: 'Docs', type: 'attachment' });
  const all = [title, contact, amount, choice, docs];
  const subjects = [memberA, memberB].map((member) => ({ kind: 'user', id: member.userId }));
  await expectRequest(200, base + '/draft/acl', {
    method: 'PUT', token: adminToken,
    body: {
      app: subjects.flatMap((subject) => ['view', 'create', 'edit'].map((action) => ({ action, subject }))),
      record: subjects.flatMap((subject) => ['view', 'edit'].map((action) => ({ action, subject, conditions: [] }))),
      field: subjects.flatMap((subject) => all.flatMap((field) => ['view', 'edit']
        .map((action) => ({ fieldId: field.fieldId, action, subject })))),
    },
  });
  await publish(adminToken, app.id);
  return {
    admin, adminToken, memberA, tokenA, memberB, tokenB, app, base,
    fields: { title, contact, amount, choice, docs },
  };
}

const variantBody = (w, overrides = {}) => ({
  name: 'Field work',
  color: '#3366cc',
  layout: layoutOf(
    w.fields.title.fieldId,
    { fieldId: w.fields.amount.fieldId, width: 12, ui: { kind: 'count', step: 5 } },
    { fieldId: w.fields.choice.fieldId, width: 12, ui: { kind: 'large-choice' } },
  ),
  subjects: [{ kind: 'user', id: w.memberA.userId }],
  priority: 10,
  enabled: true,
  ...overrides,
});

test('J1 gate: deferred hides the definition API and leaves runtime untouched (C7)', async () => {
  const w = await buildWorld('j1gate');
  await expectRequest(404, w.base + '/draft/form-variants', { token: w.adminToken });
  await expectRequest(404, w.base + '/draft/form-variants', {
    method: 'POST', token: w.adminToken, body: variantBody(w),
  });
  const published = await expectRequest(200, w.base, { token: w.tokenA });
  assert.equal('formVariant' in published, false);
  // Standard create path is unaffected while the gate is deferred.
  const record = await expectRequest(201, w.base + '/records', {
    method: 'POST', token: w.tokenA,
    body: { data: { [w.fields.title.fieldId]: 'T1', [w.fields.contact.fieldId]: 'a@example.test' } },
  });
  assert.equal(record.data[w.fields.contact.fieldId], 'a@example.test');
});

test('J1 definitions: save-time validation refuses unknown fields and missing required fields (C2, C3)', async () => {
  const w = await buildWorld('j1valid');
  await setGate(w.adminToken, 'available');
  // Unknown field id in the layout -> 422.
  await expectRequest(422, w.base + '/draft/form-variants', {
    method: 'POST', token: w.adminToken,
    body: variantBody(w, { layout: layoutOf(w.fields.title.fieldId, randomUUID()) }),
  });
  // Required field (title) missing from the variant -> 422.
  await expectRequest(422, w.base + '/draft/form-variants', {
    method: 'POST', token: w.adminToken,
    body: variantBody(w, { layout: layoutOf(w.fields.amount.fieldId) }),
  });
  // Interface kind on an incompatible field type -> 422.
  await expectRequest(422, w.base + '/draft/form-variants', {
    method: 'POST', token: w.adminToken,
    body: variantBody(w, {
      layout: layoutOf(w.fields.title.fieldId,
        { fieldId: w.fields.amount.fieldId, width: 12, ui: { kind: 'signature' } }),
    }),
  });
  // Non-input field reference (a calculation-style target): an unknown
  // subject kind is refused by input parsing (400).
  await expectRequest(400, w.base + '/draft/form-variants', {
    method: 'POST', token: w.adminToken,
    body: variantBody(w, { subjects: [{ kind: 'creator' }] }),
  });
  // A plain member cannot see the definition surface at all.
  await expectRequest(404, w.base + '/draft/form-variants', { token: w.tokenA });
});

test('J1 lifecycle: draft variants are inert until publish; resolution, priority and fallback (C1, C4, C10)', async () => {
  const w = await buildWorld('j1life');
  await setGate(w.adminToken, 'available');
  const created = await expectRequest(201, w.base + '/draft/form-variants', {
    method: 'POST', token: w.adminToken, body: variantBody(w),
  });
  const v1 = created.variant;
  assert.equal(v1.name, 'Field work');
  // Draft only: the published app payload carries no variant yet (C10).
  let published = await expectRequest(200, w.base, { token: w.tokenA });
  assert.equal('formVariant' in published, false);
  await publish(w.adminToken, w.app.id);
  // Member A matches the user subject -> variant form (C1, C4).
  published = await expectRequest(200, w.base, { token: w.tokenA });
  assert.equal(published.formVariant.id, v1.id);
  assert.deepEqual(published.formVariant.fields.map((f) => f.fieldId).sort(),
    [w.fields.title.fieldId, w.fields.amount.fieldId, w.fields.choice.fieldId].sort());
  const amountCell = published.formVariant.formLayout.flatMap((row) => row.cells)
    .find((cell) => cell.fieldId === w.fields.amount.fieldId);
  assert.deepEqual(amountCell.ui, { kind: 'count', step: 5 });
  // Member B matches nothing -> standard form, no variant key (C4).
  published = await expectRequest(200, w.base, { token: w.tokenB });
  assert.equal('formVariant' in published, false);

  // A lower-priority everyone variant: A still wins V1, B falls to V2.
  const v2 = (await expectRequest(201, w.base + '/draft/form-variants', {
    method: 'POST', token: w.adminToken,
    body: variantBody(w, {
      name: 'Everyone', priority: 20, subjects: [{ kind: 'everyone' }],
      layout: layoutOf(w.fields.title.fieldId, w.fields.contact.fieldId),
    }),
  })).variant;
  await publish(w.adminToken, w.app.id);
  published = await expectRequest(200, w.base, { token: w.tokenA });
  assert.equal(published.formVariant.id, v1.id);
  published = await expectRequest(200, w.base, { token: w.tokenB });
  assert.equal(published.formVariant.id, v2.id);

  // Same priority, created later: creation order breaks the tie (V1 wins).
  const v3 = (await expectRequest(201, w.base + '/draft/form-variants', {
    method: 'POST', token: w.adminToken,
    body: variantBody(w, { name: 'Later twin', layout: layoutOf(w.fields.title.fieldId) }),
  })).variant;
  await publish(w.adminToken, w.app.id);
  published = await expectRequest(200, w.base, { token: w.tokenA });
  assert.equal(published.formVariant.id, v1.id);

  // Disabling V1 and V3 leaves A on the everyone variant (fallback chain).
  for (const variant of [v1, v3]) {
    const current = (await expectRequest(200, w.base + '/draft/form-variants', { token: w.adminToken }))
      .variants.find((entry) => entry.id === variant.id);
    const { id: _id, ...body } = current;
    await expectRequest(200, w.base + '/draft/form-variants/' + variant.id, {
      method: 'PUT', token: w.adminToken, body: { ...body, enabled: false },
    });
  }
  await publish(w.adminToken, w.app.id);
  published = await expectRequest(200, w.base, { token: w.tokenA });
  assert.equal(published.formVariant.id, v2.id);

  // Deleting every variant restores the standard form for everyone.
  const draft = await expectRequest(200, w.base + '/draft/form-variants', { token: w.adminToken });
  for (const variant of draft.variants) {
    await expectRequest(200, w.base + '/draft/form-variants/' + variant.id, {
      method: 'DELETE', token: w.adminToken,
    });
  }
  await publish(w.adminToken, w.app.id);
  published = await expectRequest(200, w.base, { token: w.tokenA });
  assert.equal('formVariant' in published, false);

  // C10 audit: variant mutations are on the app-config.set chain.
  const events = await db(async (client) => (await client.query(
    `SELECT count(*)::int AS n FROM space_audit_events
     WHERE tenant_id = $1 AND app_id = $2 AND action = 'app-config.set'
       AND details->>'component' = 'formVariants'`,
    [w.admin.tenantId, w.app.id])).rows);
  assert.ok(events[0].n >= 5, `expected >=5 formVariants audit events, got ${events[0].n}`);
});

test('J1 group subjects resolve through membership (C4)', async () => {
  const w = await buildWorld('j1group');
  await setGate(w.adminToken, 'available');
  const group = await expectRequest(201, '/tenant/groups', {
    method: 'POST', token: w.adminToken, body: { name: 'Field team' },
  });
  await expectRequest(200, `/tenant/groups/${group.id}/members/${w.memberA.userId}`, {
    method: 'PUT', token: w.adminToken, body: { included: true },
  });
  const created = await expectRequest(201, w.base + '/draft/form-variants', {
    method: 'POST', token: w.adminToken,
    body: variantBody(w, { subjects: [{ kind: 'group', id: group.id }] }),
  });
  await publish(w.adminToken, w.app.id);
  const forA = await expectRequest(200, w.base, { token: w.tokenA });
  assert.equal(forA.formVariant.id, created.variant.id);
  const forB = await expectRequest(200, w.base, { token: w.tokenB });
  assert.equal('formVariant' in forB, false);
});

test('J1 enforcement: writes outside the resolved variant are refused, stored values preserved (C5)', async () => {
  const w = await buildWorld('j1force');
  await setGate(w.adminToken, 'available');
  await expectRequest(201, w.base + '/draft/form-variants', {
    method: 'POST', token: w.adminToken, body: variantBody(w),
  });
  await publish(w.adminToken, w.app.id);
  const t = w.fields.title.fieldId; const c = w.fields.contact.fieldId;
  const a = w.fields.amount.fieldId; const ch = w.fields.choice.fieldId;
  // Create carrying an outside field (contact) is refused for A.
  await expectRequest(403, w.base + '/records', {
    method: 'POST', token: w.tokenA,
    body: { data: { [t]: 'X', [c]: 'a@example.test' } },
  });
  // Create inside the variant succeeds.
  const record = await expectRequest(201, w.base + '/records', {
    method: 'POST', token: w.tokenA,
    body: { data: { [t]: 'X', [a]: '3', [ch]: 'a' } },
  });
  // B (no variant) enriches the record with the outside field.
  const byB = await expectRequest(200, w.base + '/records/' + record.id, {
    method: 'PUT', token: w.tokenB,
    body: { revision: record.revision, data: { [t]: 'X', [a]: '3', [ch]: 'a', [c]: 'b@example.test' } },
  });
  assert.equal(byB.data[c], 'b@example.test');
  // A edits inside fields only: outside value is preserved untouched.
  const byA = await expectRequest(200, w.base + '/records/' + record.id, {
    method: 'PUT', token: w.tokenA,
    body: { revision: byB.revision, data: { [t]: 'Y', [a]: '4', [ch]: 'b' } },
  });
  assert.equal(byA.data[c], 'b@example.test');
  assert.equal(byA.data[t], 'Y');
  // A tries to write the outside field directly (full + single-field).
  await expectRequest(403, w.base + '/records/' + record.id, {
    method: 'PUT', token: w.tokenA,
    body: { revision: byA.revision, data: { [t]: 'Y', [c]: 'evil@example.test' } },
  });
  // The single-field path (batch update) refuses the outside field too.
  const batch = await expectRequest(200, w.base + '/records/batch', {
    method: 'PATCH', token: w.tokenA,
    body: { fieldId: c, value: 'evil@example.test', items: [{ id: record.id, revision: byA.revision }] },
  });
  assert.equal(batch.results[0].status, 403);
  // The edit form payload for A carries the variant; the detail fields
  // stay the standard set.
  const form = await expectRequest(200, `${w.base}/records/${record.id}/form`, { token: w.tokenA });
  assert.equal(form.editForm.name, 'Field work');
  assert.deepEqual(form.editForm.fields.map((f) => f.fieldId).sort(), [t, a, ch].sort());
  assert.deepEqual(form.fields.map((f) => f.fieldId).sort(),
    [t, c, a, ch, w.fields.docs.fieldId].sort());
  const formB = await expectRequest(200, `${w.base}/records/${record.id}/form`, { token: w.tokenB });
  assert.equal('editForm' in formB, false);
});

test('J1 gate round-trip: deferred hides variants without deleting them (C7)', async () => {
  const w = await buildWorld('j1round');
  await setGate(w.adminToken, 'available');
  const created = await expectRequest(201, w.base + '/draft/form-variants', {
    method: 'POST', token: w.adminToken, body: variantBody(w),
  });
  await publish(w.adminToken, w.app.id);
  let published = await expectRequest(200, w.base, { token: w.tokenA });
  assert.equal(published.formVariant.id, created.variant.id);
  await setGate(w.adminToken, null);
  published = await expectRequest(200, w.base, { token: w.tokenA });
  assert.equal('formVariant' in published, false);
  await expectRequest(404, w.base + '/draft/form-variants', { token: w.adminToken });
  await setGate(w.adminToken, 'available');
  published = await expectRequest(200, w.base, { token: w.tokenA });
  assert.equal(published.formVariant.id, created.variant.id);
});

test('J1 regression: an app without variants keeps the exact standard payload (C8)', async () => {
  const w = await buildWorld('j1plain');
  await setGate(w.adminToken, 'available');
  const published = await expectRequest(200, w.base, { token: w.tokenA });
  assert.equal('formVariant' in published, false);
  const record = await expectRequest(201, w.base + '/records', {
    method: 'POST', token: w.tokenA,
    body: {
      data: {
        [w.fields.title.fieldId]: 'Plain', [w.fields.contact.fieldId]: 'p@example.test',
        [w.fields.amount.fieldId]: '1', [w.fields.choice.fieldId]: 'a',
      },
    },
  });
  const form = await expectRequest(200, `${w.base}/records/${record.id}/form`, { token: w.tokenA });
  assert.equal('editForm' in form, false);
  assert.equal(form.fields.length, 5);
});
