const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, configureRuntime, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

// J5 wave 1: connector framework + Teams + Outlook, closed on mock
// contract proof against the Entra/Graph stand-in on 127.0.0.1:18781
// (sbj5-graph-stub.cjs, harness-side). Real Microsoft 365 live
// verification is deferred by the 2026-12-13 ledger ruling and nothing
// here claims a live connection. J5-2 (scope verdict 2026-12-25)
// raises the factory gate state to preview, surfaces the deployment
// configuration state on the usage reply, and adds the Q9 expiry
// notice (notification + default email) on transitions into expired.
const STUB = 'http://127.0.0.1:18781';
const emptyGroup = { operator: 'and', groups: [] };
const ruleConfig = (actions, extra = {}) => ({
  schemaVersion: 1, ...extra,
  trigger: { eventType: 'record.created', allowManual: true },
  conditions: { eventSnapshot: emptyGroup, currentState: emptyGroup }, actions,
});

async function stubMode(mode) {
  const response = await fetch(`${STUB}/__control`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }),
  });
  assert.equal(response.status, 200);
}
async function stubReset() {
  const response = await fetch(`${STUB}/__reset`, { method: 'POST' });
  assert.equal(response.status, 200);
}
async function stubRequests() {
  const response = await fetch(`${STUB}/__requests`);
  assert.equal(response.status, 200);
  return (await response.json()).requests;
}
async function dbClient() {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  return client;
}
async function setGate(token, state) {
  return expectRequest(200, '/tenant/feature-gates/j5-connectors', {
    token, method: 'PUT', body: { state },
  });
}
async function makeConnection(token, service, extra = {}) {
  const result = await expectRequest(201, '/tenant/connector-connections', {
    token, method: 'POST', body: { service, name: `${service} conn`, ...extra },
  });
  return result.connection;
}
async function authorize(token, connectionId) {
  const start = await expectRequest(201, `/tenant/connector-connections/${connectionId}/authorize-start`, {
    token, method: 'POST', body: {},
  });
  const complete = await request(`/tenant/connector-connections/${connectionId}/authorize-complete`, {
    token, method: 'POST', body: { code: 'stub-code', state: start.state },
  });
  assert.equal(complete.status, 201, JSON.stringify(complete.body));
  return complete.body.connection;
}
const writer = (token, base) => (path, body, method = 'POST', code = 201) =>
  expectRequest(code, base + path, { token, body, method });

async function makeRule(write, name, config, grant) {
  const saved = await write('/automation/rules', { name, config });
  const version = saved.version.version;
  await write(`/automation/rules/${saved.rule.id}/grants`, { version, ...grant });
  const preflight = await write(`/automation/rules/${saved.rule.id}/preflight`, { version });
  assert.equal(preflight.publishable, true, `preflight must pass for ${name}: ${JSON.stringify(preflight.findings)}`);
  await write(`/automation/rules/${saved.rule.id}/publish`, { version });
  await write(`/automation/rules/${saved.rule.id}/enable`, { enabled: true });
  return { id: saved.rule.id, version, saved };
}

async function manualRun(base, token, ruleId, recordId, key) {
  return expectRequest(201, `${base}/automation/rules/${ruleId}/manual-runs`, {
    token, method: 'POST', body: { recordId, idempotencyKey: key },
  });
}

test('J5-1 gate three states; every endpoint is tenant-admin only', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const member = await provision({ tenantId: admin.tenantId, isAdmin: false });
  const adminToken = await login(admin);
  const memberToken = await login(member);

  // Factory state is preview (J5-2): administrators pass, members
  // still see nothing, and the registry reports the factory state.
  assert.equal((await request('/tenant/connector-connections', { token: adminToken })).status, 200);
  assert.equal((await request('/tenant/connector-connections', { token: memberToken })).status, 404);
  const availability = await expectRequest(200, '/tenant/feature-gates/availability', { token: memberToken });
  const gate = availability.features.find((feature) => feature.id === 'j5-connectors');
  assert.ok(gate, 'j5-connectors must be registered');
  assert.equal(gate.state, 'preview');
  assert.equal(gate.usable, false);
  const adminAvailability = await expectRequest(200, '/tenant/feature-gates/availability', { token: adminToken });
  const adminGate = adminAvailability.features.find((feature) => feature.id === 'j5-connectors');
  assert.equal(adminGate.state, 'preview');
  assert.equal(adminGate.usable, true);
  const registry = await expectRequest(200, '/tenant/feature-gates', { token: adminToken });
  assert.equal(registry.features.find((feature) => feature.id === 'j5-connectors').factoryState, 'preview');

  // An explicit preview override changes nothing.
  await setGate(adminToken, 'preview');
  assert.equal((await request('/tenant/connector-connections', { token: adminToken })).status, 200);
  assert.equal((await request('/tenant/connector-connections', { token: memberToken })).status, 404);

  // Available: members reach the admin check and are refused there.
  await setGate(adminToken, 'available');
  assert.equal((await request('/tenant/connector-connections', { token: memberToken })).status, 403);
  const fakeId = randomUUID();
  for (const attempt of [
    () => request('/tenant/connector-connections', { token: memberToken, method: 'POST', body: { service: 'teams', name: 'x' } }),
    () => request('/tenant/connector-connections/usage', { token: memberToken }),
    () => request(`/tenant/connector-connections/${fakeId}`, { token: memberToken, method: 'PUT', body: { name: 'x' } }),
    () => request(`/tenant/connector-connections/${fakeId}`, { token: memberToken, method: 'DELETE' }),
    () => request(`/tenant/connector-connections/${fakeId}/authorize-start`, { token: memberToken, method: 'POST', body: {} }),
    () => request(`/tenant/connector-connections/${fakeId}/authorize-complete`, { token: memberToken, method: 'POST', body: { code: 'x', state: 'y' } }),
    () => request(`/tenant/connector-connections/${fakeId}/revoke`, { token: memberToken, method: 'POST', body: {} }),
    () => request(`/tenant/connector-connections/${fakeId}/teams`, { token: memberToken }),
    () => request(`/tenant/connector-connections/${fakeId}/calendars`, { token: memberToken }),
  ]) {
    const result = await attempt();
    assert.ok([403, 404].includes(result.status), `member must be refused, got ${result.status}`);
  }
});

test('J5-2 connection CRUD, OAuth happy path, credentials never leave the API', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');

  const created = await makeConnection(token, 'teams', { externalTenantId: 'stub-tenant-id' });
  assert.equal(created.status, 'pending_auth');
  assert.equal(created.credentialSet, false);
  assert.equal(created.subject, null);

  const updated = await expectRequest(200, `/tenant/connector-connections/${created.id}`, {
    token, method: 'PUT', body: { name: 'Renamed teams' },
  });
  assert.equal(updated.connection.name, 'Renamed teams');

  const start = await expectRequest(201, `/tenant/connector-connections/${created.id}/authorize-start`, {
    token, method: 'POST', body: {},
  });
  const url = new URL(start.authorizeUrl);
  assert.equal(url.searchParams.get('client_id'), 'j5-test-client');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(url.searchParams.get('code_challenge'));
  assert.ok((url.searchParams.get('scope') ?? '').includes('ChannelMessage.Send'));
  assert.equal(url.searchParams.get('state'), start.state);
  assert.ok(url.pathname.includes('/stub-tenant-id/oauth2/v2.0/authorize'));

  const wrongState = await request(`/tenant/connector-connections/${created.id}/authorize-complete`, {
    token, method: 'POST', body: { code: 'stub-code', state: 'not-the-state' },
  });
  assert.equal(wrongState.status, 400);

  const completed = await authorize(token, created.id);
  assert.equal(completed.status, 'active');
  assert.equal(completed.subject, 'operator@stub-tenant.example');
  assert.equal(completed.credentialSet, true);
  const serialized = JSON.stringify(completed);
  assert.ok(!serialized.includes('stub-access'), 'access token must never be returned');
  assert.ok(!serialized.includes('stub-refresh'), 'refresh token must never be returned');

  const docsJson = await request('/docs-json', {});
  assert.ok(!JSON.stringify(docsJson.body).includes('stub-refresh'), 'no credential material in /docs-json');

  const client = await dbClient();
  try {
    const stored = await client.query(
      'SELECT credential_encrypted FROM connector_connections WHERE tenant_id = $1 AND id = $2',
      [admin.tenantId, created.id]);
    assert.equal(stored.rows.length, 1);
    assert.ok(stored.rows[0].credential_encrypted.startsWith('gcm1.'), 'credentials stored via the gcm1 envelope');
    assert.ok(!stored.rows[0].credential_encrypted.includes('stub-refresh'), 'no plaintext token at rest');
    const audits = await client.query(
      "SELECT action FROM tenant_audit_events WHERE tenant_id = $1 AND action LIKE 'connector.%' ORDER BY created_at",
      [admin.tenantId]);
    const actions = audits.rows.map((row) => row.action);
    assert.ok(actions.includes('connector.connection.create'), JSON.stringify(actions));
    assert.ok(actions.includes('connector.connection.update'), JSON.stringify(actions));
    assert.ok(actions.includes('connector.authorize'), JSON.stringify(actions));
  } finally { await client.end(); }

  await expectRequest(200, `/tenant/connector-connections/${created.id}`, { token, method: 'DELETE' });
  const list = await expectRequest(200, '/tenant/connector-connections', { token });
  assert.equal(list.connections.length, 0);
});

test('J5-3 consent-missing is its own category; refresh expiry is detected and visible', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');

  // (a) The provider redirects back with a consent error.
  const consentConn = await makeConnection(token, 'teams');
  await expectRequest(201, `/tenant/connector-connections/${consentConn.id}/authorize-start`, {
    token, method: 'POST', body: {},
  });
  const consentResult = await request(`/tenant/connector-connections/${consentConn.id}/authorize-complete`, {
    token, method: 'POST',
    body: { error: 'consent_required', errorDescription: 'AADSTS65001: The application has not been consented to' },
  });
  assert.equal(consentResult.status, 422, JSON.stringify(consentResult.body));
  assert.equal(consentResult.body.category, 'consent_required');
  assert.ok(String(consentResult.body.adminConsentUrl).includes('/adminconsent'));
  let list = await expectRequest(200, '/tenant/connector-connections', { token });
  let view = list.connections.find((entry) => entry.id === consentConn.id);
  assert.equal(view.status, 'error');
  assert.equal(view.lastErrorCategory, 'consent_required');

  // (b) The token endpoint itself refuses for missing consent.
  await stubMode('consent-token');
  const consentConn2 = await makeConnection(token, 'outlook');
  const start2 = await expectRequest(201, `/tenant/connector-connections/${consentConn2.id}/authorize-start`, {
    token, method: 'POST', body: {},
  });
  const consentResult2 = await request(`/tenant/connector-connections/${consentConn2.id}/authorize-complete`, {
    token, method: 'POST', body: { code: 'stub-code', state: start2.state },
  });
  assert.equal(consentResult2.status, 422, JSON.stringify(consentResult2.body));
  assert.equal(consentResult2.body.category, 'consent_required');
  await stubReset();

  // (c) A short-lived access token forces a refresh on next use; a dead
  // refresh token flips the connection to expired, visibly.
  await stubMode('token-shortlived');
  const expiring = await makeConnection(token, 'teams');
  await authorize(token, expiring.id);
  await stubMode('refresh-invalid');
  const teamsResult = await request(`/tenant/connector-connections/${expiring.id}/teams`, { token });
  assert.equal(teamsResult.status, 401, JSON.stringify(teamsResult.body));
  assert.equal(teamsResult.body.category, 'auth_expired');
  list = await expectRequest(200, '/tenant/connector-connections', { token });
  view = list.connections.find((entry) => entry.id === expiring.id);
  assert.equal(view.status, 'expired');
  assert.equal(view.lastErrorCategory, 'auth_expired');

  // Q9 (J5-2): the transition into expired lands exactly one expiry
  // notice for the administrator, its mail copy queued by default.
  const expiryNotices = async () => {
    const client = await dbClient();
    try {
      return (await client.query(
        "SELECT email_state FROM notifications WHERE tenant_id = $1 AND rule_key = 'CONNECTOR_AUTHORIZATION_EXPIRED'",
        [admin.tenantId])).rows;
    } finally { await client.end(); }
  };
  let notices = await expiryNotices();
  assert.equal(notices.length, 1, 'one expiry notice for the single admin');
  assert.equal(notices[0].email_state, 'pending', 'expiry mail is queued by default (Q9)');

  // A repeat call against the already-expired connection fails the
  // same way but is not a transition: no second notice.
  const repeat = await request(`/tenant/connector-connections/${expiring.id}/teams`, { token });
  assert.equal(repeat.status, 401, JSON.stringify(repeat.body));
  notices = await expiryNotices();
  assert.equal(notices.length, 1, 'no duplicate expiry notice without a new transition');

  // (d) With a healthy refresh path the same flow succeeds and the stub
  // saw exactly one refresh_token grant.
  await stubReset();
  await stubMode('token-shortlived');
  const refreshing = await makeConnection(token, 'teams');
  await authorize(token, refreshing.id);
  await stubMode('ok');
  const teams = await expectRequest(200, `/tenant/connector-connections/${refreshing.id}/teams`, { token });
  assert.deepEqual(teams.teams, [{ id: 'team-1', displayName: 'Stub Team' }]);
  const grants = (await stubRequests()).filter((entry) =>
    entry.path.includes('/oauth2/v2.0/token') && typeof entry.body === 'string' &&
    entry.body.includes('grant_type=refresh_token'));
  assert.equal(grants.length, 1, 'exactly one refresh grant expected');
  await stubReset();
});

test('J5-4 target enumeration stays inside the authorized account and tenant', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');
  const teams = await makeConnection(token, 'teams');
  await authorize(token, teams.id);
  const outlook = await makeConnection(token, 'outlook');
  await authorize(token, outlook.id);

  const teamList = await expectRequest(200, `/tenant/connector-connections/${teams.id}/teams`, { token });
  assert.deepEqual(teamList.teams, [{ id: 'team-1', displayName: 'Stub Team' }]);
  const channels = await expectRequest(200, `/tenant/connector-connections/${teams.id}/teams/team-1/channels`, { token });
  assert.deepEqual(channels.channels, [{ id: 'channel-1', displayName: 'General' }]);
  const calendars = await expectRequest(200, `/tenant/connector-connections/${outlook.id}/calendars`, { token });
  // Batch 12: Graph calendar objects carry `name`, not `displayName`
  // (live finding 2026-12-27 — the picker showed calendar ids). The
  // stub fixture models the real Graph shapes: cal-1 is name-only and
  // must enumerate by name, not id; cal-2 pins name winning over a
  // stray displayName; cal-3 pins the displayName fallback. The teams
  // and channels assertions above pin the reverse direction: objects
  // whose Graph name field IS displayName keep mapping from it.
  assert.deepEqual(calendars.calendars, [
    { id: 'cal-1', displayName: 'Calendar' },
    { id: 'cal-2', displayName: 'Named Wins' },
    { id: 'cal-3', displayName: 'Display Only' },
  ]);
  assert.equal((await request(`/tenant/connector-connections/${teams.id}/calendars`, { token })).status, 400);

  const other = await provision({ isAdmin: true });
  const otherToken = await login(other);
  await setGate(otherToken, 'available');
  assert.equal((await request(`/tenant/connector-connections/${teams.id}/teams`, { token: otherToken })).status, 404,
    'a connection of another tenant must not be enumerable');
});

test('J5-5 scenario execution: Teams post + Outlook event + Outlook mail; usage cap stops the next step', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');
  const teams = await makeConnection(token, 'teams');
  await authorize(token, teams.id);
  const outlook = await makeConnection(token, 'outlook');
  await authorize(token, outlook.id);

  const app = await createApp(token, 'j5-exec');
  const base = `/apps/${app.id}`;
  const write = writer(token, base);
  const title = await addField(token, app.id, 'j5_title', 'text');
  await publish(token, app.id);
  const record = await write('/records', { data: { [title.fieldId]: 'Hello J5' } });

  const grant = {
    sourceAppId: app.id, readableFieldIds: [title.fieldId], targetAppIds: [], writableFieldIds: [],
    allowedOperations: ['CONNECTOR_TEAMS_POST', 'CONNECTOR_OUTLOOK_EVENT', 'CONNECTOR_OUTLOOK_MAIL'],
  };
  const teamsAction = randomUUID();
  const eventAction = randomUUID();
  const mailAction = randomUUID();
  const rule = await makeRule(write, 'J5 notify', ruleConfig([
    { actionId: teamsAction, type: 'CONNECTOR_TEAMS_POST', connector: {
      connectionId: teams.id, teamId: 'team-1', channelId: 'channel-1', message: 'New: {{' + title.fieldId + '}}' } },
    { actionId: eventAction, type: 'CONNECTOR_OUTLOOK_EVENT', connector: {
      connectionId: outlook.id, calendarId: 'cal-1', subject: 'Event {{' + title.fieldId + '}}', body: 'Body',
      start: '2027-01-05T10:00:00', durationMinutes: 45, timeZone: 'Asia/Tokyo' } },
    { actionId: mailAction, type: 'CONNECTOR_OUTLOOK_MAIL', connector: {
      connectionId: outlook.id, toRecipients: ['someone@example.test'],
      subject: 'Mail {{' + title.fieldId + '}}', body: 'Hello' } },
  ], { group: 'j5-group' }), grant);
  const groupClient = await dbClient();
  try {
    const versions = await groupClient.query(
      'SELECT group_name FROM automation_rule_versions WHERE tenant_id = $1 AND rule_id = $2',
      [admin.tenantId, rule.id]);
    assert.equal(versions.rows[0].group_name, 'j5-group', 'the U-J-17 group label persists on the version');
  } finally { await groupClient.end(); }

  const run = await manualRun(base, token, rule.id, record.id, 'j5-run-1');
  assert.equal(run.run.status, 'SUCCEEDED', JSON.stringify(run));
  const byAction = new Map(run.actions.map((action) => [action.actionId, action]));
  assert.equal(byAction.get(teamsAction).status, 'SUCCEEDED');
  assert.match(byAction.get(teamsAction).resultRef, /^teams-message:msg-/);
  assert.equal(byAction.get(eventAction).status, 'SUCCEEDED');
  assert.match(byAction.get(eventAction).resultRef, /^calendar-event:evt-/);
  assert.equal(byAction.get(mailAction).status, 'SUCCEEDED');
  assert.match(byAction.get(mailAction).resultRef, /^mail:req-/);

  const sent = await stubRequests();
  const messagePost = sent.find((entry) => entry.path.endsWith('/channels/channel-1/messages'));
  assert.equal(messagePost.body.body.content, 'New: Hello J5');
  assert.equal(messagePost.body.body.contentType, 'text');
  const eventPost = sent.find((entry) => entry.path.endsWith('/calendars/cal-1/events'));
  assert.equal(eventPost.body.subject, 'Event Hello J5');
  assert.equal(eventPost.body.start.timeZone, 'Asia/Tokyo');
  assert.equal(new Date(eventPost.body.end.dateTime) - new Date(eventPost.body.start.dateTime), 45 * 60_000,
    'durationMinutes must drive the end when no explicit end is configured');
  const mailPost = sent.find((entry) => entry.path.endsWith('/me/sendMail'));
  assert.equal(mailPost.body.message.toRecipients[0].emailAddress.address, 'someone@example.test');
  assert.equal(mailPost.body.message.subject, 'Mail Hello J5');

  // Dry-run preview: rendered templates + connection state, and the
  // provider is never called (the stub saw no further requests).
  const requestsBefore = (await stubRequests()).length;
  const preview = await write(`/automation/rules/${rule.id}/dry-run`, { version: rule.version, recordId: record.id });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.sideEffects, false);
  const teamsPlan = preview.actionPlans.find((plan) => plan.type === 'CONNECTOR_TEAMS_POST');
  assert.equal(teamsPlan.message, 'New: Hello J5');
  assert.equal(teamsPlan.connectionStatus, 'active');
  assert.equal((await stubRequests()).length, requestsBefore, 'dry run must not call the provider');

  const usage = await expectRequest(200, '/tenant/connector-connections/usage', { token });
  assert.equal(usage.steps, 3);
  assert.equal(usage.cap, 3);
  assert.equal(usage.configured, true,
    'the test stack wires the Entra environment, so usage must report configured (J5-2)');

  // The cap is now exhausted for this tenant: the next connector step
  // fails closed with its own code and lands exactly one monthly
  // notification per administrator.
  const capped = await makeRule(write, 'J5 capped', ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_TEAMS_POST', connector: {
      connectionId: teams.id, teamId: 'team-1', channelId: 'channel-1', message: 'over the cap' } },
  ]), { ...grant, allowedOperations: ['CONNECTOR_TEAMS_POST'] });
  const cappedRun = await manualRun(base, token, capped.id, record.id, 'j5-run-cap');
  assert.equal(cappedRun.run.status, 'FAILED');
  assert.equal(cappedRun.actions[0].errorCode, 'CONNECTOR_USAGE_CAP_REACHED');
  const client = await dbClient();
  try {
    const notices = await client.query(
      "SELECT count(*)::int AS n FROM notifications WHERE tenant_id = $1 AND rule_key = 'CONNECTOR_USAGE_CAP_REACHED'",
      [admin.tenantId]);
    assert.equal(notices.rows[0].n, 1, 'one cap notification for the single admin');
  } finally { await client.end(); }
});

test('J5-6 six directed failure categories land as run errors plus notifications', async () => {
  configureRuntime();
  const cases = [
    { name: 'forbidden', mode: 'graph-403', code: 'CONNECTOR_FORBIDDEN', email: true },
    { name: 'rate_limited', mode: 'graph-429', code: 'CONNECTOR_RATE_LIMITED', email: false },
    { name: 'upstream', mode: 'graph-500', code: 'CONNECTOR_UPSTREAM_ERROR', email: false },
    { name: 'configuration', mode: 'graph-404', code: 'CONNECTOR_CONFIGURATION_ERROR', email: false },
  ];
  for (const kase of cases) {
    await stubReset();
    await stubMode(kase.mode);
    const admin = await provision({ isAdmin: true });
    const token = await login(admin);
    await setGate(token, 'available');
    const teams = await makeConnection(token, 'teams');
    await authorize(token, teams.id);
    const app = await createApp(token, `j5-fail-${kase.name}`);
    const base = `/apps/${app.id}`;
    const write = writer(token, base);
    const title = await addField(token, app.id, 'j5_title', 'text');
    await publish(token, app.id);
    const record = await write('/records', { data: { [title.fieldId]: 'x' } });
    const actionId = randomUUID();
    const rule = await makeRule(write, `J5 ${kase.name}`, ruleConfig([
      { actionId, type: 'CONNECTOR_TEAMS_POST', connector: {
        connectionId: teams.id, teamId: 'team-1', channelId: 'channel-1', message: 'boom',
        ...(kase.email ? { errorNotifyEmail: true } : {}) } },
    ]), {
      sourceAppId: app.id, readableFieldIds: [title.fieldId], targetAppIds: [], writableFieldIds: [],
      allowedOperations: ['CONNECTOR_TEAMS_POST'],
    });
    const run = await manualRun(base, token, rule.id, record.id, `j5-fail-${kase.name}`);
    assert.equal(run.run.status, 'FAILED', `${kase.name}: ${JSON.stringify(run)}`);
    assert.equal(run.actions[0].errorCode, kase.code, kase.name);
    const client = await dbClient();
    try {
      const notices = await client.query(
        "SELECT email_state FROM notifications WHERE tenant_id = $1 AND rule_key = 'CONNECTOR_ACTION_FAILED'",
        [admin.tenantId]);
      assert.equal(notices.rows.length, 1, `${kase.name}: one failure notification for the admin`);
      assert.equal(notices.rows[0].email_state, kase.email ? 'pending' : 'skipped',
        `${kase.name}: mail toggle must drive email_state`);
    } finally { await client.end(); }
  }

  // auth_expired through a run: short-lived token + dead refresh token.
  await stubReset();
  await stubMode('token-shortlived');
  const adminA = await provision({ isAdmin: true });
  const tokenA = await login(adminA);
  await setGate(tokenA, 'available');
  const teamsA = await makeConnection(tokenA, 'teams');
  await authorize(tokenA, teamsA.id);
  await stubMode('refresh-invalid');
  const appA = await createApp(tokenA, 'j5-fail-auth');
  const baseA = `/apps/${appA.id}`;
  const writeA = writer(tokenA, baseA);
  const titleA = await addField(tokenA, appA.id, 'j5_title', 'text');
  await publish(tokenA, appA.id);
  const recordA = await writeA('/records', { data: { [titleA.fieldId]: 'x' } });
  const ruleA = await makeRule(writeA, 'J5 auth', ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_TEAMS_POST', connector: {
      connectionId: teamsA.id, teamId: 'team-1', channelId: 'channel-1', message: 'boom' } },
  ]), {
    sourceAppId: appA.id, readableFieldIds: [titleA.fieldId], targetAppIds: [], writableFieldIds: [],
    allowedOperations: ['CONNECTOR_TEAMS_POST'],
  });
  const runA = await manualRun(baseA, tokenA, ruleA.id, recordA.id, 'j5-fail-auth');
  assert.equal(runA.run.status, 'FAILED');
  assert.equal(runA.actions[0].errorCode, 'CONNECTOR_AUTH_EXPIRED');
  const listA = await expectRequest(200, '/tenant/connector-connections', { token: tokenA });
  assert.equal(listA.connections.find((entry) => entry.id === teamsA.id).status, 'expired',
    'the run failure must flip the connection to expired');
  // Q9 (J5-2): the run-path flip notifies the administrator exactly
  // once, whichever of the two flip points persisted the transition.
  const expiryClient = await dbClient();
  try {
    const notices = await expiryClient.query(
      "SELECT count(*)::int AS n FROM notifications WHERE tenant_id = $1 AND rule_key = 'CONNECTOR_AUTHORIZATION_EXPIRED'",
      [adminA.tenantId]);
    assert.equal(notices.rows[0].n, 1, 'one expiry notice for the run-path flip');
  } finally { await expiryClient.end(); }

  // internal: undecryptable stored credential material.
  await stubReset();
  const adminB = await provision({ isAdmin: true });
  const tokenB = await login(adminB);
  await setGate(tokenB, 'available');
  const teamsB = await makeConnection(tokenB, 'teams');
  await authorize(tokenB, teamsB.id);
  const client = await dbClient();
  try {
    await client.query(
      "UPDATE connector_connections SET credential_encrypted = 'corrupted-not-gcm' WHERE tenant_id = $1 AND id = $2",
      [adminB.tenantId, teamsB.id]);
  } finally { await client.end(); }
  const appB = await createApp(tokenB, 'j5-fail-internal');
  const baseB = `/apps/${appB.id}`;
  const writeB = writer(tokenB, baseB);
  const titleB = await addField(tokenB, appB.id, 'j5_title', 'text');
  await publish(tokenB, appB.id);
  const recordB = await writeB('/records', { data: { [titleB.fieldId]: 'x' } });
  const ruleB = await makeRule(writeB, 'J5 internal', ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_TEAMS_POST', connector: {
      connectionId: teamsB.id, teamId: 'team-1', channelId: 'channel-1', message: 'boom' } },
  ]), {
    sourceAppId: appB.id, readableFieldIds: [titleB.fieldId], targetAppIds: [], writableFieldIds: [],
    allowedOperations: ['CONNECTOR_TEAMS_POST'],
  });
  const runB = await manualRun(baseB, tokenB, ruleB.id, recordB.id, 'j5-fail-internal');
  assert.equal(runB.run.status, 'FAILED');
  assert.equal(runB.actions[0].errorCode, 'CONNECTOR_INTERNAL');
  await stubReset();
});

test('J5-7 preflight blocks unknown and mismatched connections; config validation is strict', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');
  const outlook = await makeConnection(token, 'outlook');
  await authorize(token, outlook.id);
  const app = await createApp(token, 'j5-preflight');
  const base = `/apps/${app.id}`;
  const write = writer(token, base);
  const title = await addField(token, app.id, 'j5_title', 'text');
  await publish(token, app.id);
  const grant = {
    sourceAppId: app.id, readableFieldIds: [title.fieldId], targetAppIds: [], writableFieldIds: [],
    allowedOperations: ['CONNECTOR_TEAMS_POST'],
  };

  const ghost = await write('/automation/rules', { name: 'ghost', config: ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_TEAMS_POST', connector: {
      connectionId: randomUUID(), teamId: 'team-1', channelId: 'channel-1', message: 'x' } },
  ]) });
  await write(`/automation/rules/${ghost.rule.id}/grants`, { version: ghost.version.version, ...grant });
  const ghostPreflight = await write(`/automation/rules/${ghost.rule.id}/preflight`, { version: ghost.version.version });
  assert.equal(ghostPreflight.publishable, false);
  assert.ok(ghostPreflight.findings.some((finding) =>
    finding.code === 'CONNECTOR_CONNECTION_NOT_FOUND' && finding.severity === 'BLOCKING'));

  const mismatch = await write('/automation/rules', { name: 'mismatch', config: ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_TEAMS_POST', connector: {
      connectionId: outlook.id, teamId: 'team-1', channelId: 'channel-1', message: 'x' } },
  ]) });
  await write(`/automation/rules/${mismatch.rule.id}/grants`, { version: mismatch.version.version, ...grant });
  const mismatchPreflight = await write(`/automation/rules/${mismatch.rule.id}/preflight`, { version: mismatch.version.version });
  assert.equal(mismatchPreflight.publishable, false);
  assert.ok(mismatchPreflight.findings.some((finding) => finding.code === 'CONNECTOR_SERVICE_MISMATCH'));

  // Strict config validation: connector payload on a non-connector
  // action, missing required parts, unknown template fields.
  const bad1 = await request(`${base}/automation/rules`, { token, method: 'POST', body: {
    name: 'bad1', config: ruleConfig([
      { actionId: randomUUID(), type: 'NOTIFY',
        notify: { recipientUserIds: [admin.userId], title: 'x' },
        connector: { connectionId: outlook.id } },
    ]) } });
  assert.equal(bad1.status, 400, JSON.stringify(bad1.body));
  const bad2 = await request(`${base}/automation/rules`, { token, method: 'POST', body: {
    name: 'bad2', config: ruleConfig([
      { actionId: randomUUID(), type: 'CONNECTOR_TEAMS_POST', connector: {
        connectionId: outlook.id, channelId: 'channel-1', message: 'x' } },
    ]) } });
  assert.equal(bad2.status, 400, 'a Teams post without a team must be rejected');
  const bad3 = await request(`${base}/automation/rules`, { token, method: 'POST', body: {
    name: 'bad3', config: ruleConfig([
      { actionId: randomUUID(), type: 'CONNECTOR_TEAMS_POST', connector: {
        connectionId: outlook.id, teamId: 'team-1', channelId: 'channel-1',
        message: 'Hi {{' + randomUUID() + '}}' } },
    ]) } });
  assert.equal(bad3.status, 400, 'templates may only reference fields of the app');
});

test('J5-8 referenced connections cannot be deleted until the reference is released (J5W1-P2-1)', async () => {
  configureRuntime();
  await stubReset();
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  await setGate(token, 'available');
  const app = await createApp(token, 'j5-guard');
  const base = `/apps/${app.id}`;
  const write = writer(token, base);
  const title = await addField(token, app.id, 'j5_title', 'text');
  await publish(token, app.id);
  const grant = {
    sourceAppId: app.id, readableFieldIds: [title.fieldId], targetAppIds: [], writableFieldIds: [],
    allowedOperations: ['CONNECTOR_TEAMS_POST'],
  };
  const deleteConnection = (connectionId) =>
    request(`/tenant/connector-connections/${connectionId}`, { token, method: 'DELETE' });

  // (a) Unreferenced connection: deletable.
  const free = await makeConnection(token, 'teams');
  assert.equal((await deleteConnection(free.id)).status, 200);

  // (b) A draft version referencing the connection blocks deletion with
  // the stable code, and the connection survives.
  const guarded = await makeConnection(token, 'teams');
  await authorize(token, guarded.id);
  const draft = await write('/automation/rules', { name: 'guard draft', config: ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_TEAMS_POST', connector: {
      connectionId: guarded.id, teamId: 'team-1', channelId: 'channel-1', message: 'guard' } },
  ]) });
  let blocked = await deleteConnection(guarded.id);
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  assert.equal(blocked.body.code, 'CONNECTOR_CONNECTION_IN_USE');
  assert.deepEqual(blocked.body.referencingRuleIds, [draft.rule.id]);
  let list = await expectRequest(200, '/tenant/connector-connections', { token });
  assert.ok(list.connections.some((entry) => entry.id === guarded.id), 'blocked delete must not remove the connection');

  // (c) The current published version referencing it still blocks.
  await write(`/automation/rules/${draft.rule.id}/grants`, { version: draft.version.version, ...grant });
  const preflight = await write(`/automation/rules/${draft.rule.id}/preflight`, { version: draft.version.version });
  assert.equal(preflight.publishable, true, JSON.stringify(preflight.findings));
  await write(`/automation/rules/${draft.rule.id}/publish`, { version: draft.version.version });
  blocked = await deleteConnection(guarded.id);
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  assert.equal(blocked.body.code, 'CONNECTOR_CONNECTION_IN_USE');

  // (d) A replacement draft alone does not release the connection while
  // the current published version still references it; publishing the
  // replacement does (the superseded version is history, not a live
  // reference).
  const v2 = await write(`/automation/rules/${draft.rule.id}/draft`, { config: ruleConfig([
    { actionId: randomUUID(), type: 'NOTIFY', notify: { recipientUserIds: [admin.userId], title: 'released' } },
  ]) }, 'PUT', 200);
  blocked = await deleteConnection(guarded.id);
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  await write(`/automation/rules/${draft.rule.id}/grants`, {
    version: v2.version, ...grant, allowedOperations: ['NOTIFY'],
  });
  const preflight2 = await write(`/automation/rules/${draft.rule.id}/preflight`, { version: v2.version });
  assert.equal(preflight2.publishable, true, JSON.stringify(preflight2.findings));
  await write(`/automation/rules/${draft.rule.id}/publish`, { version: v2.version });
  assert.equal((await deleteConnection(guarded.id)).status, 200);

  // (e) Archiving the referencing rule releases the connection.
  const archivedConn = await makeConnection(token, 'outlook');
  await authorize(token, archivedConn.id);
  const rule2 = await makeRule(write, 'guard archive', ruleConfig([
    { actionId: randomUUID(), type: 'CONNECTOR_OUTLOOK_MAIL', connector: {
      connectionId: archivedConn.id, toRecipients: ['someone@example.test'], subject: 'x', body: 'y' } },
  ]), { ...grant, allowedOperations: ['CONNECTOR_OUTLOOK_MAIL'] });
  blocked = await deleteConnection(archivedConn.id);
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  assert.equal(blocked.body.code, 'CONNECTOR_CONNECTION_IN_USE');
  const archiveResult = await request(`${base}/automation/rules/${rule2.id}`, { token, method: 'DELETE' });
  assert.equal(archiveResult.status, 200, JSON.stringify(archiveResult.body));
  assert.equal((await deleteConnection(archivedConn.id)).status, 200);

  list = await expectRequest(200, '/tenant/connector-connections', { token });
  assert.equal(list.connections.length, 0);
});
