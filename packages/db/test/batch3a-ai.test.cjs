// BATCH3-A: AI foundation -- X-AI6 management plane gates, BYOK key
// custody (gcm1 ciphertext, keySet-only API), gateway feature gate +
// restriction, metering/audit metadata-only assertions, and the
// U3-02 proposal framework landing drafts through the schema service.
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { Client } = require('pg');
const { test } = require('node:test');
const { createApp, expectRequest, login, provision, request } = require('./support.cjs');

async function db(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

const PROMPT_MARKER = 'PROMPT-MARKER-3A-DO-NOT-LOG';
const REPLY_MARKER = 'FAKE-REPLY-3A';

function fakeProvider() {
  const seen = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      seen.push({ url: req.url, authorization: req.headers.authorization, body: raw });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: REPLY_MARKER } }],
        usage: { prompt_tokens: 11, completion_tokens: 7 },
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port }));
  });
}

async function adminTenant() {
  const admin = await provision({ isAdmin: true });
  return { admin, adminToken: await login(admin) };
}

test('B3A-01 management plane: administrators only, defaults all off', async () => {
  const { admin, adminToken } = await adminTenant();
  const member = await provision({ tenantId: admin.tenantId });
  const memberToken = await login(member);

  await expectRequest(403, '/tenant/ai/settings', { token: memberToken });
  await expectRequest(403, '/tenant/ai/settings', { method: 'PUT', token: memberToken, body: { masterEnabled: true } });
  await expectRequest(403, '/tenant/ai/usage', { token: memberToken });

  const settings = await expectRequest(200, '/tenant/ai/settings', { token: adminToken });
  assert.equal(settings.masterEnabled, false, 'master switch defaults OFF (U3-01)');
  assert.equal(settings.channelPreference, 'byok-first');
  assert.equal(settings.byokMonthlyCap, null);
  assert.equal(settings.platform.monthlyCap, 1000, 'platform cap factory default 1000 (U3-06)');
  assert.equal(settings.platform.trial, true);
  assert.equal(settings.keys.length, 0);
  assert.equal(settings.features.length, 7);
  assert.ok(settings.features.every((feature) => feature.enabled === false), 'every feature defaults OFF');
});

test('B3A-02 BYOK keys: gcm1 ciphertext at rest, keySet-only API surface', async () => {
  const { admin, adminToken } = await adminTenant();
  const secret = 'sk-test-3a-secret-value';
  const created = await expectRequest(201, '/tenant/ai/keys', {
    method: 'POST', token: adminToken,
    body: { label: 'tenant groq', providerKind: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1', apiKey: secret },
  });
  assert.equal(created.key.keySet, true);
  assert.ok(!JSON.stringify(created).includes(secret), 'the secret never appears in the API reply');

  const rows = await db((client) => client.query(
    'SELECT secret_ciphertext FROM ai_provider_keys WHERE tenant_id = $1', [admin.tenantId]));
  assert.equal(rows.rows.length, 1);
  assert.ok(rows.rows[0].secret_ciphertext.startsWith('gcm1.'), 'stored through the gcm1 credential channel');
  assert.ok(!rows.rows[0].secret_ciphertext.includes(secret), 'no plaintext at rest');

  const settings = await expectRequest(200, '/tenant/ai/settings', { token: adminToken });
  assert.equal(settings.keys.length, 1);
  assert.ok(!JSON.stringify(settings).includes('gcm1.'), 'ciphertext never leaves the API either');
  assert.ok(!JSON.stringify(settings).includes(secret));
});

test('B3A-03 gateway gate: master off and feature off refuse before any call', async () => {
  const { admin, adminToken } = await adminTenant();
  const body = { feature: 'thread-summary', messages: [{ role: 'user', content: PROMPT_MARKER }] };
  const off = await request('/tenant/ai/invoke', { method: 'POST', token: adminToken, body });
  assert.equal(off.status, 503);
  assert.equal(off.body.category, 'disabled');

  await expectRequest(200, '/tenant/ai/settings', { method: 'PUT', token: adminToken, body: { masterEnabled: true } });
  const featureOff = await request('/tenant/ai/invoke', { method: 'POST', token: adminToken, body });
  assert.equal(featureOff.status, 503);
  assert.equal(featureOff.body.category, 'disabled', 'per-feature degradation does not fall through to another feature');

  await expectRequest(200, '/tenant/ai/features/thread-summary', {
    method: 'PUT', token: adminToken, body: { enabled: true },
  });
  const unconfigured = await request('/tenant/ai/invoke', { method: 'POST', token: adminToken, body });
  assert.equal(unconfigured.status, 503);
  assert.equal(unconfigured.body.category, 'not_configured', 'no BYOK key and no platform env in this stack');
});

test('B3A-04 BYOK full path against a local fake endpoint: call, metering, metadata-only audit', async (t) => {
  const fake = await fakeProvider();
  t.after(() => fake.server.close());
  const { admin, adminToken } = await adminTenant();
  const member = await provision({ tenantId: admin.tenantId });
  const memberToken = await login(member);

  await expectRequest(200, '/tenant/ai/settings', { method: 'PUT', token: adminToken, body: { masterEnabled: true } });
  const key = await expectRequest(201, '/tenant/ai/keys', {
    method: 'POST', token: adminToken,
    body: { label: 'fake', providerKind: 'openai-compatible', baseUrl: `http://127.0.0.1:${fake.port}/v1`, apiKey: 'sk-byok-3a' },
  });
  await expectRequest(200, '/tenant/ai/features/thread-summary', {
    method: 'PUT', token: adminToken, body: { enabled: true, keyId: key.key.id, modelOverride: 'fake-model-1' },
  });

  const reply = await expectRequest(200, '/tenant/ai/invoke', {
    method: 'POST', token: memberToken,
    body: { feature: 'thread-summary', messages: [{ role: 'user', content: PROMPT_MARKER }] },
  });
  assert.equal(reply.text, REPLY_MARKER);
  assert.equal(reply.channel, 'byok');
  assert.equal(reply.model, 'fake-model-1');
  assert.deepEqual(reply.usage, { inputTokens: 11, outputTokens: 7 });
  assert.equal(fake.seen.length, 1, 'exactly one provider call');
  assert.equal(fake.seen[0].authorization, 'Bearer sk-byok-3a', 'the decrypted BYOK key reached the endpoint');
  assert.ok(fake.seen[0].body.includes(PROMPT_MARKER), 'the prompt reached the provider (and only the provider)');

  const usage = await db((client) => client.query(
    'SELECT feature_id, channel, provider, model, input_tokens, output_tokens, status FROM ai_usage_events WHERE tenant_id = $1',
    [admin.tenantId]));
  assert.equal(usage.rows.length, 1);
  assert.deepEqual(usage.rows[0], {
    feature_id: 'thread-summary', channel: 'byok', provider: 'openai-compatible',
    model: 'fake-model-1', input_tokens: 11, output_tokens: 7, status: 'succeeded',
  });

  const audits = await db((client) => client.query(
    "SELECT detail::text AS detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'ai.call'",
    [admin.tenantId]));
  assert.equal(audits.rows.length, 1, 'one audit event per invoke');
  assert.ok(!audits.rows[0].detail.includes(PROMPT_MARKER), 'audit detail never carries the prompt (U3-01 (3))');
  assert.ok(!audits.rows[0].detail.includes(REPLY_MARKER), 'audit detail never carries the reply body');
  assert.ok(audits.rows[0].detail.includes('fake-model-1'), 'audit detail carries metadata (model)');

  const surface = await expectRequest(200, '/tenant/ai/usage', { token: adminToken });
  assert.ok(surface.totals.calls >= 1);
  const bucket = surface.byFeature.find((entry) => entry.feature === 'thread-summary');
  assert.ok(bucket && bucket.calls >= 1 && bucket.inputTokens >= 11, 'metering surface shows the call (U3-06)');
});

test('B3A-05 per-feature restriction: selected mode refuses outsiders, admits listed users', async (t) => {
  const fake = await fakeProvider();
  t.after(() => fake.server.close());
  const { admin, adminToken } = await adminTenant();
  const member = await provision({ tenantId: admin.tenantId });
  const memberToken = await login(member);

  await expectRequest(200, '/tenant/ai/settings', { method: 'PUT', token: adminToken, body: { masterEnabled: true } });
  const key = await expectRequest(201, '/tenant/ai/keys', {
    method: 'POST', token: adminToken,
    body: { label: 'fake', providerKind: 'openai-compatible', baseUrl: `http://127.0.0.1:${fake.port}/v1`, apiKey: 'sk-byok-3a' },
  });
  await expectRequest(200, '/tenant/ai/features/record-search', {
    method: 'PUT', token: adminToken,
    body: { enabled: true, keyId: key.key.id, modelOverride: 'fake-model-1', restrictionMode: 'selected', allowedUserIds: [] },
  });
  const body = { feature: 'record-search', messages: [{ role: 'user', content: 'hello' }] };
  const refused = await request('/tenant/ai/invoke', { method: 'POST', token: memberToken, body });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.category, 'restricted');
  assert.equal(fake.seen.length, 0, 'a restricted call never reaches the provider');

  await expectRequest(200, '/tenant/ai/features/record-search', {
    method: 'PUT', token: adminToken, body: { allowedUserIds: [member.userId] },
  });
  const allowed = await expectRequest(200, '/tenant/ai/invoke', { method: 'POST', token: memberToken, body });
  assert.equal(allowed.channel, 'byok');

  // App scope: a declared target outside the selected scope is
  // refused before any provider call; inside the scope it passes.
  const targetApp = '11111111-1111-4111-8111-111111111111';
  await expectRequest(200, '/tenant/ai/features/record-search', {
    method: 'PUT', token: adminToken, body: { appScopeMode: 'selected', appScopeIds: [] },
  });
  const scopedBody = { ...body, targetAppIds: [targetApp], targetRecordCount: 3 };
  const outOfScope = await request('/tenant/ai/invoke', { method: 'POST', token: memberToken, body: scopedBody });
  assert.equal(outOfScope.status, 403);
  assert.equal(outOfScope.body.category, 'restricted');
  await expectRequest(200, '/tenant/ai/features/record-search', {
    method: 'PUT', token: adminToken, body: { appScopeIds: [targetApp] },
  });
  const inScope = await expectRequest(200, '/tenant/ai/invoke', { method: 'POST', token: memberToken, body: scopedBody });
  assert.equal(inScope.channel, 'byok');
});

test('B3A-06 proposal framework: adopt lands drafts only, unchanged never adoptable, discard works', async () => {
  const { admin, adminToken } = await adminTenant();
  await expectRequest(200, '/tenant/ai/settings', { method: 'PUT', token: adminToken, body: { masterEnabled: true } });
  await expectRequest(200, '/tenant/ai/features/app-creation', {
    method: 'PUT', token: adminToken, body: { enabled: true },
  });
  const app = await createApp(adminToken, 'b3aapp');

  const created = await expectRequest(201, '/tenant/ai/proposals', {
    method: 'POST', token: adminToken,
    body: {
      kind: 'app-structure', feature: 'app-creation', targetAppId: app.id, title: 'Add a note field',
      items: [
        {
          id: 'f1', change: 'add', title: 'ai_note text field',
          rationale: { text: 'Needed for AI summaries', refs: [{ label: 'thread', fieldCode: 'title' }] },
          payload: { field: { code: 'ai_note', name: 'AI note', type: 'text' } },
        },
        { id: 'keep', change: 'unchanged', title: 'title stays', rationale: { text: 'No change', refs: [] } },
      ],
    },
  });
  const proposalId = created.proposal.id;
  assert.equal(created.proposal.status, 'draft');

  const badAdopt = await request(`/tenant/ai/proposals/${proposalId}/decide`, {
    method: 'POST', token: adminToken, body: { adoptItemIds: ['keep'] },
  });
  assert.equal(badAdopt.status, 400, 'unchanged items are shown only and can never be adopted');

  const decided = await expectRequest(200, `/tenant/ai/proposals/${proposalId}/decide`, {
    method: 'POST', token: adminToken, body: { adoptItemIds: ['f1'] },
  });
  assert.equal(decided.proposal.status, 'landed');
  const item = decided.proposal.items.find((entry) => entry.id === 'f1');
  assert.equal(item.landed, true);
  assert.ok(item.landedRef, 'the landed draft field reference is recorded');

  const draft = await expectRequest(200, `/apps/${app.id}/draft`, { token: adminToken });
  const codes = (draft.fields ?? []).map((field) => field.code);
  assert.ok(codes.includes('ai_note'), 'the field landed in the app DRAFT through the schema lifecycle');
  const published = await expectRequest(200, `/apps/${app.id}`, { token: adminToken });
  const publishedCodes = (published.fields ?? []).map((field) => field.code);
  assert.ok(!publishedCodes.includes('ai_note'), 'landing a proposal never publishes');

  const second = await expectRequest(201, '/tenant/ai/proposals', {
    method: 'POST', token: adminToken,
    body: {
      kind: 'app-structure', feature: 'app-creation', targetAppId: app.id, title: 'Drop me',
      items: [{ id: 'x', change: 'add', title: 'x', rationale: { text: 'r', refs: [] }, payload: { field: { code: 'zz', name: 'zz', type: 'text' } } }],
    },
  });
  const discarded = await expectRequest(200, `/tenant/ai/proposals/${second.proposal.id}/discard`, {
    method: 'POST', token: adminToken,
  });
  assert.equal(discarded.proposal.status, 'discarded');
});
