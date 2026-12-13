const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { test, before, after } = require('node:test');
const { Client } = require('pg');
const { addField, configureRuntime, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

const apiUrl = process.env.TEST_API_URL ?? 'http://api:3000';
const GOOD = 'good-token';
let stub;

before(async () => {
  stub = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const token = new URLSearchParams(body).get('response');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: token === GOOD }));
    });
  });
  await new Promise((resolve) => stub.listen(18777, '127.0.0.1', resolve));
});
after(async () => { await new Promise((resolve) => stub.close(resolve)); });

async function db(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}
const countRows = (tenantId, sql, params = []) => db(async (client) => {
  const result = await client.query(sql, [tenantId, ...params]);
  return result.rows;
});

/** Raw public-surface call (no session). `ip` isolates limiter budgets. */
async function pub(path, { method = 'GET', ip = ipFor(1), turnstile, body, headers = {} } = {}) {
  const response = await fetch(new URL(path, apiUrl), {
    method,
    headers: {
      'x-forwarded-for': ip,
      ...(turnstile !== undefined && { 'x-turnstile-token': turnstile }),
      ...(body !== undefined && typeof body === 'object' && !Buffer.isBuffer(body)
        ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined
      : Buffer.isBuffer(body) ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed };
}

async function pubUpload(token, fieldId, name, type, bytes, { ip = ipFor(1), turnstile = GOOD } = {}) {
  const query = new URLSearchParams({ name, type, fieldId });
  return pub(`/public/forms/${token}/files?${query}`, {
    method: 'POST', ip, turnstile, body: bytes,
    headers: { 'Content-Type': 'application/octet-stream' },
  });
}

const pdf = (label) => Buffer.from(`%PDF-1.4\n% ${label}\n%%EOF\n`, 'utf8');
const runOctet = Math.floor(Math.random() * 200) + 10;
const ipFor = (n) => `198.51.${runOctet}.${n}`;

function layoutOf(...fieldIds) {
  return fieldIds.map((fieldId) => ({ id: randomUUID(), cells: [{ fieldId, width: 12 }] }));
}

/** World: tenant admin + plain member + create-grant member; one app. */
async function buildWorld(code) {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const plain = await provision({ tenantId: admin.tenantId });
  const plainToken = await login(plain);
  const reviewer = await provision({ tenantId: admin.tenantId });
  const reviewerToken = await login(reviewer);
  const app = await createApp(adminToken, code);
  const base = '/apps/' + app.id;
  const title = await expectRequest(201, base + '/fields', {
    method: 'POST', token: adminToken,
    body: { code: 'title', name: 'title', type: 'text', required: true },
  });
  const contact = await addField(adminToken, app.id, 'contact', 'email');
  const amount = await addField(adminToken, app.id, 'amount', 'number');
  const docs = await addField(adminToken, app.id, 'docs', 'attachment');
  const member = await addField(adminToken, app.id, 'member', 'user');
  const childSku = randomUUID(); const childProof = randomUUID();
  const lines = await expectRequest(201, base + '/fields', {
    method: 'POST', token: adminToken,
    body: {
      code: 'lines', name: 'Lines', type: 'table',
      table: {
        fields: [
          { fieldId: childSku, code: 'sku', name: 'SKU', type: 'text', required: true, uniqueValue: false, options: [] },
          { fieldId: childProof, code: 'proof', name: 'Proof', type: 'attachment', required: false, uniqueValue: false, options: [] },
        ],
        minRows: 0, maxRows: 25, addRows: true, deleteRows: true, reorderRows: true,
      },
    },
  });
  const allFieldIds = [title, contact, amount, docs, member, lines].map((field) => field.fieldId);
  const subject = { kind: 'user', id: reviewer.userId };
  await expectRequest(200, base + '/draft/acl', {
    method: 'PUT', token: adminToken,
    body: {
      app: ['view', 'create'].map((action) => ({ action, subject })),
      record: ['view'].map((action) => ({ action, subject, conditions: [] })),
      field: allFieldIds.flatMap((fieldId) => ['view', 'edit'].map((action) => ({ fieldId, action, subject }))),
    },
  });
  await publish(adminToken, app.id);
  return {
    admin, adminToken, plain, plainToken, reviewer, reviewerToken, app, base,
    fields: { title, contact, amount, docs, member, lines, childSku, childProof },
  };
}

async function openGate(adminToken) {
  await expectRequest(200, '/tenant/feature-gates/j2-public-forms', {
    method: 'PUT', token: adminToken, body: { state: 'available' },
  });
}

async function enableTenant(adminToken, appId) {
  await expectRequest(200, '/tenant/public-forms/settings', {
    method: 'PUT', token: adminToken, body: { enabled: true, allowedAppIds: [appId] },
  });
}

async function makeForm(adminToken, appId, layout, extra = {}) {
  return expectRequest(201, `/apps/${appId}/public-forms`, {
    method: 'POST', token: adminToken,
    body: {
      name: extra.name ?? 'Contact form', title: 'Contact us', description: 'Write to us',
      completionMessage: 'Thanks!', layout, enabled: extra.enabled ?? true,
      startsAt: extra.startsAt ?? null, endsAt: extra.endsAt ?? null,
      maxSubmissions: extra.maxSubmissions ?? null,
    },
  });
}

test('J2 layers: gate, tenant switch, allowed apps, definition refusals', async () => {
  const w = await buildWorld('j2layers');
  // Layer 0: factory deferred -> every J2 surface answers 404.
  await expectRequest(404, '/tenant/public-forms/settings', { token: w.adminToken });
  await expectRequest(404, `/apps/${w.app.id}/public-forms`, { token: w.adminToken });
  await openGate(w.adminToken);
  const settings = await expectRequest(200, '/tenant/public-forms/settings', { token: w.adminToken });
  assert.equal(settings.enabled, false);
  assert.ok(settings.apps.some((app) => app.id === w.app.id));
  // Settings writes are tenant-admin only.
  await expectRequest(403, '/tenant/public-forms/settings', {
    method: 'PUT', token: w.plainToken, body: { enabled: true, allowedAppIds: [] },
  });
  // Layer 1 closed: creating a form is refused 403.
  const layout = layoutOf(w.fields.title.fieldId);
  await expectRequest(403, `/apps/${w.app.id}/public-forms`, {
    method: 'POST', token: w.adminToken,
    body: { name: 'F', title: '', description: '', completionMessage: '', layout, enabled: true, startsAt: null, endsAt: null, maxSubmissions: null },
  });
  // Layer 1 open but layer 2 (allowed list) empty: still 403.
  await expectRequest(200, '/tenant/public-forms/settings', {
    method: 'PUT', token: w.adminToken, body: { enabled: true, allowedAppIds: [] },
  });
  await expectRequest(403, `/apps/${w.app.id}/public-forms`, {
    method: 'POST', token: w.adminToken,
    body: { name: 'F', title: '', description: '', completionMessage: '', layout, enabled: true, startsAt: null, endsAt: null, maxSubmissions: null },
  });
  await enableTenant(w.adminToken, w.app.id);
  // Excluded field types cannot enter a definition (user selector).
  await expectRequest(400, `/apps/${w.app.id}/public-forms`, {
    method: 'POST', token: w.adminToken,
    body: { name: 'F', title: '', description: '', completionMessage: '', layout: layoutOf(w.fields.member.fieldId), enabled: true, startsAt: null, endsAt: null, maxSubmissions: null },
  });
  // Unknown field ids are refused too.
  await expectRequest(400, `/apps/${w.app.id}/public-forms`, {
    method: 'POST', token: w.adminToken,
    body: { name: 'F', title: '', description: '', completionMessage: '', layout: layoutOf(randomUUID()), enabled: true, startsAt: null, endsAt: null, maxSubmissions: null },
  });
  const form = await makeForm(w.adminToken, w.app.id, layout);
  assert.equal(form.publicToken.length >= 40, true);
  // Audit: settings + created actions landed.
  const actions = await countRows(w.admin.tenantId,
    'SELECT action FROM tenant_audit_events WHERE tenant_id = $1');
  const seen = new Set(actions.map((row) => row.action));
  assert.ok(seen.has('public_form.settings.updated'));
  assert.ok(seen.has('public_form.created'));
});

test('J2 public surface: definition minimal set, token regeneration, not-accepting', async () => {
  const w = await buildWorld('j2public');
  await openGate(w.adminToken);
  await enableTenant(w.adminToken, w.app.id);
  const layout = layoutOf(w.fields.title.fieldId, w.fields.contact.fieldId, w.fields.docs.fieldId);
  const form = await makeForm(w.adminToken, w.app.id, layout, { enabled: false });
  // Form disabled -> generalized not-accepting on GET and POST.
  const closed = await pub(`/public/forms/${form.publicToken}`);
  assert.equal(closed.status, 403);
  assert.equal(closed.body.code, 'not_accepting');
  const closedPost = await pub(`/public/forms/${form.publicToken}/submissions`, {
    method: 'POST', turnstile: GOOD, body: { data: { [w.fields.title.fieldId]: 'Hi' } },
  });
  assert.equal(closedPost.status, 403);
  // Unknown token -> 404.
  assert.equal((await pub('/public/forms/nope-not-a-token')).status, 404);
  // Enable the form.
  await expectRequest(200, `/apps/${w.app.id}/public-forms/${form.id}`, {
    method: 'PUT', token: w.adminToken,
    body: {
      name: form.name, title: form.title, description: form.description,
      completionMessage: form.completionMessage, layout, enabled: true,
      startsAt: null, endsAt: null, maxSubmissions: null,
    },
  });
  const definition = await pub(`/public/forms/${form.publicToken}`);
  assert.equal(definition.status, 200);
  assert.deepEqual(definition.body.fields.map((field) => field.fieldId),
    [w.fields.title.fieldId, w.fields.contact.fieldId, w.fields.docs.fieldId]);
  assert.equal(definition.body.turnstileSiteKey, 'test-site-key');
  assert.equal('appId' in definition.body, false);
  // Regeneration: old token dies at once, new token serves.
  const regenerated = await expectRequest(201,
    `/apps/${w.app.id}/public-forms/${form.id}/regenerate-token`, { method: 'POST', token: w.adminToken });
  assert.notEqual(regenerated.publicToken, form.publicToken);
  assert.equal((await pub(`/public/forms/${form.publicToken}`)).status, 404);
  assert.equal((await pub(`/public/forms/${regenerated.publicToken}`)).status, 200);
  // Soft delete: the public path answers 404.
  await expectRequest(200, `/apps/${w.app.id}/public-forms/${form.id}`, {
    method: 'DELETE', token: w.adminToken,
  });
  assert.equal((await pub(`/public/forms/${regenerated.publicToken}`)).status, 404);
  // Audit completeness for the definition lifecycle actions.
  const actions = await countRows(w.admin.tenantId,
    'SELECT action FROM tenant_audit_events WHERE tenant_id = $1');
  const seen = new Set(actions.map((row) => row.action));
  for (const action of ['public_form.updated', 'public_form.token_regenerated', 'public_form.deleted']) {
    assert.ok(seen.has(action), `missing audit action ${action}`);
  }
});

test('J2 submissions: turnstile fail-closed, strict subset, verbatim pending row', async () => {
  const w = await buildWorld('j2submit');
  await openGate(w.adminToken);
  await enableTenant(w.adminToken, w.app.id);
  const layout = layoutOf(w.fields.title.fieldId, w.fields.contact.fieldId, w.fields.amount.fieldId);
  const form = await makeForm(w.adminToken, w.app.id, layout);
  const ip = ipFor(11);
  const data = {
    [w.fields.title.fieldId]: 'ZXQW-SECRET-VALUE',
    [w.fields.contact.fieldId]: 'guest@example.jp',
    [w.fields.amount.fieldId]: '42',
  };
  // No turnstile header -> 403, and a forged token -> 403; no rows land.
  assert.equal((await pub(`/public/forms/${form.publicToken}/submissions`, {
    method: 'POST', ip, body: { data },
  })).status, 403);
  assert.equal((await pub(`/public/forms/${form.publicToken}/submissions`, {
    method: 'POST', ip, turnstile: 'bad-token', body: { data },
  })).status, 403);
  let rows = await countRows(w.admin.tenantId,
    'SELECT id FROM public_form_submissions WHERE tenant_id = $1');
  assert.equal(rows.length, 0);
  // A field outside the published subset -> 400, still no row.
  assert.equal((await pub(`/public/forms/${form.publicToken}/submissions`, {
    method: 'POST', ip, turnstile: GOOD,
    body: { data: { ...data, [w.fields.docs.fieldId]: '[]' } },
  })).status, 400);
  // Missing required field -> 400.
  assert.equal((await pub(`/public/forms/${form.publicToken}/submissions`, {
    method: 'POST', ip, turnstile: GOOD,
    body: { data: { [w.fields.contact.fieldId]: 'guest@example.jp' } },
  })).status, 400);
  rows = await countRows(w.admin.tenantId,
    'SELECT id FROM public_form_submissions WHERE tenant_id = $1');
  assert.equal(rows.length, 0);
  // The real submission lands pending, data verbatim.
  const accepted = await pub(`/public/forms/${form.publicToken}/submissions`, {
    method: 'POST', ip, turnstile: GOOD, body: { data },
  });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  rows = await countRows(w.admin.tenantId,
    'SELECT status, data, submitter_ip FROM public_form_submissions WHERE tenant_id = $1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'pending');
  assert.deepEqual(rows[0].data, data);
  assert.equal(rows[0].submitter_ip, ip);
  // No record was created: quarantine only.
  const records = await countRows(w.admin.tenantId,
    'SELECT id FROM records WHERE tenant_id = $1');
  assert.equal(records.length, 0);
  // Notification: a manager sees a center entry naming the form,
  // carrying no field values.
  const center = await expectRequest(200, '/notifications', { token: w.adminToken });
  const notice = center.items.find((item) => item.ruleKey === 'public_form:submission');
  assert.ok(notice, 'expected a public_form:submission notification');
  assert.ok(notice.title.includes('Contact form'));
  assert.equal(JSON.stringify(notice).includes('ZXQW-SECRET-VALUE'), false);
  // Audit received entry carries the IP and never the field values.
  const audits = await countRows(w.admin.tenantId,
    "SELECT detail::text AS detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'public_form.submission.received'");
  assert.equal(audits.length, 1);
  assert.ok(audits[0].detail.includes(ip));
  assert.equal(audits[0].detail.includes('ZXQW-SECRET-VALUE'), false);
});

test('J2 limits: submission cap, acceptance window, per-form rate limit', async () => {
  const w = await buildWorld('j2limits');
  await openGate(w.adminToken);
  await enableTenant(w.adminToken, w.app.id);
  const layout = layoutOf(w.fields.title.fieldId);
  const data = { [w.fields.title.fieldId]: 'One' };
  const capped = await makeForm(w.adminToken, w.app.id, layout, { name: 'Capped', maxSubmissions: 1 });
  const ip = ipFor(12);
  assert.equal((await pub(`/public/forms/${capped.publicToken}/submissions`, {
    method: 'POST', ip, turnstile: GOOD, body: { data },
  })).status, 201);
  const overCap = await pub(`/public/forms/${capped.publicToken}/submissions`, {
    method: 'POST', ip, turnstile: GOOD, body: { data },
  });
  assert.equal(overCap.status, 403);
  assert.equal(overCap.body.code, 'not_accepting');
  // Window: starts in the future -> generalized stop on GET and POST.
  const future = await makeForm(w.adminToken, w.app.id, layout, {
    name: 'Future', startsAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  assert.equal((await pub(`/public/forms/${future.publicToken}`, { ip })).status, 403);
  assert.equal((await pub(`/public/forms/${future.publicToken}/submissions`, {
    method: 'POST', ip, turnstile: GOOD, body: { data },
  })).status, 403);
  // Rate limit: 10 writes per form x IP per 10 minutes; the 11th is 429.
  const open = await makeForm(w.adminToken, w.app.id, layout, { name: 'Open' });
  const rlIp = ipFor(13);
  for (let i = 0; i < 10; i++) {
    const result = await pub(`/public/forms/${open.publicToken}/submissions`, {
      method: 'POST', ip: rlIp, turnstile: GOOD, body: { data },
    });
    assert.equal(result.status, 201, `submission ${i + 1}`);
  }
  assert.equal((await pub(`/public/forms/${open.publicToken}/submissions`, {
    method: 'POST', ip: rlIp, turnstile: GOOD, body: { data },
  })).status, 429);
});

test('J2 attachments: staged upload, provenance, approve attaches to the record', async () => {
  const w = await buildWorld('j2files');
  await openGate(w.adminToken);
  await enableTenant(w.adminToken, w.app.id);
  const layout = layoutOf(w.fields.title.fieldId, w.fields.docs.fieldId, w.fields.lines.fieldId);
  const form = await makeForm(w.adminToken, w.app.id, layout);
  const other = await makeForm(w.adminToken, w.app.id, layout, { name: 'Other form' });
  const ip = ipFor(14);
  // Type outside the app allowlist -> 400.
  assert.equal((await pubUpload(form.publicToken, w.fields.docs.fieldId, 'note.txt', 'text/plain',
    Buffer.from('hello'), { ip })).status, 400);
  // Oversize (app default cap is 1 MiB) -> 400.
  const big = Buffer.concat([pdf('big'), Buffer.alloc(1024 * 1024, 0x41)]);
  assert.equal((await pubUpload(form.publicToken, w.fields.docs.fieldId, 'big.pdf', 'application/pdf',
    big, { ip })).status, 400);
  // A field that is not an attachment field of the form -> 400.
  assert.equal((await pubUpload(form.publicToken, w.fields.title.fieldId, 'x.pdf', 'application/pdf',
    pdf('x'), { ip })).status, 400);
  // Happy path upload.
  const uploaded = await pubUpload(form.publicToken, w.fields.docs.fieldId, 'proof.pdf',
    'application/pdf', pdf('proof'), { ip });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  const fileId = uploaded.body.id;
  // Referencing an unknown file id -> 400.
  assert.equal((await pub(`/public/forms/${form.publicToken}/submissions`, {
    method: 'POST', ip, turnstile: GOOD,
    body: { data: { [w.fields.title.fieldId]: 'Case', [w.fields.docs.fieldId]: JSON.stringify([randomUUID()]) } },
  })).status, 400);
  // Referencing the file through ANOTHER form -> 400 (provenance).
  assert.equal((await pub(`/public/forms/${other.publicToken}/submissions`, {
    method: 'POST', ip, turnstile: GOOD,
    body: { data: { [w.fields.title.fieldId]: 'Case', [w.fields.docs.fieldId]: JSON.stringify([fileId]) } },
  })).status, 400);
  // Subtable attachments stage through the SUBFIELD id; the table
  // field id itself is not an attachment field.
  assert.equal((await pubUpload(form.publicToken, w.fields.lines.fieldId, 'row.pdf',
    'application/pdf', pdf('rowproof'), { ip })).status, 400);
  const rowProof = await pubUpload(form.publicToken, w.fields.childProof, 'row.pdf',
    'application/pdf', pdf('rowproof'), { ip });
  assert.equal(rowProof.status, 201, JSON.stringify(rowProof.body));
  // Proper submission with both staged files (top-level + subtable).
  const rowId = randomUUID();
  const submitted = await pub(`/public/forms/${form.publicToken}/submissions`, {
    method: 'POST', ip, turnstile: GOOD,
    body: { data: {
      [w.fields.title.fieldId]: 'Case',
      [w.fields.docs.fieldId]: JSON.stringify([fileId]),
      [w.fields.lines.fieldId]: JSON.stringify([
        { rowId, data: { [w.fields.childSku]: 'A-1', [w.fields.childProof]: JSON.stringify([rowProof.body.id]) } },
      ]),
    } },
  });
  assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
  const submissionId = submitted.body.id;
  // The reviewer downloads the staged file from the inbox.
  const stagedDownload = await fetch(new URL(
    `/apps/${w.app.id}/public-form-submissions/${submissionId}/files/${fileId}`, apiUrl), {
    headers: { Authorization: 'Bearer ' + w.reviewerToken },
  });
  assert.equal(stagedDownload.status, 200);
  assert.ok(Buffer.from(await stagedDownload.arrayBuffer()).equals(pdf('proof')));
  // A member without the create grant cannot see the inbox at all.
  await expectRequest(403, `/apps/${w.app.id}/public-form-submissions`, { token: w.plainToken });
  await expectRequest(403, `/apps/${w.app.id}/public-form-submissions/${submissionId}`, { token: w.plainToken });
  await expectRequest(403, `/apps/${w.app.id}/public-form-submissions/${submissionId}/approve`, {
    method: 'POST', token: w.plainToken,
  });
  await expectRequest(403, `/apps/${w.app.id}/public-form-submissions/${submissionId}/discard`, {
    method: 'POST', token: w.plainToken, body: {},
  });
  // The create-grant reviewer lists and approves.
  const inbox = await expectRequest(200, `/apps/${w.app.id}/public-form-submissions?status=pending`,
    { token: w.reviewerToken });
  assert.equal(inbox.submissions.length, 1);
  const approved = await expectRequest(201,
    `/apps/${w.app.id}/public-form-submissions/${submissionId}/approve`,
    { method: 'POST', token: w.reviewerToken });
  assert.ok(approved.recordId);
  // Exactly one record, source 'import', created by the reviewer.
  const events = await countRows(w.admin.tenantId,
    'SELECT source, actor_id FROM record_events WHERE tenant_id = $1');
  assert.equal(events.length, 1);
  assert.equal(events[0].source, 'import');
  assert.equal(events[0].actor_id, w.reviewer.userId);
  const submissionRows = await countRows(w.admin.tenantId,
    'SELECT status, imported_record_id FROM public_form_submissions WHERE tenant_id = $1');
  assert.equal(submissionRows[0].status, 'imported');
  assert.equal(submissionRows[0].imported_record_id, approved.recordId);
  // The file is attached to the record and downloadable through the
  // normal authorized path (the reviewer holds the field grants; the
  // explicit field ACL is what authorizes the read).
  const attached = await fetch(new URL(`/apps/${w.app.id}/files/${fileId}`, apiUrl), {
    headers: { Authorization: 'Bearer ' + w.reviewerToken },
  });
  assert.equal(attached.status, 200);
  assert.ok(Buffer.from(await attached.arrayBuffer()).equals(pdf('proof')));
  // The subtable file landed on the record's table row.
  const tableRows = await countRows(w.admin.tenantId,
    'SELECT data FROM record_table_rows WHERE tenant_id = $1 AND record_id = $2', [approved.recordId]);
  assert.equal(tableRows.length, 1);
  assert.ok(JSON.stringify(tableRows[0].data).includes(rowProof.body.id));
  const importAudits = await countRows(w.admin.tenantId,
    "SELECT id FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'public_form.submission.imported'");
  assert.equal(importAudits.length, 1);
  // Double approve -> 409, and still exactly one record.
  await expectRequest(409, `/apps/${w.app.id}/public-form-submissions/${submissionId}/approve`,
    { method: 'POST', token: w.reviewerToken });
  const recordRows = await countRows(w.admin.tenantId,
    'SELECT id FROM records WHERE tenant_id = $1');
  assert.equal(recordRows.length, 1);
});

test('J2 drift + discard: approve 422 keeps pending; discard purges payload', async () => {
  const w = await buildWorld('j2drift');
  await openGate(w.adminToken);
  await enableTenant(w.adminToken, w.app.id);
  const layout = layoutOf(w.fields.title.fieldId, w.fields.docs.fieldId);
  const form = await makeForm(w.adminToken, w.app.id, layout);
  const ip = ipFor(15);
  const uploaded = await pubUpload(form.publicToken, w.fields.docs.fieldId, 'proof.pdf',
    'application/pdf', pdf('drift'), { ip });
  const fileId = uploaded.body.id;
  const submitted = await pub(`/public/forms/${form.publicToken}/submissions`, {
    method: 'POST', ip, turnstile: GOOD,
    body: { data: { [w.fields.title.fieldId]: 'Drift case', [w.fields.docs.fieldId]: JSON.stringify([fileId]) } },
  });
  assert.equal(submitted.status, 201);
  const submissionId = submitted.body.id;
  // Schema drift: a NEW required field appears after submission, so
  // the stored data no longer satisfies the published schema.
  await expectRequest(201, w.base + '/fields', {
    method: 'POST', token: w.adminToken,
    body: { code: 'extra', name: 'extra', type: 'text', required: true },
  });
  await publish(w.adminToken, w.app.id);
  const drifted = await request(`/apps/${w.app.id}/public-form-submissions/${submissionId}/approve`, {
    method: 'POST', token: w.reviewerToken,
  });
  assert.equal(drifted.status, 422, JSON.stringify(drifted.body));
  let rows = await countRows(w.admin.tenantId,
    'SELECT status FROM public_form_submissions WHERE tenant_id = $1');
  assert.equal(rows[0].status, 'pending');
  // Discard: payload purged, file entity gone, metadata + audit remain.
  const discarded = await expectRequest(201,
    `/apps/${w.app.id}/public-form-submissions/${submissionId}/discard`,
    { method: 'POST', token: w.reviewerToken, body: { reason: 'not applicable' } });
  assert.equal(discarded.status, 'discarded');
  rows = await countRows(w.admin.tenantId,
    'SELECT status, data, discard_reason FROM public_form_submissions WHERE tenant_id = $1');
  assert.deepEqual(rows[0].data, {});
  assert.equal(rows[0].discard_reason, 'not applicable');
  const fileRows = await countRows(w.admin.tenantId,
    'SELECT state, purged_at FROM files WHERE tenant_id = $1 AND id = $2', [fileId]);
  assert.equal(fileRows[0].state, 'DELETED');
  assert.ok(fileRows[0].purged_at);
  if (process.env.ATTACHMENT_DIRECTORY) {
    const key = join(process.env.ATTACHMENT_DIRECTORY,
      w.admin.tenantId.toLowerCase(), w.app.id.toLowerCase(), fileId.toLowerCase(), '1');
    assert.equal(existsSync(key), false);
  }
  // Discarded submissions refuse approve with 409.
  await expectRequest(409, `/apps/${w.app.id}/public-form-submissions/${submissionId}/approve`,
    { method: 'POST', token: w.reviewerToken });
  const audits = await countRows(w.admin.tenantId,
    "SELECT action FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'public_form.submission.discarded'");
  assert.equal(audits.length, 1);
});

test('J2 retention: pending expires at 180d, metadata deleted at 90d, staged files purged', async () => {
  configureRuntime();
  const { processPublicFormRetention } = require('../../../apps/api/dist/public-forms.js');
  const w = await buildWorld('j2retain');
  await openGate(w.adminToken);
  await enableTenant(w.adminToken, w.app.id);
  const layout = layoutOf(w.fields.title.fieldId, w.fields.docs.fieldId);
  const form = await makeForm(w.adminToken, w.app.id, layout);
  const ip = ipFor(16);
  const uploaded = await pubUpload(form.publicToken, w.fields.docs.fieldId, 'old.pdf',
    'application/pdf', pdf('old'), { ip });
  const submitted = await pub(`/public/forms/${form.publicToken}/submissions`, {
    method: 'POST', ip, turnstile: GOOD,
    body: { data: { [w.fields.title.fieldId]: 'Old case', [w.fields.docs.fieldId]: JSON.stringify([uploaded.body.id]) } },
  });
  assert.equal(submitted.status, 201);
  // An unconsumed staged file (uploaded, never submitted).
  const orphan = await pubUpload(form.publicToken, w.fields.docs.fieldId, 'orphan.pdf',
    'application/pdf', pdf('orphan'), { ip });
  assert.equal(orphan.status, 201);
  await db(async (client) => {
    await client.query(
      "UPDATE public_form_submissions SET submitted_at = now() - interval '181 days' WHERE tenant_id = $1",
      [w.admin.tenantId]);
    await client.query(
      "UPDATE public_form_file_bindings SET expires_at = now() - interval '1 hour' WHERE tenant_id = $1 AND submission_id IS NULL",
      [w.admin.tenantId]);
  });
  const result = await processPublicFormRetention(w.admin.tenantId);
  assert.equal(result.expired, 1);
  assert.ok(result.purgedFiles >= 2);
  let rows = await countRows(w.admin.tenantId,
    'SELECT status, data FROM public_form_submissions WHERE tenant_id = $1');
  assert.equal(rows[0].status, 'expired');
  assert.deepEqual(rows[0].data, {});
  const fileStates = await countRows(w.admin.tenantId,
    "SELECT state FROM files WHERE tenant_id = $1 AND state <> 'DELETED'");
  assert.equal(fileStates.length, 0);
  // Backdate the review timestamp: the metadata row is deleted.
  await db(async (client) => {
    await client.query(
      "UPDATE public_form_submissions SET reviewed_at = now() - interval '91 days' WHERE tenant_id = $1",
      [w.admin.tenantId]);
  });
  const second = await processPublicFormRetention(w.admin.tenantId);
  assert.equal(second.deletedRows, 1);
  rows = await countRows(w.admin.tenantId,
    'SELECT id FROM public_form_submissions WHERE tenant_id = $1');
  assert.equal(rows.length, 0);
  const audits = await countRows(w.admin.tenantId,
    "SELECT action FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'public_form.submission.expired'");
  assert.equal(audits.length, 1);
});

test('J2 inbox pagination: after cursor walks older pages, unknown cursor 404', async () => {
  const w = await buildWorld('j2paging');
  await openGate(w.adminToken);
  await enableTenant(w.adminToken, w.app.id);
  const layout = layoutOf(w.fields.title.fieldId, w.fields.contact.fieldId);
  const form = await makeForm(w.adminToken, w.app.id, layout);
  const ids = [];
  for (let n = 0; n < 3; n += 1) {
    const accepted = await pub(`/public/forms/${form.publicToken}/submissions`, {
      method: 'POST', ip: ipFor(60 + n), turnstile: GOOD,
      body: { data: {
        [w.fields.title.fieldId]: `page-item-${n}`,
        [w.fields.contact.fieldId]: 'guest@example.jp',
      } },
    });
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    ids.push(accepted.body.id);
  }
  const listPath = `/apps/${w.app.id}/public-form-submissions?status=pending`;
  const first = await expectRequest(200, listPath, { token: w.reviewerToken });
  assert.equal(first.submissions.length, 3);
  assert.equal(first.next, null);
  const newestFirst = first.submissions.map((row) => row.id);
  assert.deepEqual([...newestFirst].sort(), [...ids].sort());
  const rest = await expectRequest(200, `${listPath}&after=${newestFirst[0]}`,
    { token: w.reviewerToken });
  assert.deepEqual(rest.submissions.map((row) => row.id), newestFirst.slice(1));
  const tail = await expectRequest(200, `${listPath}&after=${newestFirst[2]}`,
    { token: w.reviewerToken });
  assert.equal(tail.submissions.length, 0);
  await expectRequest(404, `${listPath}&after=${randomUUID()}`, { token: w.reviewerToken });
});

// J2-P3-3 (hygiene batch 2026-12-14), items 1-2: the gate's three
// states against a LIVE form. loadPublicForm serves only when the
// effective gate state is exactly 'available' (N1-17); neither the
// preview state nor a deferred retraction of a form that was already
// serving had coverage.
test('J2-P3-3 gate states: preview keeps the public surface closed, deferred retraction closes a live form', async () => {
  const w = await buildWorld('j2gate');
  await openGate(w.adminToken);
  await enableTenant(w.adminToken, w.app.id);
  const layout = layoutOf(w.fields.title.fieldId);
  const form = await makeForm(w.adminToken, w.app.id, layout);
  assert.equal((await pub(`/public/forms/${form.publicToken}`)).status, 200, 'available: the form serves');

  // Retraction: the gate drops back to deferred and a form that was
  // live a moment ago stops serving at once.
  await expectRequest(200, '/tenant/feature-gates/j2-public-forms', {
    method: 'PUT', token: w.adminToken, body: { state: 'deferred' },
  });
  assert.equal((await pub(`/public/forms/${form.publicToken}`)).status, 404, 'deferred: the public surface closes');

  // Preview: tenant administrators keep the management surface, the
  // public surface stays closed.
  await expectRequest(200, '/tenant/feature-gates/j2-public-forms', {
    method: 'PUT', token: w.adminToken, body: { state: 'preview' },
  });
  assert.equal((await pub(`/public/forms/${form.publicToken}`)).status, 404, 'preview: the public surface stays closed');
  await expectRequest(200, '/tenant/public-forms/settings', { token: w.adminToken });

  // Back to available: the same form serves again without any edit.
  await openGate(w.adminToken);
  assert.equal((await pub(`/public/forms/${form.publicToken}`)).status, 200, 'available again: the form serves');
});

// J2-P3-3, item 3 (submission notifications vs member mail
// preference) -- closed by citation, per the hygiene-batch ruling:
// a submission notification is inserted by the server as a SYSTEM
// notification whose mail copy is born 'skipped'
// (public-forms.ts notifyAppManagers); it never passes the worker's
// per-member mail-preference gate, so there is no preference
// behavior on this path to assert. The preference gate itself is
// covered where it applies: r6a-notifications.test.cjs asserts a
// member with emailEnabled=false receives no mail for app
// notifications. A preference assertion here would test a path the
// code does not have.
