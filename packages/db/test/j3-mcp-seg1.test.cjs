'use strict';
// J3 segment 1: MCP gateway -- protocol conformance (stateless
// Streamable HTTP), the 13 read tools against their REST equivalents,
// the credential matrix (OAuth / sb1_ / sbg1_ accepted; session JWT
// and sibling families refused), per-call grading, FeatureGate
// (j3-mcp, factory deferred) and the mcp.tool.call audit trail.
// The file spawns its own gateway instance on a private port, like
// the seg3/r6c spawn-pattern tests.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { resolve } = require('node:path');
const { Client } = require('pg');
const { after, before, describe, it } = require('node:test');
const {
  addField, configureRuntime, createApp, expectRequest, login, provision, publish, request, stopChildProcess,
} = require('./support.cjs');

configureRuntime();
const PORT = 13103;
const MCP_URL = `http://127.0.0.1:${PORT}/mcp`;
const REDIRECT = 'https://client.example/callback';
const ALL_SCOPES = ['records:view', 'records:add', 'records:edit', 'records:delete',
  'comments:view', 'comments:add', 'files:view', 'schema:view', 'workflow:execute'];

let child;
let admin; let adminToken; let member; let memberToken;
let appId; let app2Id; let fieldId; let recordId; let spaceId;
let sb1Full; let sb1View; let sbg1; let oauthFull; let oauthLimited; let oauthMember;

const s256 = (verifier) => createHash('sha256').update(verifier, 'ascii').digest('base64url');
const basic = (clientId, secret) => 'Basic ' + Buffer.from(clientId + ':' + secret, 'utf8').toString('base64');

async function adminQuery(sql, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(sql, params)).rows; } finally { await client.end(); }
}

async function mcp(token, method, params, extraHeaders = {}) {
  const response = await fetch(MCP_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'x-forwarded-for': '127.0.0.1',
      ...(token && { Authorization: `Bearer ${token}` }),
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
}

async function mcpCall(token, name, args = {}) {
  const { status, body } = await mcp(token, 'tools/call', { name, arguments: args });
  assert.equal(status, 200, JSON.stringify(body));
  assert.ok(body.result, JSON.stringify(body));
  return body.result;
}

function toolJson(result) {
  assert.equal(result.isError, undefined, JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}

async function registerClient(scopes = ALL_SCOPES) {
  return expectRequest(201, '/tenant/oauth-clients', {
    method: 'POST', token: adminToken,
    body: { name: 'J3 client ' + randomBytes(4).toString('hex'), clientType: 'confidential', redirectUris: [REDIRECT], allowedScopes: scopes },
  });
}

async function fullFlow(token, client, { scopes, apps } = {}) {
  const verifier = randomBytes(32).toString('base64url');
  const params = new URLSearchParams({
    client_id: client.clientId, redirect_uri: REDIRECT, response_type: 'code',
    code_challenge: s256(verifier), code_challenge_method: 'S256',
  });
  if (scopes) params.set('scope', scopes.join(' '));
  if (apps) params.set('app_ids', apps.join(','));
  const consent = await expectRequest(200, '/oauth/authorize?' + params.toString(), { token });
  const decision = await request('/oauth/authorize/decision', {
    method: 'POST', token, headers: { 'x-consent-mode': 'json' },
    body: { transactionId: consent.transactionId, csrfToken: consent.csrfToken, approve: true, appIds: apps ?? consent.apps.map((app) => app.id) },
  });
  assert.equal(decision.status, 200, JSON.stringify(decision.body));
  const code = new URL(decision.body.location).searchParams.get('code');
  assert.ok(code);
  const tokens = await request('/oauth/token', {
    method: 'POST', headers: { Authorization: basic(client.clientId, client.clientSecret) },
    body: { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier },
  });
  assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
  return tokens.body.access_token;
}

async function setGate(state) {
  return expectRequest(200, '/tenant/feature-gates/j3-mcp', {
    method: 'PUT', token: adminToken, body: { state },
  });
}

describe('J3 seg1 MCP gateway: protocol, read tools, credential matrix, gate', () => {
  before(async () => {
    child = spawn(process.execPath, ['apps/api/dist/mcp.js'], {
      cwd: resolve(__dirname, '../../..'),
      env: { ...process.env, PORT: String(PORT) },
      stdio: 'ignore',
    });
    const deadline = Date.now() + 60000;
    for (;;) {
      try {
        const health = await fetch(`http://127.0.0.1:${PORT}/health`);
        if (health.ok) break;
      } catch { /* not up yet */ }
      assert.ok(Date.now() < deadline, 'spawned MCP gateway did not come up');
      await new Promise((done) => setTimeout(done, 500));
    }

    admin = await provision({ isAdmin: true, canCreateApps: true });
    adminToken = await login(admin);
    member = await provision({ tenantId: admin.tenantId, isAdmin: false, canCreateApps: false });
    memberToken = await login(member);

    const app = await createApp(adminToken, 'j3orders');
    appId = app.id;
    // The title field doubles as the global-search name field
    // (searchMode 'name'), like the B2-G searchable-app fixture.
    await expectRequest(201, '/apps/' + appId + '/fields', {
      method: 'POST', token: adminToken,
      body: { name: 'title', code: 'title', type: 'text', searchMode: 'name' },
    });
    await publish(adminToken, appId);
    const detail = await expectRequest(200, '/apps/' + appId, { token: adminToken });
    fieldId = detail.fields[0].fieldId;
    const record = await expectRequest(201, '/apps/' + appId + '/records', {
      method: 'POST', token: adminToken, body: { data: { [fieldId]: 'j3 needle record' } },
    });
    recordId = record.id;
    await expectRequest(201, `/apps/${appId}/records/${recordId}/comments`, {
      method: 'POST', token: adminToken, body: { parts: [{ kind: 'text', text: 'j3 first comment' }] },
    });
    const app2 = await createApp(adminToken, 'j3other');
    app2Id = app2.id;
    await addField(adminToken, app2Id, 'note', 'text');
    await publish(adminToken, app2Id);
    const space = await expectRequest(201, '/spaces', {
      method: 'POST', token: adminToken, body: { name: 'J3 space' },
    });
    spaceId = space.id;

    sb1Full = (await expectRequest(201, '/apps/' + appId + '/tokens', {
      method: 'POST', token: adminToken,
      body: { label: 'j3 full', actions: ['view', 'create', 'edit', 'delete', 'manage', 'workflow:execute'] },
    })).token;
    sb1View = (await expectRequest(201, '/apps/' + appId + '/tokens', {
      method: 'POST', token: adminToken, body: { label: 'j3 view', actions: ['view'] },
    })).token;
    sbg1 = (await expectRequest(201, '/search/admin/tokens', {
      method: 'POST', token: adminToken, body: { label: 'j3 search' },
    })).token;
    await expectRequest(200, '/search/admin/sync', { method: 'POST', token: adminToken, body: {} });

    const client = await registerClient();
    oauthFull = await fullFlow(adminToken, client, { scopes: ALL_SCOPES, apps: [appId] });
    const limitedClient = await registerClient(['records:view']);
    oauthLimited = await fullFlow(adminToken, limitedClient, { scopes: ['records:view'], apps: [appId] });
    oauthMember = await fullFlow(memberToken, client, { scopes: ALL_SCOPES });
  });

  after(async () => { await stopChildProcess(child); });

  it('refuses unauthenticated and wrong-family credentials at the HTTP layer', async () => {
    assert.equal((await mcp(null, 'tools/list')).status, 401);
    assert.equal((await mcp(adminToken, 'tools/list')).status, 401, 'session JWT must be refused');
    assert.equal((await mcp('sba1_' + 'A'.repeat(43), 'tools/list')).status, 401, 'SIEM family must be refused');
    assert.equal((await mcp('sbd1_' + 'A'.repeat(43), 'tools/list')).status, 401, 'directory family must be refused');
    assert.equal((await mcp('sb1_' + 'A'.repeat(43), 'tools/list')).status, 401, 'unknown sb1_ must be refused');
  });

  it('FeatureGate: factory deferred hides the surface (404), available opens it', async () => {
    // The tenant has not touched the gate yet: factory state deferred.
    assert.equal((await mcp(sb1Full, 'tools/list')).status, 404);
    await setGate('available');
    assert.equal((await mcp(sb1Full, 'tools/list')).status, 200);
  });

  it('initialize negotiates and tools/list carries the read tools with official annotations', async () => {
    const init = await mcp(sb1Full, 'initialize', {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'j3-test', version: '0' },
    });
    assert.equal(init.status, 200);
    assert.equal(init.body.result.serverInfo.name, 'suzubase-mcp');
    assert.ok(init.body.result.capabilities.tools !== undefined);
    const list = await mcp(sb1Full, 'tools/list');
    const tools = list.body.result.tools;
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const expectedRead = {
      'kintone-get-apps': true, 'kintone-get-app': true, 'kintone-get-form-fields': true,
      'kintone-get-form-layout': true, 'kintone-get-process-management': true,
      'kintone-get-app-deploy-status': true, 'kintone-get-general-settings': true,
      'kintone-get-customization': true, 'kintone-get-records': true,
      'kintone-get-record-comments': true, 'kintone-download-file': true,
      'kintone-get-space': true, 'kintone-search': true,
    };
    for (const [name, readOnly] of Object.entries(expectedRead)) {
      const tool = byName.get(name);
      assert.ok(tool, `missing tool ${name}`);
      assert.equal(tool.annotations.readOnlyHint, readOnly, name);
      assert.notEqual(tool.annotations.destructiveHint, true, name);
    }
  });

  it('read tools agree with their REST equivalents', async () => {
    const restApp = await expectRequest(200, '/apps/' + appId, { token: adminToken });
    assert.deepEqual(toolJson(await mcpCall(oauthFull, 'kintone-get-app', { appId })), restApp);
    assert.deepEqual(toolJson(await mcpCall(sb1Full, 'kintone-get-form-fields', { appId })), { fields: restApp.fields });
    assert.deepEqual(toolJson(await mcpCall(sb1View, 'kintone-get-form-layout', { appId })), { formLayout: restApp.formLayout });

    const restRecords = await expectRequest(200, '/apps/' + appId + '/records', { token: adminToken });
    const mcpRecords = toolJson(await mcpCall(oauthFull, 'kintone-get-records', { appId }));
    assert.deepEqual(mcpRecords, restRecords);
    assert.ok(JSON.stringify(mcpRecords).includes('j3 needle record'));

    const comments = toolJson(await mcpCall(sb1Full, 'kintone-get-record-comments', { appId, recordId }));
    assert.equal(comments.items.length, 1);
    assert.ok(JSON.stringify(comments).includes('j3 first comment'));

    const status = toolJson(await mcpCall(sb1Full, 'kintone-get-app-deploy-status', { appId }));
    assert.equal(status.appId, appId);
    assert.equal(status.deployed, true);

    const settings = toolJson(await mcpCall(oauthFull, 'kintone-get-general-settings', { appId }));
    assert.equal(settings.id, appId);

    const customization = toolJson(await mcpCall(sb1Full, 'kintone-get-customization', { appId }));
    assert.deepEqual(customization, []);

    const process = toolJson(await mcpCall(oauthFull, 'kintone-get-process-management', { appId }));
    assert.ok('enabled' in process && 'versions' in process);

    const space = toolJson(await mcpCall(oauthFull, 'kintone-get-space', { spaceId }));
    assert.equal(space.space.id, spaceId);
    assert.equal(space.space.name, 'J3 space');
  });

  it('get-apps is grant-filtered for OAuth and refused for sb1_', async () => {
    const apps = toolJson(await mcpCall(oauthFull, 'kintone-get-apps', {}));
    const ids = apps.map((app) => app.id);
    assert.ok(ids.includes(appId));
    assert.ok(!ids.includes(app2Id), 'grant covers only the first app');
    const refused = await mcpCall(sb1Full, 'kintone-get-apps', {});
    assert.equal(refused.isError, true);
  });

  it('search works via sbg1_ and via in-grant OAuth appId, and only there', async () => {
    const viaToken = toolJson(await mcpCall(sbg1, 'kintone-search', { q: 'j3 needle' }));
    assert.ok(JSON.stringify(viaToken).includes(recordId), JSON.stringify(viaToken));
    const viaOauth = toolJson(await mcpCall(oauthFull, 'kintone-search', { q: 'j3 needle', appId }));
    assert.ok(JSON.stringify(viaOauth).includes(recordId));
    const oauthNoApp = await mcpCall(oauthFull, 'kintone-search', { q: 'j3 needle' });
    assert.equal(oauthNoApp.isError, true, 'OAuth tenant-wide search must be refused');
    const sb1Search = await mcpCall(sb1Full, 'kintone-search', { q: 'j3 needle', appId });
    assert.equal(sb1Search.isError, true, 'sb1_ must not reach search');
  });

  it('grading negatives: family, binding, action and scope are enforced at call time', async () => {
    // sbg1_ reaches nothing but search.
    assert.equal((await mcpCall(sbg1, 'kintone-get-records', { appId })).isError, true);
    // sb1_ is bound to its own app.
    assert.equal((await mcpCall(sb1Full, 'kintone-get-records', { appId: app2Id })).isError, true);
    // sb1_ view-only lacks the manage action the settings surface requires.
    assert.equal((await mcpCall(sb1View, 'kintone-get-general-settings', { appId })).isError, true);
    // OAuth scope gate: records:view alone cannot read schema.
    assert.equal((await mcpCall(oauthLimited, 'kintone-get-app', { appId })).isError, true);
    // OAuth grant binding: the second app is outside the grant.
    assert.equal((await mcpCall(oauthFull, 'kintone-get-records', { appId: app2Id })).isError, true);
    // ... while the same limited token CAN read records (its one scope).
    const ok = toolJson(await mcpCall(oauthLimited, 'kintone-get-records', { appId }));
    assert.ok(JSON.stringify(ok).includes('j3 needle record'));
  });

  it('FeatureGate preview: tenant administrators only', async () => {
    await setGate('preview');
    try {
      assert.equal((await mcp(oauthMember, 'tools/list')).status, 404, 'non-admin member must not see the surface in preview');
      assert.equal((await mcp(oauthFull, 'tools/list')).status, 200, 'tenant admin keeps the surface in preview');
    } finally {
      await setGate('available');
    }
  });

  it('download-file returns the attachment content as an embedded resource', async () => {
    const attach = await addField(adminToken, appId, 'docs', 'attachment');
    await publish(adminToken, appId);
    // Republishing rotates the search index generation; rebuild it so
    // the search-dependent suites below keep their premise.
    await expectRequest(200, '/search/admin/sync', { method: 'POST', token: adminToken, body: {} });
    const payload = Buffer.from('%PDF-1.4\nj3-download-probe\n%%EOF\n');
    const origin = process.env.TEST_API_URL ?? 'http://127.0.0.1:3020';
    const posted = await fetch(new URL(`/apps/${appId}/files?` + new URLSearchParams({
      name: 'j3-receipt.pdf', type: 'application/pdf',
    }), origin), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/octet-stream', 'x-forwarded-for': '127.0.0.1' },
      body: payload,
    });
    assert.equal(posted.status, 201);
    const file = await posted.json();
    await expectRequest(201, '/apps/' + appId + '/records', {
      method: 'POST', token: adminToken,
      body: { data: { [fieldId]: 'with attachment', [attach.fieldId]: JSON.stringify([file.id]) } },
    });
    const result = await mcpCall(sb1Full, 'kintone-download-file', { appId, fileId: file.id });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    const resource = result.content.find((block) => block.type === 'resource');
    assert.ok(resource, JSON.stringify(result));
    assert.equal(resource.resource.mimeType, 'application/pdf');
    assert.equal(Buffer.from(resource.resource.blob, 'base64').toString('utf8'), payload.toString('utf8'));
    // files:view is its own grade: the records:view-only grant cannot download.
    assert.equal((await mcpCall(oauthLimited, 'kintone-download-file', { appId, fileId: file.id })).isError, true);
  });

  it('every call lands in the tenant audit trail, denials included', async () => {
    const rows = await adminQuery(
      `SELECT detail->>'result' AS result, count(*)::int AS n FROM tenant_audit_events
        WHERE tenant_id = $1 AND action = 'mcp.tool.call' GROUP BY 1`,
      [admin.tenantId]);
    const byResult = Object.fromEntries(rows.map((row) => [row.result, row.n]));
    assert.ok((byResult.ok ?? 0) >= 10, JSON.stringify(byResult));
    assert.ok((byResult.denied ?? 0) >= 4, JSON.stringify(byResult));
    const tools = await adminQuery(
      `SELECT DISTINCT detail->>'tool' AS tool FROM tenant_audit_events
        WHERE tenant_id = $1 AND action = 'mcp.tool.call'`,
      [admin.tenantId]);
    assert.ok(tools.some((row) => row.tool === 'kintone-get-records'));
    assert.ok(tools.some((row) => row.tool === 'kintone-search'));
  });
});

describe('J3 seg1 MCP gateway: per-credential rate limit', () => {
  let limitedChild;
  before(async () => {
    limitedChild = spawn(process.execPath, ['apps/api/dist/mcp.js'], {
      cwd: resolve(__dirname, '../../..'),
      env: { ...process.env, PORT: '13104', SUZUBASE_MCP_RATE_LIMIT_PER_MINUTE: '3' },
      stdio: 'ignore',
    });
    const deadline = Date.now() + 60000;
    for (;;) {
      try {
        const health = await fetch('http://127.0.0.1:13104/health');
        if (health.ok) break;
      } catch { /* not up yet */ }
      assert.ok(Date.now() < deadline, 'rate-limited MCP gateway did not come up');
      await new Promise((done) => setTimeout(done, 500));
    }
  });
  after(async () => { await stopChildProcess(limitedChild); });

  it('the fourth call inside a minute is refused and audited as denied', async () => {
    // The probe call is get-apps over the OAuth axis: this suite's
    // tenant state (two apps, a comment document, an attachment field)
    // trips a pre-existing GlobalSearchService SQL defect on the
    // token-context search path (J3-P3-1, reproduced over pure REST),
    // which is unrelated to what this test measures -- the limiter.
    const call = async () => {
      const response = await fetch('http://127.0.0.1:13104/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
          'x-forwarded-for': '127.0.0.1', Authorization: `Bearer ${oauthFull}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'kintone-get-apps', arguments: {} } }),
        signal: AbortSignal.timeout(20000),
      });
      return (await response.json()).result;
    };
    for (let i = 0; i < 3; i += 1) { const r = await call(); assert.equal(r.isError, undefined, JSON.stringify(r)); }
    const fourth = await call();
    assert.equal(fourth.isError, true);
    assert.ok(JSON.stringify(fourth).includes('rate limit'), JSON.stringify(fourth));
  });
});
