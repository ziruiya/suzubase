'use strict';
// J3 segment 3: schema write tools (draft-only, deploy via the
// service publish gate) and space write tools. The token-axis manage
// gate and the OAuth schema-write refusal (no schema:write scope
// exists) are proven here, per the brief. Spawns its own gateway.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { resolve } = require('node:path');
const { after, before, describe, it } = require('node:test');
const {
  addField, configureRuntime, createApp, expectRequest, login, provision, publish, request, stopChildProcess,
} = require('./support.cjs');

configureRuntime();
const PORT = 13106;
const MCP_URL = `http://127.0.0.1:${PORT}/mcp`;
const REDIRECT = 'https://client.example/callback';
const ALL_SCOPES = ['records:view', 'records:add', 'records:edit', 'records:delete',
  'comments:view', 'comments:add', 'files:view', 'schema:view', 'workflow:execute'];

let child;
let admin; let adminToken;
let appId; let titleFieldId;
let sb1Full; let sb1View; let oauthFull;
let amountFieldId; let spaceId; let templateId;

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
async function draft() {
  return expectRequest(200, `/apps/${appId}/draft`, { token: adminToken });
}

describe('J3 seg3 MCP schema and space write tools', () => {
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
    const app = await createApp(adminToken, 'j3seg3');
    appId = app.id;
    const title = await addField(adminToken, appId, 'title', 'text');
    titleFieldId = title.fieldId;
    await publish(adminToken, appId);

    const space = await expectRequest(201, '/spaces', {
      method: 'POST', token: adminToken, body: { name: 'J3 seg3 source space' },
    });
    spaceId = space.id;
    const template = await expectRequest(201, '/space-templates', {
      method: 'POST', token: adminToken, body: { spaceId, name: 'J3 seg3 template' },
    });
    templateId = template.template.id;

    sb1Full = (await expectRequest(201, '/apps/' + appId + '/tokens', {
      method: 'POST', token: adminToken,
      body: { label: 'j3 seg3 full', actions: ['view', 'create', 'edit', 'delete', 'manage', 'workflow:execute'] },
    })).token;
    sb1View = (await expectRequest(201, '/apps/' + appId + '/tokens', {
      method: 'POST', token: adminToken, body: { label: 'j3 seg3 view', actions: ['view'] },
    })).token;

    const client = await expectRequest(201, '/tenant/oauth-clients', {
      method: 'POST', token: adminToken,
      body: { name: 'J3 seg3 client', clientType: 'confidential', redirectUris: [REDIRECT], allowedScopes: ALL_SCOPES },
    });
    const verifier = randomBytes(32).toString('base64url');
    const params = new URLSearchParams({
      client_id: client.clientId, redirect_uri: REDIRECT, response_type: 'code',
      code_challenge: s256(verifier), code_challenge_method: 'S256',
      scope: ALL_SCOPES.join(' '), app_ids: appId,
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
    oauthFull = tokens.body.access_token;

    await expectRequest(200, '/tenant/feature-gates/j3-mcp', {
      method: 'PUT', token: adminToken, body: { state: 'available' },
    });
  });

  after(async () => { await stopChildProcess(child); });

  it('add-form-fields writes the DRAFT only; the published surface is unchanged until deploy', async () => {
    const created = toolJson(await mcpCall(sb1Full, 'kintone-add-form-fields', {
      appId, fields: [{ name: 'amount', type: 'number' }],
    }));
    amountFieldId = created.fields[0].fieldId;
    assert.ok(amountFieldId);
    const draftNow = await draft();
    assert.ok(draftNow.fields.some((field) => field.fieldId === amountFieldId), 'draft carries the new field');
    const published = toolJson(await mcpCall(sb1Full, 'kintone-get-form-fields', { appId }));
    assert.ok(!published.fields.some((field) => field.fieldId === amountFieldId), 'published surface must not see the draft field');
  });

  it('schema writes refuse OAuth (no schema:write) and sb1_ without manage', async () => {
    assert.equal((await mcpCall(oauthFull, 'kintone-add-form-fields', {
      appId, fields: [{ name: 'sneaky', type: 'text' }],
    })).isError, true);
    assert.equal((await mcpCall(sb1View, 'kintone-add-form-fields', {
      appId, fields: [{ name: 'sneaky', type: 'text' }],
    })).isError, true);
    assert.equal((await mcpCall(oauthFull, 'kintone-deploy-app', { appId })).isError, true);
    const draftNow = await draft();
    assert.ok(!draftNow.fields.some((field) => field.name === 'sneaky'));
  });

  it('update-form-fields patches the draft field', async () => {
    toolJson(await mcpCall(sb1Full, 'kintone-update-form-fields', {
      appId, fields: [{ fieldId: amountFieldId, patch: { required: true } }],
    }));
    const draftNow = await draft();
    assert.equal(draftNow.fields.find((field) => field.fieldId === amountFieldId).required, true);
  });

  it('update-form-layout replaces the draft layout and patch-form-layout edits it row-wise', async () => {
    const draftNow = await draft();
    const rowId = draftNow.formLayout[0]?.id ?? 'row-main';
    const layout = [{
      id: rowId,
      cells: [
        { fieldId: titleFieldId, width: 6 },
        { fieldId: amountFieldId, width: 6 },
      ],
    }];
    toolJson(await mcpCall(sb1Full, 'kintone-update-form-layout', { appId, formLayout: layout }));
    let after = await draft();
    assert.deepEqual(after.formLayout, layout);

    // A layout may reference each field at most once (validLayout), so
    // the appended row uses a third field that is not placed yet.
    const note = toolJson(await mcpCall(sb1Full, 'kintone-add-form-fields', {
      appId, fields: [{ name: 'note', type: 'text' }],
    }));
    const noteFieldId = note.fields[0].fieldId;
    toolJson(await mcpCall(sb1Full, 'kintone-patch-form-layout', {
      appId, operations: [{ op: 'append', row: { id: 'row-extra', cells: [{ fieldId: noteFieldId, width: 12 }] } }],
    }));
    after = await draft();
    assert.equal(after.formLayout.length, 2);
    toolJson(await mcpCall(sb1Full, 'kintone-patch-form-layout', {
      appId, operations: [{ op: 'remove', rowId: 'row-extra' }],
    }));
    after = await draft();
    assert.deepEqual(after.formLayout, layout);
    assert.equal((await mcpCall(sb1Full, 'kintone-patch-form-layout', {
      appId, operations: [{ op: 'remove', rowId: 'row-missing' }],
    })).isError, true);
  });

  it('deploy-app publishes the draft through the service publish gate', async () => {
    toolJson(await mcpCall(sb1Full, 'kintone-deploy-app', { appId }));
    const published = toolJson(await mcpCall(sb1Full, 'kintone-get-form-fields', { appId }));
    assert.ok(published.fields.some((field) => field.fieldId === amountFieldId));
    const status = toolJson(await mcpCall(sb1Full, 'kintone-get-app-deploy-status', { appId }));
    assert.equal(status.deployed, true);
  });

  it('delete-form-fields removes a draft field', async () => {
    const created = toolJson(await mcpCall(sb1Full, 'kintone-add-form-fields', {
      appId, fields: [{ name: 'scratch', type: 'text' }],
    }));
    const scratchId = created.fields[0].fieldId;
    toolJson(await mcpCall(sb1Full, 'kintone-delete-form-fields', { appId, fieldIds: [scratchId] }));
    const draftNow = await draft();
    assert.ok(!draftNow.fields.some((field) => field.fieldId === scratchId));
    // The draft is deliberately left unpublished: an add+delete cycle
    // produces a no-net-change draft whose publish the service impact
    // gate blocks as an unanalyzed change -- the same outcome the REST
    // surface produces. The MCP deploy tool must not bypass that gate.
  });

  it('update-general-settings patches settings on the token axis only', async () => {
    const updated = toolJson(await mcpCall(sb1Full, 'kintone-update-general-settings', {
      appId, description: 'seg3 description',
    }));
    assert.equal(updated.description, 'seg3 description');
    assert.equal((await mcpCall(oauthFull, 'kintone-update-general-settings', {
      appId, description: 'oauth must not write settings',
    })).isError, true);
    const settings = toolJson(await mcpCall(sb1Full, 'kintone-get-general-settings', { appId }));
    assert.equal(settings.description, 'seg3 description');
  });

  it('add-app creates a tenant application for OAuth but never for sb1_', async () => {
    const created = toolJson(await mcpCall(oauthFull, 'kintone-add-app', { name: 'J3 seg3 child' }));
    assert.ok(created.id);
    const apps = await expectRequest(200, '/apps', { token: adminToken });
    assert.ok(apps.some((app) => app.id === created.id));
    assert.equal((await mcpCall(sb1Full, 'kintone-add-app', { name: 'token app' })).isError, true);
  });

  it('space tools: create from template, patch, delete', async () => {
    const built = toolJson(await mcpCall(oauthFull, 'kintone-add-space-from-template', {
      templateId, name: 'J3 seg3 built space',
    }));
    assert.ok(JSON.stringify(built).includes('J3 seg3 built space'), JSON.stringify(built));
    const spaces = await expectRequest(200, '/spaces', { token: adminToken });
    const builtSpace = spaces.find((space) => space.name === 'J3 seg3 built space');
    assert.ok(builtSpace);

    const patched = toolJson(await mcpCall(oauthFull, 'kintone-update-space', {
      spaceId, name: 'J3 seg3 renamed space',
    }));
    assert.equal(patched.name ?? patched.space?.name, 'J3 seg3 renamed space');

    const scratch = await expectRequest(201, '/spaces', {
      method: 'POST', token: adminToken, body: { name: 'J3 seg3 scratch space' },
    });
    const deleted = toolJson(await mcpCall(oauthFull, 'kintone-delete-space', { spaceId: scratch.id }));
    assert.equal(deleted.status, 'deleted', 'space deletion is a soft delete (restorable window)');
    const after = await expectRequest(200, '/spaces', { token: adminToken });
    assert.ok(!after.some((space) => space.id === scratch.id), 'deleted space leaves the active list');
    // sb1_ never reaches tenant-level space writes.
    assert.equal((await mcpCall(sb1Full, 'kintone-delete-space', { spaceId })).isError, true);
  });
});
