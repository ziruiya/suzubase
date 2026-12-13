'use strict';
// J3 segment 2: record write tools (add / update / delete / status /
// comment) over the shared service layer, with grading negatives and
// the audit trail. Spawns its own gateway instance on a private port.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { resolve } = require('node:path');
const { Client } = require('pg');
const { after, before, describe, it } = require('node:test');
const {
  addField, configureRuntime, createApp, expectRequest, login, provision, publish, request,
} = require('./support.cjs');
const { stopChildProcess } = require('./support.cjs');

configureRuntime();
const PORT = 13105;
const MCP_URL = `http://127.0.0.1:${PORT}/mcp`;
const REDIRECT = 'https://client.example/callback';
const ALL_SCOPES = ['records:view', 'records:add', 'records:edit', 'records:delete',
  'comments:view', 'comments:add', 'files:view', 'schema:view', 'workflow:execute'];

let child;
let admin; let adminToken;
let appId; let fieldId; let transitionId;
let sb1Full; let sb1View; let oauthFull; let oauthViewOnly;
let recordA; let recordB; let workflowRecord;

const s256 = (verifier) => createHash('sha256').update(verifier, 'ascii').digest('base64url');
const basic = (clientId, secret) => 'Basic ' + Buffer.from(clientId + ':' + secret, 'utf8').toString('base64');

async function mcpCall(token, name, args = {}) {
  const response = await fetch(MCP_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      'x-forwarded-for': '127.0.0.1', Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    signal: AbortSignal.timeout(20000),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.result;
}
function toolJson(result) {
  assert.equal(result.isError, undefined, JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}

async function fullFlow(scopes) {
  const client = await expectRequest(201, '/tenant/oauth-clients', {
    method: 'POST', token: adminToken,
    body: { name: 'J3 seg2 ' + randomBytes(4).toString('hex'), clientType: 'confidential', redirectUris: [REDIRECT], allowedScopes: scopes },
  });
  const verifier = randomBytes(32).toString('base64url');
  const params = new URLSearchParams({
    client_id: client.clientId, redirect_uri: REDIRECT, response_type: 'code',
    code_challenge: s256(verifier), code_challenge_method: 'S256',
    scope: scopes.join(' '), app_ids: appId,
  });
  const consent = await expectRequest(200, '/oauth/authorize?' + params.toString(), { token: adminToken });
  const decision = await request('/oauth/authorize/decision', {
    method: 'POST', token: adminToken, headers: { 'x-consent-mode': 'json' },
    body: { transactionId: consent.transactionId, csrfToken: consent.csrfToken, approve: true, appIds: [appId] },
  });
  assert.equal(decision.status, 200, JSON.stringify(decision.body));
  const code = new URL(decision.body.location).searchParams.get('code');
  const tokens = await request('/oauth/token', {
    method: 'POST', headers: { Authorization: basic(client.clientId, client.clientSecret) },
    body: { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier },
  });
  assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
  return tokens.body.access_token;
}

async function restRecord(id) {
  const page = await expectRequest(200, `/apps/${appId}/records?limit=100`, { token: adminToken });
  return page.items.find((item) => item.id === id);
}

describe('J3 seg2 MCP record write tools', () => {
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
    const app = await createApp(adminToken, 'j3seg2');
    appId = app.id;
    const field = await addField(adminToken, appId, 'title', 'text');
    fieldId = field.fieldId;
    await publish(adminToken, appId);

    // Minimal two-state workflow so update-statuses has a real action.
    const open = { id: randomUUID(), code: 'open', name: 'Open', initial: true, terminal: false, assignees: [{ kind: 'creator' }] };
    const done = { id: randomUUID(), code: 'done', name: 'Done', initial: false, terminal: true, assignees: [] };
    const finish = { id: randomUUID(), name: 'Finish', fromStateId: open.id, toStateId: done.id, assignees: [{ kind: 'creator' }], conditions: [] };
    transitionId = finish.id;
    await expectRequest(200, `/apps/${appId}/workflow/draft`, {
      method: 'PUT', token: adminToken, body: { states: [open, done], actions: [finish] },
    });
    await expectRequest(201, `/apps/${appId}/workflow/publish`, { method: 'POST', token: adminToken, body: {} });
    await expectRequest(200, `/apps/${appId}/workflow/enabled`, {
      method: 'PATCH', token: adminToken, body: { enabled: true },
    });

    sb1Full = (await expectRequest(201, '/apps/' + appId + '/tokens', {
      method: 'POST', token: adminToken,
      body: { label: 'j3 seg2 full', actions: ['view', 'create', 'edit', 'delete', 'manage', 'workflow:execute'] },
    })).token;
    sb1View = (await expectRequest(201, '/apps/' + appId + '/tokens', {
      method: 'POST', token: adminToken, body: { label: 'j3 seg2 view', actions: ['view'] },
    })).token;
    oauthFull = await fullFlow(ALL_SCOPES);
    oauthViewOnly = await fullFlow(['records:view']);
    await expectRequest(200, '/tenant/feature-gates/j3-mcp', {
      method: 'PUT', token: adminToken, body: { state: 'available' },
    });
  });

  after(async () => { await stopChildProcess(child); });

  it('tools/list now carries all 29 tools', async () => {
    const response = await fetch(MCP_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        'x-forwarded-for': '127.0.0.1', Authorization: `Bearer ${sb1Full}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      signal: AbortSignal.timeout(20000),
    });
    const body = await response.json();
    assert.equal(body.result.tools.length, 29);
    const destructive = new Map(body.result.tools.map((tool) => [tool.name, tool.annotations.destructiveHint === true]));
    for (const name of ['kintone-update-records', 'kintone-delete-records', 'kintone-update-statuses',
      'kintone-update-form-fields', 'kintone-delete-form-fields', 'kintone-update-form-layout',
      'kintone-patch-form-layout', 'kintone-deploy-app', 'kintone-update-general-settings',
      'kintone-update-space', 'kintone-delete-space']) {
      assert.equal(destructive.get(name), true, name);
    }
    assert.equal(destructive.get('kintone-add-records'), false);
  });

  it('add-records creates through the service layer on both credential axes', async () => {
    const viaSb1 = toolJson(await mcpCall(sb1Full, 'kintone-add-records', {
      appId, records: [{ data: { [fieldId]: 'seg2 alpha' } }, { data: { [fieldId]: 'seg2 beta' } }],
    }));
    assert.equal(viaSb1.results.length, 2);
    recordA = viaSb1.results[0].record;
    recordB = viaSb1.results[1].record;
    assert.ok(recordA.id && recordB.id);
    const viaOauth = toolJson(await mcpCall(oauthFull, 'kintone-add-records', {
      appId, records: [{ data: { [fieldId]: 'seg2 gamma' } }],
    }));
    assert.equal(viaOauth.results.length, 1);
    const page = await expectRequest(200, `/apps/${appId}/records?limit=100`, { token: adminToken });
    const titles = page.items.map((item) => item.data[fieldId]);
    for (const title of ['seg2 alpha', 'seg2 beta', 'seg2 gamma']) assert.ok(titles.includes(title), title);
  });

  it('add-records is refused without the create grade on either axis', async () => {
    assert.equal((await mcpCall(sb1View, 'kintone-add-records', {
      appId, records: [{ data: { [fieldId]: 'must not land' } }],
    })).isError, true);
    assert.equal((await mcpCall(oauthViewOnly, 'kintone-add-records', {
      appId, records: [{ data: { [fieldId]: 'must not land' } }],
    })).isError, true);
    const page = await expectRequest(200, `/apps/${appId}/records?limit=100`, { token: adminToken });
    assert.ok(!page.items.some((item) => item.data[fieldId] === 'must not land'));
  });

  it('update-records applies with revision and rejects a stale revision with per-item detail', async () => {
    const updated = toolJson(await mcpCall(oauthFull, 'kintone-update-records', {
      appId, records: [{ id: recordA.id, revision: recordA.revision, data: { [fieldId]: 'seg2 alpha v2' } }],
    }));
    assert.equal(updated.results[0].status, 200);
    const after = await restRecord(recordA.id);
    assert.equal(after.data[fieldId], 'seg2 alpha v2');
    assert.ok(after.revision > recordA.revision);
    const stale = await mcpCall(sb1Full, 'kintone-update-records', {
      appId, records: [{ id: recordA.id, revision: recordA.revision, data: { [fieldId]: 'stale write' } }],
    });
    assert.equal(stale.isError, true);
    assert.ok(stale.content[0].text.includes(recordA.id), stale.content[0].text);
    assert.equal((await restRecord(recordA.id)).data[fieldId], 'seg2 alpha v2');
  });

  it('add-record-comment lands through the comment service and is graded', async () => {
    const created = toolJson(await mcpCall(sb1Full, 'kintone-add-record-comment', {
      appId, recordId: recordA.id, text: 'seg2 comment body',
    }));
    assert.ok(created.id);
    const comments = await expectRequest(200, `/apps/${appId}/records/${recordA.id}/comments`, { token: adminToken });
    assert.ok(JSON.stringify(comments).includes('seg2 comment body'));
    assert.equal((await mcpCall(oauthViewOnly, 'kintone-add-record-comment', {
      appId, recordId: recordA.id, text: 'must not land',
    })).isError, true);
  });

  it('update-statuses runs the workflow action and refuses a repeat', async () => {
    const created = toolJson(await mcpCall(sb1Full, 'kintone-add-records', {
      appId, records: [{ data: { [fieldId]: 'seg2 workflow record' } }],
    }));
    workflowRecord = created.results[0].record;
    const ran = toolJson(await mcpCall(oauthFull, 'kintone-update-statuses', {
      appId, actionId: transitionId, items: [{ recordId: workflowRecord.id, revision: workflowRecord.revision }],
    }));
    assert.equal(ran.summary.done, 1, JSON.stringify(ran));
    assert.equal(ran.summary.failed, 0);
    const again = toolJson(await mcpCall(sb1Full, 'kintone-update-statuses', {
      appId, actionId: transitionId,
      items: [{ recordId: workflowRecord.id, revision: ran.results[0].revision }],
    }));
    assert.equal(again.summary.done, 0, JSON.stringify(again));
    // workflow:execute is its own grade: the view-only token cannot run it.
    assert.equal((await mcpCall(sb1View, 'kintone-update-statuses', {
      appId, actionId: transitionId, items: [{ recordId: workflowRecord.id, revision: 1 }],
    })).isError, true);
  });

  it('delete-records soft-deletes with revision and the record leaves the list', async () => {
    const current = await restRecord(recordB.id);
    const deleted = toolJson(await mcpCall(oauthFull, 'kintone-delete-records', {
      appId, records: [{ id: recordB.id, revision: current.revision }],
    }));
    assert.equal(deleted.results[0].status, 200);
    const page = await expectRequest(200, `/apps/${appId}/records?limit=100`, { token: adminToken });
    assert.ok(!page.items.some((item) => item.id === recordB.id));
    assert.equal((await mcpCall(sb1View, 'kintone-delete-records', {
      appId, records: [{ id: recordA.id, revision: 1 }],
    })).isError, true);
  });

  it('write calls are audited with ok and denied outcomes', async () => {
    const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
    await client.connect();
    try {
      const rows = (await client.query(
        `SELECT detail->>'tool' AS tool, detail->>'result' AS result, count(*)::int AS n
           FROM tenant_audit_events
          WHERE tenant_id = $1 AND action = 'mcp.tool.call'
          GROUP BY 1, 2`, [admin.tenantId])).rows;
      const okTools = new Set(rows.filter((row) => row.result === 'ok').map((row) => row.tool));
      for (const tool of ['kintone-add-records', 'kintone-update-records', 'kintone-add-record-comment',
        'kintone-update-statuses', 'kintone-delete-records']) {
        assert.ok(okTools.has(tool), tool);
      }
      assert.ok(rows.some((row) => row.result === 'denied'), JSON.stringify(rows));
    } finally {
      await client.end();
    }
  });
});
