// X-W5 directed acceptance: external applications (REST + relational
// DB) with write-through semantics, the F1-F12 failure behaviors,
// U-11 private-network gating, U-12 live lookup resolution with no
// copying, the no-copy invariant, credentials never echoed, and the
// FeatureGate hiding the surface while deferred.
// Live verification uses this file's own local fake external sources:
// an in-process REST stub and a separate database on the stack's PG.
// Contract source: apps/api/src/external-apps.ts + external-transport.ts.
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const http = require('node:http');
const { Client } = require('pg');
const {
  configureRuntime, createApp, expectRequest, login, provision, publish, request,
} = require('./support.cjs');

configureRuntime();

const SECRET = 'xw5-secret-do-not-echo';

function startRestStub() {
  const state = {
    items: new Map([
      ['A1', { code: 'A1', label: 'Alpha', qty: 3 }],
      ['B2', { code: 'B2', label: 'Beta', qty: 5 }],
    ]),
    mode: 'ok',
    posts: [],
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://stub');
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      const itemMatch = url.pathname.match(/^\/items\/(.+)$/);
      if (req.method === 'GET' && url.pathname === '/items') {
        let rows = [...state.items.values()];
        const code = url.searchParams.get('code');
        if (code) rows = rows.filter((row) => row.code === code);
        const limit = Number(url.searchParams.get('limit') ?? rows.length);
        const offset = Number(url.searchParams.get('offset') ?? 0);
        send(200, { items: rows.slice(offset, offset + limit) });
        return;
      }
      if (req.method === 'GET' && itemMatch) {
        const row = state.items.get(decodeURIComponent(itemMatch[1]));
        if (row) send(200, row); else send(404, { error: 'not found' });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/items') {
        state.posts.push(body);
        if (state.mode === 'hang') {
          setTimeout(() => { state.items.set(body.code, body); send(201, body); }, 12000);
          return;
        }
        if (!body.label) { send(422, { errors: { label: 'Label is required' } }); return; }
        state.items.set(body.code, body);
        send(201, body);
        return;
      }
      if (req.method === 'PUT' && itemMatch) {
        const key = decodeURIComponent(itemMatch[1]);
        if (state.mode === 'auth') { send(401, { error: 'unauthorized' }); return; }
        if (state.mode === 'server') { send(500, { error: 'boom' }); return; }
        if (state.mode === 'gone') { send(404, { error: 'gone' }); return; }
        if (state.mode === 'conflict') { send(412, { error: 'precondition failed' }); return; }
        if (!state.items.has(key)) { send(404, { error: 'not found' }); return; }
        state.items.set(key, body);
        send(200, body);
        return;
      }
      if (req.method === 'DELETE' && itemMatch) {
        const key = decodeURIComponent(itemMatch[1]);
        if (!state.items.delete(key)) { send(404, { error: 'not found' }); return; }
        res.writeHead(204); res.end();
        return;
      }
      send(404, { error: 'unknown route' });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }));
  });
}

async function adminClient(database) {
  const url = new URL(process.env.ADMIN_DATABASE_URL);
  if (database) url.pathname = '/' + database;
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  return client;
}

let stub;
let owner;
let token;
let restConnection;
let restApp;
let dbConnection;
let dbApp;

before(async () => {
  stub = await startRestStub();
  owner = await provision({ isAdmin: true });
  token = await login(owner);
});

after(async () => {
  stub.server.closeAllConnections?.();
  stub.server.close();
  const client = await adminClient();
  await client.query('DROP DATABASE IF EXISTS xw5_external WITH (FORCE)');
  await client.query('DROP ROLE IF EXISTS xw5_ext');
  await client.end();
});

async function enableGate() {
  await expectRequest(200, '/tenant/feature-gates/xw5-external-apps', {
    token, method: 'PUT', body: { state: 'available' },
  });
}

function fieldsByCode(app) {
  return Object.fromEntries(app.fields.map((field) => [field.code, field.fieldId]));
}

test('X-W5 gate: the surface is hidden while the feature gate is deferred', async () => {
  const other = await provision({ isAdmin: true });
  const otherToken = await login(other);
  const hidden = await request('/tenant/external-connections', { token: otherToken });
  assert.equal(hidden.status, 404, 'deferred gate hides the surface: ' + JSON.stringify(hidden.body));
  await enableGate();
  const visible = await request('/tenant/external-connections', { token });
  assert.equal(visible.status, 200);
});

test('X-W5 admin ACL: connection administration is tenant-admin only', async () => {
  const member = await provision({ tenantId: owner.tenantId });
  const memberToken = await login(member);
  const forbidden = await request('/tenant/external-connections', { token: memberToken });
  assert.equal(forbidden.status, 403, JSON.stringify(forbidden.body));
});

test('X-W5 REST: connection, definition, verification, credential secrecy', async () => {
  const noAck = await request('/tenant/external-connections', {
    token, method: 'POST',
    body: {
      name: 'NoAck', kind: 'rest',
      config: { baseUrl: `http://127.0.0.1:${stub.port}`, authType: 'none' },
    },
  });
  assert.equal(noAck.status, 400, 'the W2 caveat must be acknowledged: ' + JSON.stringify(noAck.body));

  restConnection = await expectRequest(201, '/tenant/external-connections', {
    token, method: 'POST',
    body: {
      name: 'Stub REST', kind: 'rest',
      config: { baseUrl: `http://127.0.0.1:${stub.port}`, authType: 'bearer' },
      credential: SECRET, caveatAcknowledged: true,
    },
  });
  assert.equal(restConnection.credentialSet, true);
  assert.ok(!JSON.stringify(restConnection).includes(SECRET), 'credential never echoes');

  const tested = await expectRequest(200, `/tenant/external-connections/${restConnection.id}/test`, {
    token, method: 'POST', body: {},
  });
  assert.equal(tested.ok, true, JSON.stringify(tested));
  assert.equal(tested.ddlWarning, false);

  restApp = await expectRequest(201, '/tenant/external-apps', {
    token, method: 'POST',
    body: {
      connectionId: restConnection.id, code: 'xw5-stub-items', name: 'Stub Items',
      entity: {
        kind: 'rest', resourcePath: 'items',
        operations: {
          list: 'items', get: 'items/{key}', create: 'items',
          update: 'items/{key}', delete: 'items/{key}',
        },
        listShape: 'items',
        paging: { type: 'offset_limit', offsetParam: 'offset', limitParam: 'limit' },
        listParams: { code: 'code' },
      },
      primaryKeyExternal: 'code',
      fields: [
        { externalName: 'code', code: 'code', name: 'Code', type: 'text', required: true },
        { externalName: 'label', code: 'label', name: 'Label', type: 'text' },
        { externalName: 'qty', code: 'qty', name: 'Qty', type: 'number' },
      ],
    },
  });
  assert.equal(restApp.validated, false);
  assert.equal(restApp.conflictUndetectable, true, 'no conflict detection declared (W3 surface)');
  const verified = await expectRequest(200, `/tenant/external-apps/${restApp.appId}/verify`, {
    token, method: 'POST', body: {},
  });
  assert.equal(verified.validated, true, JSON.stringify(verified));
  assert.ok(verified.sampledRows >= 2);
  // Connections start disabled; the gateway refuses them until enabled.
  await expectRequest(200, `/tenant/external-connections/${restConnection.id}`, {
    token, method: 'PUT', body: { enabled: true },
  });
});

test('X-W5 REST: write-through CRUD lands on the external side only', async () => {
  const fields = fieldsByCode(restApp);
  const base = `/tenant/external-apps/${restApp.appId}/records`;
  const page = await expectRequest(200, base + '?limit=10', { token });
  assert.deepEqual(page.items.map((item) => item.id).sort(), ['A1', 'B2']);
  assert.ok(page.caveat && typeof page.caveat.ja === 'string', 'the W1 caveat rides the records surface');
  const a1 = page.items.find((item) => item.id === 'A1');
  assert.equal(a1.data[fields.label], 'Alpha');
  assert.equal(a1.data[fields.qty], '3');

  const created = await expectRequest(201, base, {
    token, method: 'POST', body: { data: { [fields.code]: 'C3', [fields.label]: 'Gamma', [fields.qty]: '9' } },
  });
  assert.equal(created.id, 'C3');
  assert.ok(stub.state.items.has('C3'), 'the write landed on the external stub');
  assert.equal(stub.state.items.get('C3').label, 'Gamma');

  const updated = await expectRequest(200, base + '/C3', {
    token, method: 'PUT', body: { data: { [fields.label]: 'Gamma II' } },
  });
  assert.equal(updated.data[fields.label], 'Gamma II');
  assert.equal(stub.state.items.get('C3').label, 'Gamma II');

  const removed = await expectRequest(200, base + '/C3', { token, method: 'DELETE' });
  assert.equal(removed.deleted, true);
  assert.ok(!stub.state.items.has('C3'), 'the delete landed on the external stub');

  const batch = await expectRequest(201, base + '/batch', {
    token, method: 'POST',
    body: {
      items: [
        { data: { [fields.code]: 'D4', [fields.label]: 'Delta' } },
        { data: { [fields.code]: 'E5' } },
      ],
    },
  });
  assert.equal(batch.results[0].ok, true, JSON.stringify(batch));
  assert.equal(batch.results[0].id, 'D4');
  assert.equal(batch.results[1].ok, false, 'F12: the invalid row fails per-row');
  assert.equal(batch.results[1].category, 'validation');
  assert.ok(stub.state.items.has('D4') && !stub.state.items.has('E5'));
});

test('X-W5 REST failures: F1 unreachable, F2 uncertain, F7 gone, F8 conflict, F5 validation', async () => {
  const fields = fieldsByCode(restApp);
  const base = `/tenant/external-apps/${restApp.appId}/records`;

  const dead = await expectRequest(201, '/tenant/external-connections', {
    token, method: 'POST',
    body: {
      name: 'Dead', kind: 'rest', caveatAcknowledged: true,
      config: { baseUrl: 'http://127.0.0.1:9', authType: 'none' },
    },
  });
  const deadTest = await expectRequest(200, `/tenant/external-connections/${dead.id}/test`, {
    token, method: 'POST', body: {},
  });
  assert.equal(deadTest.ok, false);
  assert.equal(deadTest.category, 'unreachable', JSON.stringify(deadTest));

  stub.state.mode = 'hang';
  // The shared test client caps fetches at 10s, exactly the API's own
  // external-call timeout; this one call needs a longer leash.
  const hungResponse = await fetch(process.env.TEST_API_URL + base, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ data: { [fields.code]: 'H9', [fields.label]: 'Hang' } }),
    signal: AbortSignal.timeout(30000),
  });
  const hung = { status: hungResponse.status, body: await hungResponse.json() };
  assert.equal(hung.status, 502, JSON.stringify(hung.body));
  assert.equal(hung.body.category, 'uncertain', 'F2: a timed-out write reports an unknown outcome');
  stub.state.mode = 'ok';

  stub.state.mode = 'gone';
  const gone = await request(base + '/A1', {
    token, method: 'PUT', body: { data: { [fields.label]: 'X' } },
  });
  assert.equal(gone.status, 404, 'F7: ' + JSON.stringify(gone.body));
  assert.equal(gone.body.category, 'gone');
  stub.state.mode = 'conflict';
  const conflict = await request(base + '/A1', {
    token, method: 'PUT', body: { data: { [fields.label]: 'X' } },
  });
  assert.equal(conflict.status, 409, 'F8: ' + JSON.stringify(conflict.body));
  assert.equal(conflict.body.category, 'conflict');
  stub.state.mode = 'ok';

  const invalid = await request(base, {
    token, method: 'POST', body: { data: { [fields.code]: 'V1' } },
  });
  assert.equal(invalid.status, 422, 'F5: ' + JSON.stringify(invalid.body));
  assert.equal(invalid.body.category, 'validation');

  stub.state.mode = 'auth';
  const authFail = await request(base + '/A1', {
    token, method: 'PUT', body: { data: { [fields.label]: 'X' } },
  });
  assert.equal(authFail.status, 502, 'F3: ' + JSON.stringify(authFail.body));
  assert.equal(authFail.body.category, 'auth');
  stub.state.mode = 'server';
  const serverFail = await request(base + '/A1', {
    token, method: 'PUT', body: { data: { [fields.label]: 'X' } },
  });
  assert.equal(serverFail.status, 502, 'F6: ' + JSON.stringify(serverFail.body));
  assert.equal(serverFail.body.category, 'server');
  stub.state.mode = 'ok';

  // F9: a row whose value cannot convert is shown as an error row; the
  // other rows still display.
  stub.state.items.set('BAD', { code: 'BAD', label: 'Broken', qty: 'not-a-number' });
  const mixed = await expectRequest(200, base + '?limit=50', { token });
  const badRow = mixed.items.find((item) => item.id === 'BAD');
  assert.ok(badRow, 'the broken row is present');
  assert.equal(badRow.rowError?.fieldCode, 'qty', JSON.stringify(badRow));
  assert.ok(mixed.items.some((item) => item.id === 'A1' && !item.rowError), 'healthy rows are unaffected');
  stub.state.items.delete('BAD');

  // F11/F12 audit: the failed writes are in the tenant audit log.
  const audit = await expectRequest(200, '/tenant/audit-events?action=external-app.write-failed', { token });
  const events = audit.events ?? audit.items ?? [];
  assert.ok(events.length >= 1, 'write failures are audited: ' + JSON.stringify(audit).slice(0, 200));
});

test('X-W5 DB: U-11 private-network gate, DDL warning, write-through CRUD', async () => {
  const setup = await adminClient();
  await setup.query('DROP DATABASE IF EXISTS xw5_external WITH (FORCE)');
  await setup.query('DROP ROLE IF EXISTS xw5_ext');
  await setup.query("CREATE ROLE xw5_ext LOGIN PASSWORD 'xw5-ext-pass'");
  await setup.query('CREATE DATABASE xw5_external OWNER xw5_ext');
  await setup.end();
  // The table is created BY the external account itself (a table made
  // by the superuser would not be readable by xw5_ext at all).
  const extUrl = new URL(process.env.ADMIN_DATABASE_URL);
  extUrl.pathname = '/xw5_external';
  extUrl.username = 'xw5_ext';
  extUrl.password = 'xw5-ext-pass';
  const ext = new Client({ connectionString: extUrl.toString() });
  await ext.connect();
  await ext.query('CREATE TABLE widgets (code text PRIMARY KEY, label text, qty numeric(12,2), made_on date, active boolean)');
  await ext.query("INSERT INTO widgets VALUES ('D1','Delta',2.5,'2026-01-15',true),('D2','Echo',7,'2026-02-20',false)");
  await ext.end();

  const port = Number(new URL(process.env.ADMIN_DATABASE_URL).port);
  const dbConfig = {
    engine: 'postgresql', host: '127.0.0.1', port, database: 'xw5_external',
    authUser: 'xw5_ext', tlsMode: 'disable',
  };
  dbConnection = await expectRequest(201, '/tenant/external-connections', {
    token, method: 'POST',
    body: {
      name: 'Local PG', kind: 'relational_db', config: dbConfig,
      credential: 'xw5-ext-pass', caveatAcknowledged: true,
    },
  });
  assert.equal(dbConnection.allowPrivateNetwork, false);
  assert.equal(dbConnection.tlsWarning, true, 'tlsMode disable surfaces the TLS warning');

  const blocked = await expectRequest(200, `/tenant/external-connections/${dbConnection.id}/test`, {
    token, method: 'POST', body: {},
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.category, 'definition',
    'U-11: a loopback DB target is refused without the per-connection flag: ' + JSON.stringify(blocked));

  const noAck = await request(`/tenant/external-connections/${dbConnection.id}`, {
    token, method: 'PUT', body: { allowPrivateNetwork: true },
  });
  assert.equal(noAck.status, 400, 'enabling the flag requires the W2 acknowledgement');

  await expectRequest(200, `/tenant/external-connections/${dbConnection.id}`, {
    token, method: 'PUT', body: { allowPrivateNetwork: true, caveatAcknowledged: true, enabled: true },
  });
  const allowed = await expectRequest(200, `/tenant/external-connections/${dbConnection.id}/test`, {
    token, method: 'POST', body: {},
  });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.ddlWarning, true, 'the owner account can DDL: the W3-style warning is surfaced');

  dbApp = await expectRequest(201, '/tenant/external-apps', {
    token, method: 'POST',
    body: {
      connectionId: dbConnection.id, code: 'xw5-widgets', name: 'Widgets',
      entity: { kind: 'relational_db', table: 'widgets', readOnly: false },
      primaryKeyExternal: 'code',
      fields: [
        { externalName: 'code', code: 'code', name: 'Code', type: 'text', required: true },
        { externalName: 'label', code: 'label', name: 'Label', type: 'text' },
        { externalName: 'qty', code: 'qty', name: 'Qty', type: 'number' },
        { externalName: 'made_on', code: 'made_on', name: 'MadeOn', type: 'date' },
        { externalName: 'active', code: 'active', name: 'Active', type: 'boolean' },
      ],
    },
  });
  const verified = await expectRequest(200, `/tenant/external-apps/${dbApp.appId}/verify`, {
    token, method: 'POST', body: {},
  });
  assert.equal(verified.validated, true, JSON.stringify(verified));

  const fields = fieldsByCode(dbApp);
  const base = `/tenant/external-apps/${dbApp.appId}/records`;
  const page = await expectRequest(200, base + '?limit=10', { token });
  assert.deepEqual(page.items.map((item) => item.id).sort(), ['D1', 'D2']);
  const d1 = page.items.find((item) => item.id === 'D1');
  assert.equal(d1.data[fields.qty], '2.5');
  assert.equal(d1.data[fields.made_on], '2026-01-15');
  assert.equal(d1.data[fields.active], 'true');

  await expectRequest(201, base, {
    token, method: 'POST',
    body: { data: { [fields.code]: 'D3', [fields.label]: 'Foxtrot', [fields.qty]: '1.25', [fields.active]: 'false' } },
  });
  const check = await adminClient('xw5_external');
  try {
    const rows = await check.query("SELECT label, qty::text AS qty FROM widgets WHERE code = 'D3'");
    assert.equal(rows.rows[0].label, 'Foxtrot');
    assert.equal(rows.rows[0].qty, '1.25');
  } finally {
    await check.end().catch(() => undefined);
  }

  const injection = await request(base + '/' + encodeURIComponent("x' OR '1'='1"), { token });
  assert.equal(injection.status, 404, 'values are bound parameters, never interpolated');

  const removed = await expectRequest(200, base + '/D3', { token, method: 'DELETE' });
  assert.equal(removed.deleted, true);
});

test('X-W5 views (XW5-P2-1): views are read-only by object type, declared or not', async () => {
  // External side: a base table, a simple (auto-updatable) view over
  // it and an aggregate (non-updatable) view, all created by the
  // external account itself so the connection role can read them.
  const extUrl = new URL(process.env.ADMIN_DATABASE_URL);
  extUrl.pathname = '/xw5_external';
  extUrl.username = 'xw5_ext';
  extUrl.password = 'xw5-ext-pass';
  const ext = new Client({ connectionString: extUrl.toString() });
  await ext.connect();
  await ext.query('DROP VIEW IF EXISTS view_agg');
  await ext.query('DROP VIEW IF EXISTS view_simple');
  await ext.query('DROP TABLE IF EXISTS view_base');
  await ext.query('CREATE TABLE view_base (code text PRIMARY KEY, label text, qty numeric(12,2))');
  await ext.query("INSERT INTO view_base VALUES ('V1','Violet',1.5),('V2','Vanilla',2.5)");
  await ext.query('CREATE VIEW view_simple AS SELECT * FROM view_base');
  await ext.query('CREATE VIEW view_agg AS SELECT label, count(*)::int AS n FROM view_base GROUP BY label');
  await ext.end();

  // Bound WITHOUT declaring readOnly: definition-time detection must
  // force it for a view, and the application view must show it.
  const viewApp = await expectRequest(201, '/tenant/external-apps', {
    token, method: 'POST',
    body: {
      connectionId: dbConnection.id, code: 'xw5-view-simple', name: 'Simple View',
      entity: { kind: 'relational_db', table: 'view_simple' },
      primaryKeyExternal: 'code',
      fields: [
        { externalName: 'code', code: 'code', name: 'Code', type: 'text', required: true },
        { externalName: 'label', code: 'label', name: 'Label', type: 'text' },
        { externalName: 'qty', code: 'qty', name: 'Qty', type: 'number' },
      ],
    },
  });
  assert.equal(viewApp.entity.readOnly, true,
    'a view binding is forced read-only at definition time: ' + JSON.stringify(viewApp.entity));
  const verifiedView = await expectRequest(200, `/tenant/external-apps/${viewApp.appId}/verify`, {
    token, method: 'POST', body: {},
  });
  assert.equal(verifiedView.validated, true, JSON.stringify(verifiedView));

  const fields = fieldsByCode(viewApp);
  const base = `/tenant/external-apps/${viewApp.appId}/records`;
  const page = await expectRequest(200, base + '?limit=10', { token });
  assert.deepEqual(page.items.map((item) => item.id).sort(), ['V1', 'V2'], 'reads through a view work');

  for (const attempt of [
    () => request(base, { token, method: 'POST', body: { data: { [fields.code]: 'V3', [fields.label]: 'Nope' } } }),
    () => request(base + '/V1', { token, method: 'PUT', body: { data: { [fields.label]: 'Nope' } } }),
    () => request(base + '/V1', { token, method: 'DELETE' }),
  ]) {
    const refused = await attempt();
    assert.equal(refused.status, 400, 'view writes are refused: ' + JSON.stringify(refused.body));
    assert.equal(refused.body.category, 'unsupported');
  }
  const checkBase = await adminClient('xw5_external');
  try {
    const rows = await checkBase.query('SELECT count(*)::int AS n FROM view_base');
    assert.equal(rows.rows[0].n, 2, 'no write reached the base table through the view');
  } finally {
    await checkBase.end().catch(() => undefined);
  }

  // Legacy definitions: a stored readOnly=false on the same view (as
  // stored before XW5-P2-1) must still be refused at the write path,
  // which keys on the object type, not the stored flag.
  const suzu = await adminClient();
  try {
    await suzu.query(
      `UPDATE external_apps SET entity = entity || '{"readOnly": false}'::jsonb WHERE app_id = $1`,
      [viewApp.appId]);
  } finally {
    await suzu.end().catch(() => undefined);
  }
  const legacy = await request(base, {
    token, method: 'POST', body: { data: { [fields.code]: 'V4', [fields.label]: 'Legacy' } },
  });
  assert.equal(legacy.status, 400,
    'legacy readOnly=false on a view is still refused: ' + JSON.stringify(legacy.body));
  assert.equal(legacy.body.category, 'unsupported');

  // A non-updatable (aggregate) view: forced read-only as well, and
  // its rows still read back.
  const aggApp = await expectRequest(201, '/tenant/external-apps', {
    token, method: 'POST',
    body: {
      connectionId: dbConnection.id, code: 'xw5-view-agg', name: 'Aggregate View',
      entity: { kind: 'relational_db', table: 'view_agg' },
      primaryKeyExternal: 'label',
      fields: [
        { externalName: 'label', code: 'label', name: 'Label', type: 'text', required: true },
        { externalName: 'n', code: 'n', name: 'Count', type: 'number' },
      ],
    },
  });
  assert.equal(aggApp.entity.readOnly, true,
    'an aggregate view binding is forced read-only too: ' + JSON.stringify(aggApp.entity));
  const verifiedAgg = await expectRequest(200, `/tenant/external-apps/${aggApp.appId}/verify`, {
    token, method: 'POST', body: {},
  });
  assert.equal(verifiedAgg.validated, true, JSON.stringify(verifiedAgg));
  const aggFields = fieldsByCode(aggApp);
  const aggPage = await expectRequest(200, `/tenant/external-apps/${aggApp.appId}/records?limit=10`, { token });
  assert.equal(aggPage.items.length, 2, 'aggregate view rows read back');
  const aggWrite = await request(`/tenant/external-apps/${aggApp.appId}/records`, {
    token, method: 'POST', body: { data: { [aggFields.label]: 'Nope', [aggFields.n]: '1' } },
  });
  assert.equal(aggWrite.status, 400);
  assert.equal(aggWrite.body.category, 'unsupported');

  // Regression: retargeting the same app at the base TABLE through an
  // entity update does not force readOnly, and writes flow again.
  const retargeted = await expectRequest(200, `/tenant/external-apps/${viewApp.appId}`, {
    token, method: 'PUT',
    body: { entity: { kind: 'relational_db', table: 'view_base' } },
  });
  assert.equal(retargeted.entity.readOnly, false, 'a table binding is not forced read-only');
  const reverified = await expectRequest(200, `/tenant/external-apps/${viewApp.appId}/verify`, {
    token, method: 'POST', body: {},
  });
  assert.equal(reverified.validated, true, JSON.stringify(reverified));
  const created = await expectRequest(201, base, {
    token, method: 'POST',
    body: { data: { [fields.code]: 'V9', [fields.label]: 'TableWrite', [fields.qty]: '3' } },
  });
  assert.equal(created.id, 'V9');
  const removed = await expectRequest(200, base + '/V9', { token, method: 'DELETE' });
  assert.equal(removed.deleted, true);
});

test('X-W5: disabling a connection blocks its apps; internal routes refuse external apps', async () => {
  await expectRequest(200, `/tenant/external-connections/${restConnection.id}`, {
    token, method: 'PUT', body: { enabled: false },
  });
  const blocked = await request(`/tenant/external-apps/${restApp.appId}/records`, { token });
  assert.equal(blocked.status, 503, 'disabled connection blocks reads: ' + JSON.stringify(blocked.body));
  assert.equal(blocked.body.category, 'disabled');
  await expectRequest(200, `/tenant/external-connections/${restConnection.id}`, {
    token, method: 'PUT', body: { enabled: true },
  });

  const refused = await request(`/apps/${restApp.appId}/records`, {
    token, method: 'POST', body: { data: {} },
  });
  assert.equal(refused.status, 400, 'an internal create must never persist a copy: ' + JSON.stringify(refused.body));
});

test('X-W5 U-12: lookup to an external app resolves live and copies nothing', async () => {
  const extFields = fieldsByCode(restApp);
  const app = await createApp(token, 'xw5-lookup-host');
  const base = '/apps/' + app.id;
  const field = (body) => expectRequest(201, base + '/fields', { token, method: 'POST', body });
  const local = await field({ code: 'local', name: 'Local', type: 'text' });
  const copy = await field({ code: 'copy', name: 'Copy', type: 'text' });
  const lookup = await field({
    code: 'lookup', name: 'Lookup', type: 'lookup',
    lookup: {
      appId: restApp.appId, keyFieldId: extFields.code, localKeyFieldId: local.fieldId,
      copies: [{ sourceFieldId: extFields.label, targetFieldId: copy.fieldId }],
    },
  });
  await publish(token, app.id);

  const bad = await request(base + '/records', {
    token, method: 'POST', body: { data: { [local.fieldId]: 'NOPE' } },
  });
  assert.equal(bad.status, 400, 'a key that does not resolve live is refused');

  const created = await expectRequest(201, base + '/records', {
    token, method: 'POST', body: { data: { [local.fieldId]: 'A1' } },
  });
  assert.equal(created.data[copy.fieldId], undefined, 'U-12: nothing is copied into the record');
  const reread = await expectRequest(200, base + '/records/' + created.id, { token });
  assert.equal(reread.data[copy.fieldId], undefined, 'U-12: the stored record holds no snapshot');

  const preview = await expectRequest(201, base + '/records/lookup-preview', {
    token, method: 'POST',
    body: { fieldId: lookup.fieldId, key: 'A1' },
  });
  const change = preview.changes.find((entry) => entry.fieldId === copy.fieldId);
  assert.equal(change?.incoming, 'Alpha', 'the preview resolves live: ' + JSON.stringify(preview));

  // The refresh preview also resolves live; applying it is refused
  // (U-12: external values are never copied into a record).
  const refreshPreview = await expectRequest(200,
    base + '/records/' + created.id + '/lookups/' + lookup.fieldId + '/refresh', { token });
  assert.ok(refreshPreview.changes.length > 0, JSON.stringify(refreshPreview));
  const refreshApply = await request(
    base + '/records/' + created.id + '/lookups/' + lookup.fieldId + '/refresh', {
      token, method: 'POST', body: { revision: reread.revision, confirmation: refreshPreview.confirmation },
    });
  assert.equal(refreshApply.status, 400, 'refresh-apply from an external source is refused: ' + JSON.stringify(refreshApply.body));
  assert.ok(JSON.stringify(refreshApply.body).includes('resolved live'));
});

test('X-W5 invariant: no external content in records, references or the search index', async () => {
  const client = await adminClient();
  try {
  const appIds = [restApp.appId, dbApp.appId];
  const records = await client.query('SELECT count(*)::int AS n FROM records WHERE app_id = ANY($1)', [appIds]);
  assert.equal(records.rows[0].n, 0, 'no copies in the records table');
  const search = await client.query('SELECT count(*)::int AS n FROM record_search_values WHERE app_id = ANY($1)', [appIds]);
  assert.equal(search.rows[0].n, 0, 'external data never enters the search index');
  const refs = await client.query('SELECT count(*)::int AS n FROM record_references WHERE target_app_id = ANY($1)', [appIds]);
  assert.equal(refs.rows[0].n, 0, 'no reference rows point at external apps (U-12)');
  } finally {
    await client.end().catch(() => undefined);
  }
});
