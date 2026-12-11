// B2-E X-W7: SIEM integration -- destinations, event model, fan-out,
// HEC/Sentinel/HTTPS delivery contracts, Pull API, redaction, SSRF.
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { configureRuntime, expectRequest, login, provision, request } = require('./support.cjs');
const { processSiem, resetSiemRateWindows } = require('../../../apps/api/dist/siem-worker.js');
const { toSiemEvent, matchesFilter, redactDetail } = require('../../../apps/api/dist/siem-events.js');
const { webhookSignature } = require('../../../apps/api/dist/automation-webhook.js');

configureRuntime();

async function db(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function seedAudit(tenantId, actorId, action, detail = {}, ageSeconds = 120) {
  const id = randomUUID();
  await db((client) => client.query(
    `INSERT INTO tenant_audit_events (tenant_id, id, actor_id, action, target_type, target_id, detail, created_at)
     VALUES ($1, $2, $3, $4, 'app', $5, $6::jsonb, now() - make_interval(secs => $7))`,
    [tenantId, id, actorId, action, randomUUID(), JSON.stringify(detail), ageSeconds]));
  return id;
}

// A contract-faithful fake Splunk HEC: event endpoint + ack endpoint,
// driven over plain HTTP by the injected transport (the production
// transport is HTTPS + pinned IP; the adapter contract under test is
// the payload / header / response handling).
function fakeHec() {
  const state = { mode: 'success', received: [], ackRequests: [], nextAckId: 41, eventRequests: 0 };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/services/collector/event') {
        state.eventRequests++;
        if (state.mode === 'http500') { res.writeHead(500); res.end('server error'); return; }
        if (state.mode === 'hecCode4') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ text: 'Invalid token', code: 4 }));
          return;
        }
        if (req.headers.authorization !== 'Splunk hec-test-token') {
          res.writeHead(401); res.end('unauthorized'); return;
        }
        for (const line of body.split('\n').filter(Boolean)) state.received.push(JSON.parse(line));
        const ackId = state.nextAckId++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: 'Success', code: 0, ackId }));
        return;
      }
      if (req.url === '/services/collector/ack') {
        // Real Splunk contract: the channel rides the header (missing
        // channel -> code 10) and the body is a flat ack-id array
        // (anything else -> code 6).
        if (!req.headers['x-splunk-request-channel']) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ text: 'Data channel is missing', code: 10 }));
          return;
        }
        const parsed = JSON.parse(body);
        state.ackRequests.push(parsed);
        if (!Array.isArray(parsed.acks)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ text: 'Invalid data format', code: 6 }));
          return;
        }
        const acks = {};
        for (const id of parsed.acks) acks[id] = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ acks }));
        return;
      }
      res.writeHead(404); res.end();
    });
  });
  return { state, server };
}

// Injected transport: ignores the pinned IP (the SSRF gate already ran
// against the injected resolver) and dials the local fake over HTTP.
function localTransport(port) {
  return async ({ url, headers, body }) => {
    const response = await fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
      method: 'POST', headers, body,
    });
    return {
      type: 'response', status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      bodyText: await response.text(),
    };
  };
}

const publicResolver = async () => ['93.184.216.34'];

function workerDeps(overrides = {}) {
  return {
    transport: overrides.transport,
    resolver: overrides.resolver ?? publicResolver,
    tokenProvider: overrides.tokenProvider ?? (async () => 'fake-entra-token'),
    now: () => new Date(),
    random: () => 0,
    maxAttempts: overrides.maxAttempts ?? 6,
  };
}

async function deliveriesFor(tenantId, destinationId) {
  return db(async (client) => {
    const rows = await client.query(
      'SELECT event_id, status, attempts, last_error, payload FROM siem_deliveries WHERE tenant_id = $1 AND destination_id = $2 ORDER BY event_created_at',
      [tenantId, destinationId]);
    return rows.rows;
  });
}

test('B2-E W7-01 destinations: admin CRUD, secret hygiene, endpoint gates', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);

  const created = await expectRequest(201, '/api/v1/siem/destinations', {
    method: 'POST', token,
    body: {
      name: 'Splunk prod', kind: 'splunk_hec', endpointUrl: 'https://splunk.example.test:8088',
      secret: 'hec-test-token', config: { ackEnabled: true },
    },
  });
  const destination = created.destination;
  assert.equal(destination.secretSet, true);
  assert.ok(!JSON.stringify(created).includes('hec-test-token'), 'the secret is never read back');
  assert.ok(!JSON.stringify(created).toLowerCase().includes('ciphertext'), 'no ciphertext field leaks');
  assert.equal(typeof destination.config.ackChannel, 'string', 'an ack channel is provisioned');

  // A pasted full HEC event URL folds back to the collector base.
  const pasted = await expectRequest(201, '/api/v1/siem/destinations', {
    method: 'POST', token,
    body: { name: 'pasted', kind: 'splunk_hec', endpointUrl: 'https://splunk2.example.test:8088/services/collector/event' },
  });
  assert.equal(pasted.destination.endpointUrl, 'https://splunk2.example.test:8088');

  // Structural SSRF gate at the admin boundary.
  const privateAttempt = await request('/api/v1/siem/destinations', {
    method: 'POST', token,
    body: { name: 'bad', kind: 'https_json', endpointUrl: 'https://127.0.0.1:9000/hook' },
  });
  assert.equal(privateAttempt.status, 403);
  assert.equal(privateAttempt.body.code, 'WEBHOOK_URL_PRIVATE_IP');
  const httpAttempt = await request('/api/v1/siem/destinations', {
    method: 'POST', token,
    body: { name: 'bad2', kind: 'https_json', endpointUrl: 'http://hooks.example.test/hook' },
  });
  assert.equal(httpAttempt.status, 403);

  // Sentinel must name a real Data Collection Endpoint host.
  const badDce = await request('/api/v1/siem/destinations', {
    method: 'POST', token,
    body: { name: 'bad3', kind: 'sentinel_logs', endpointUrl: 'https://example.test' },
  });
  assert.equal(badDce.status, 403);
  assert.equal(badDce.body.code, 'SIEM_DCE_URL_INVALID');
  const goodDce = await expectRequest(201, '/api/v1/siem/destinations', {
    method: 'POST', token,
    body: {
      name: 'Sentinel', kind: 'sentinel_logs',
      endpointUrl: 'https://dce01.eastus.ingest.monitor.azure.com',
      secret: 'entra-client-secret',
      config: { entraTenantId: 't', clientId: 'c', dcrImmutableId: 'dcr-1', streamName: 'Custom-SuzuBaseAudit_CL' },
    },
  });
  assert.equal(goodDce.destination.kind, 'sentinel_logs');

  // Non-admin is refused; patch + delete work.
  const member = await provision({ tenantId: owner.tenantId, isAdmin: false });
  const memberToken = await login(member);
  const denied = await request('/api/v1/siem/destinations', { method: 'POST', token: memberToken, body: { name: 'x', kind: 'https_json', endpointUrl: 'https://hooks.example.test/x' } });
  assert.equal(denied.status, 403);
  const patched = await expectRequest(200, `/api/v1/siem/destinations/${destination.id}`, {
    method: 'PATCH', token, body: { enabled: false },
  });
  assert.equal(patched.destination.enabled, false);
  await expectRequest(200, `/api/v1/siem/destinations/${destination.id}`, { method: 'DELETE', token });
  const list = await expectRequest(200, '/api/v1/siem/destinations', { token });
  assert.deepEqual(list.destinations.map((entry) => entry.name), ['pasted', 'Sentinel']);
});

test('B2-E W7-02 event model: derivation, filter axes, redaction invariants', () => {
  const base = {
    id: randomUUID(), tenantId: randomUUID(), actorId: randomUUID(),
    action: 'oauth.client.created', targetType: 'oauth-client', targetId: 'abc',
    detail: {
      password: 'p@ss', nested: { client_secret: 'shh', note: 'ok' },
      email: 'alice@example.test', ipAddress: '203.0.113.7', requestId: 'req-1',
      leaked: 'sb1_' + 'A'.repeat(43),
    },
    createdAt: new Date().toISOString(),
  };
  const event = toSiemEvent(base, 'Alice Liddell', { email: 'mask', displayName: 'keep', ip: 'mask' });
  assert.equal(event.module, 'oauth');
  assert.equal(event.severity, 'critical', 'token issuance is critical');
  assert.equal(event.result, 'success');
  assert.equal(event.correlation_id, 'req-1');
  assert.equal(event.detail.password, undefined, 'secret keys never leave');
  assert.equal(event.detail.nested.client_secret, undefined);
  assert.equal(event.detail.nested.note, 'ok');
  assert.equal(event.detail.leaked, undefined, 'token-shaped values never leave');
  assert.equal(event.detail.email, 'a***@example.test');
  assert.equal(event.detail.ipAddress, '203.0.*.*');
  assert.equal(event.actor_name, 'Alice Liddell');

  const failed = toSiemEvent({ ...base, action: 'member.login', detail: { result: 'failure' } }, null,
    { email: 'keep', displayName: 'keep', ip: 'keep' });
  assert.equal(failed.result, 'failure');
  assert.equal(failed.source_category, 'session');

  assert.equal(matchesFilter(event, {}), true);
  assert.equal(matchesFilter(event, { modules: ['oauth'] }), true);
  assert.equal(matchesFilter(event, { modules: ['scim'] }), false);
  assert.equal(matchesFilter(event, { actions: ['oauth.client'] }), true, 'dotted prefix matches');
  assert.equal(matchesFilter(event, { severities: ['low'] }), false);
  assert.equal(matchesFilter(event, { targetTypes: ['oauth-client'] }), true);

  const redacted = redactDetail({ deep: [{ token: 'x', keep: 1 }] }, { email: 'keep', displayName: 'keep', ip: 'keep' });
  assert.deepEqual(redacted, { deep: [{ keep: 1 }] }, 'redaction walks arrays and objects');
});

test('B2-E W7-03 fan-out + HEC: enqueue, redacted delivery, ack to indexed, no duplicates', async (t) => {
  const hec = fakeHec();
  await new Promise((resolve) => hec.server.listen(0, '127.0.0.1', resolve));
  t.after(() => hec.server.close());
  const port = hec.server.address().port;

  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const admitted = await seedAudit(owner.tenantId, owner.userId, 'w7test.record.created', { rows: 3 });
  const secretBearing = await seedAudit(owner.tenantId, owner.userId, 'w7test.token.issued', {
    password: 'never-out', contactEmail: 'bob@example.test',
  });
  await seedAudit(owner.tenantId, owner.userId, 'othermodule.thing.happened', {});
  await seedAudit(owner.tenantId, owner.userId, 'siem.destination.created', {});

  const created = await expectRequest(201, '/api/v1/siem/destinations', {
    method: 'POST', token,
    body: {
      name: 'hec-main', kind: 'splunk_hec', endpointUrl: 'https://splunk.example.test:8088',
      secret: 'hec-test-token', config: { ackEnabled: true },
      filter: { modules: ['w7test'] }, startFrom: 'epoch',
    },
  });
  const destinationId = created.destination.id;
  const context = { tenantId: owner.tenantId, userId: owner.userId };
  resetSiemRateWindows();
  const summary = await processSiem(context, workerDeps({ transport: localTransport(port) }));
  assert.equal(summary.enqueued, 2, 'only the two w7test events are enqueued');

  const rows = await deliveriesFor(owner.tenantId, destinationId);
  assert.deepEqual(rows.map((row) => row.event_id).sort(), [admitted, secretBearing].sort());
  assert.ok(rows.every((row) => row.status === 'indexed'), 'ack polling promotes to indexed: ' + JSON.stringify(rows.map((r) => r.status)));

  assert.equal(hec.state.received.length, 2);
  const wire = JSON.stringify(hec.state.received);
  assert.ok(!wire.includes('never-out'), 'secrets never reach the wire');
  assert.ok(wire.includes('b***@example.test'), 'email is masked by the default policy');
  const first = hec.state.received.find((entry) => entry.event.event_id === admitted);
  assert.equal(first.sourcetype, 'suzubase:audit');
  assert.equal(first.event.action, 'w7test.record.created');
  assert.equal(first.event.schema_version, 1);
  assert.ok(hec.state.ackRequests.length >= 1, 'the ack endpoint was polled');

  // Second cycle: the cursor has advanced; nothing is re-enqueued.
  const again = await processSiem(context, workerDeps({ transport: localTransport(port) }));
  assert.equal(again.enqueued, 0);
  assert.equal((await deliveriesFor(owner.tenantId, destinationId)).length, 2);

  const status = await expectRequest(200, `/api/v1/siem/destinations/${destinationId}/status`, { token });
  assert.equal(status.deliveries.indexed, 2);
  assert.ok(status.lastIndexedAt);
});

test('B2-E W7-04 retry, dead letter, manual replay', async (t) => {
  const hec = fakeHec();
  hec.state.mode = 'http500';
  await new Promise((resolve) => hec.server.listen(0, '127.0.0.1', resolve));
  t.after(() => hec.server.close());
  const port = hec.server.address().port;

  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const eventId = await seedAudit(owner.tenantId, owner.userId, 'w7test.retry.me', {});
  const created = await expectRequest(201, '/api/v1/siem/destinations', {
    method: 'POST', token,
    body: {
      name: 'hec-flaky', kind: 'splunk_hec', endpointUrl: 'https://splunk.example.test:8088',
      secret: 'hec-test-token', startFrom: 'epoch',
    },
  });
  const destinationId = created.destination.id;
  const context = { tenantId: owner.tenantId, userId: owner.userId };
  const deps = workerDeps({ transport: localTransport(port), maxAttempts: 2 });
  resetSiemRateWindows();

  await processSiem(context, deps);
  let rows = await deliveriesFor(owner.tenantId, destinationId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'pending', 'a 500 is retryable, not terminal');
  assert.equal(rows[0].attempts, 1);
  assert.equal(rows[0].last_error, 'HTTP_500');

  await db((client) => client.query(
    'UPDATE siem_deliveries SET next_attempt_at = now() - interval \'1 second\' WHERE tenant_id = $1', [owner.tenantId]));
  await processSiem(context, deps);
  rows = await deliveriesFor(owner.tenantId, destinationId);
  assert.equal(rows[0].status, 'dead', 'the attempt budget spent -> dead letter');
  assert.equal(rows[0].attempts, 2);

  const deliveryId = await db(async (client) => {
    const found = await client.query('SELECT id FROM siem_deliveries WHERE tenant_id = $1', [owner.tenantId]);
    return found.rows[0].id;
  });
  const replayed = await expectRequest(200, `/api/v1/siem/deliveries/${deliveryId}/replay`, { method: 'POST', token });
  assert.equal(replayed.status, 'pending');
  hec.state.mode = 'success';
  await processSiem(context, deps);
  rows = await deliveriesFor(owner.tenantId, destinationId);
  assert.equal(rows[0].event_id, eventId);
  assert.equal(rows[0].status, 'acknowledged', 'no ack channel configured -> acknowledged is the ceiling');
});

test('B2-E W7-05 uncertain outcomes: MANUAL_ON_UNCERTAIN holds, AUTO retries', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  await seedAudit(owner.tenantId, owner.userId, 'w7test.uncertain.me', {});
  const timeoutTransport = async () => ({ type: 'timeout' });
  const context = { tenantId: owner.tenantId, userId: owner.userId };

  const manual = await expectRequest(201, '/api/v1/siem/destinations', {
    method: 'POST', token,
    body: {
      name: 'manual-dest', kind: 'https_json', endpointUrl: 'https://hooks.example.test/siem',
      policy: 'MANUAL_ON_UNCERTAIN', startFrom: 'epoch',
    },
  });
  resetSiemRateWindows();
  await processSiem(context, workerDeps({ transport: timeoutTransport }));
  let rows = await deliveriesFor(owner.tenantId, manual.destination.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'uncertain');
  assert.equal(rows[0].attempts, 1);
  await processSiem(context, workerDeps({ transport: timeoutTransport }));
  rows = await deliveriesFor(owner.tenantId, manual.destination.id);
  assert.equal(rows[0].attempts, 1, 'an uncertain delivery is never auto-retried under MANUAL_ON_UNCERTAIN');
  assert.equal(rows[0].status, 'uncertain');

  const auto = await expectRequest(201, '/api/v1/siem/destinations', {
    method: 'POST', token,
    body: {
      name: 'auto-dest', kind: 'https_json', endpointUrl: 'https://hooks.example.test/siem2',
      policy: 'AUTO_RETRY_AT_LEAST_ONCE', startFrom: 'epoch',
    },
  });
  resetSiemRateWindows();
  await processSiem(context, workerDeps({ transport: timeoutTransport }));
  rows = await deliveriesFor(owner.tenantId, auto.destination.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'pending', 'at-least-once accepts the duplicate risk and schedules a retry');
});

test('B2-E W7-06 Pull API: token lifecycle, keyset stability, closed mapping', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  // Three rows sharing one created_at (plus a later one) prove the
  // (created_at, id) keyset cannot skip or repeat under equal timestamps.
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(randomUUID());
  await db((client) => client.query(
    `INSERT INTO tenant_audit_events (tenant_id, id, actor_id, action, target_type, target_id, detail, created_at)
     SELECT $1, u.id, $3, 'w7test.pull.' || u.ord, 'app', NULL, '{}'::jsonb, now() - interval '2 minutes'
     FROM unnest($2::uuid[]) WITH ORDINALITY AS u(id, ord)`,
    [owner.tenantId, ids, owner.userId]));
  const later = await seedAudit(owner.tenantId, owner.userId, 'w7test.pull.later', {}, 60);
  await seedAudit(owner.tenantId, owner.userId, 'siem.pull', {}, 30);

  const issued = await expectRequest(201, '/api/v1/siem/pull-tokens', {
    method: 'POST', token, body: { label: 'sentinel-connector' },
  });
  assert.match(issued.token, /^sba1_[A-Za-z0-9_-]{43}$/);
  const pullToken = issued.token;

  const page1 = await expectRequest(200, '/api/v1/siem/audit-events?limit=3', { token: pullToken });
  assert.equal(page1.items.length, 3);
  assert.ok(page1.next, 'a full page yields a cursor');
  const page2 = await expectRequest(200, `/api/v1/siem/audit-events?limit=3&after=${encodeURIComponent(page1.next)}`, { token: pullToken });
  const seen = [...page1.items, ...page2.items].map((item) => item.event_id);
  assert.deepEqual(new Set(seen), new Set([...ids, later]), 'every event exactly once across pages');
  assert.ok(!JSON.stringify(page1).includes('siem.pull'), 'siem.* never enters the stream');
  assert.equal(page1.items[0].schema_version, 1);
  assert.equal(page1.items[0].module, 'w7test');

  // Closed mapping in both directions.
  const sessionOnPull = await request('/api/v1/siem/audit-events', { token });
  assert.equal(sessionOnPull.status, 403, 'a browser session is not a pull credential');
  const pullOnAdmin = await request('/api/v1/siem/destinations', { token: pullToken });
  assert.equal(pullOnAdmin.status, 401, 'a pull token opens nothing else');
  const garbage = await request('/api/v1/siem/audit-events', { token: 'sba1_' + 'Z'.repeat(43) });
  assert.equal(garbage.status, 401);

  const listed = await expectRequest(200, '/api/v1/siem/pull-tokens', { token });
  const mine = listed.pullTokens.find((entry) => entry.id === issued.pullToken.id);
  assert.ok(mine.lastUsedAt, 'verification stamps last_used_at');
  assert.ok(!JSON.stringify(listed).includes('secret'), 'hashes are never listed');

  await expectRequest(200, `/api/v1/siem/pull-tokens/${issued.pullToken.id}`, { method: 'DELETE', token });
  const revoked = await request('/api/v1/siem/audit-events', { token: pullToken });
  assert.equal(revoked.status, 401, 'revocation is effective immediately');
});

test('B2-E W7-07 Sentinel: Logs Ingestion contract against a fake DCE', async (t) => {
  const captured = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      captured.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(204); res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  await seedAudit(owner.tenantId, owner.userId, 'w7test.sentinel.bound', {});
  const created = await expectRequest(201, '/api/v1/siem/destinations', {
    method: 'POST', token,
    body: {
      name: 'sentinel-main', kind: 'sentinel_logs',
      endpointUrl: 'https://dce01.eastus.ingest.monitor.azure.com',
      secret: 'entra-client-secret', startFrom: 'epoch',
      config: { entraTenantId: 'tenant-1', clientId: 'client-1', dcrImmutableId: 'dcr-xyz', streamName: 'Custom-SuzuBaseAudit_CL' },
    },
  });
  resetSiemRateWindows();
  await processSiem({ tenantId: owner.tenantId, userId: owner.userId },
    workerDeps({ transport: localTransport(port) }));
  const rows = await deliveriesFor(owner.tenantId, created.destination.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'acknowledged', 'a 204 is Azure acceptance; indexing is not claimed');
  assert.equal(captured.length, 1);
  const sent = captured[0];
  assert.ok(sent.url.startsWith('/dataCollectionRules/dcr-xyz/streams/Custom-SuzuBaseAudit_CL'), sent.url);
  assert.ok(sent.url.includes('api-version=2023-01-01'));
  assert.equal(sent.headers.authorization, 'Bearer fake-entra-token');
  const records = JSON.parse(sent.body);
  assert.equal(records.length, 1);
  assert.equal(records[0].Action, 'w7test.sentinel.bound');
  assert.ok(records[0].TimeGenerated && records[0].EventId && records[0].TenantId);
});

test('B2-E W7-08 HTTPS/JSON: SSRF gate blocks, then signed batch delivers as sent', async (t) => {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  await seedAudit(owner.tenantId, owner.userId, 'w7test.webhook.bound', {});
  const created = await expectRequest(201, '/api/v1/siem/destinations', {
    method: 'POST', token,
    body: {
      name: 'generic', kind: 'https_json', endpointUrl: 'https://hooks.example.test/siem',
      secret: 'signing-secret', startFrom: 'epoch',
    },
  });
  const context = { tenantId: owner.tenantId, userId: owner.userId };

  // Resolver answers a private address: the gate must stop the send
  // before the transport is ever invoked.
  let transportCalls = 0;
  const countingTransport = async (req) => { transportCalls++; return localTransport(port)(req); };
  resetSiemRateWindows();
  await processSiem(context, workerDeps({ transport: countingTransport, resolver: async () => ['10.0.0.5'] }));
  let rows = await deliveriesFor(owner.tenantId, created.destination.id);
  assert.equal(transportCalls, 0, 'SSRF gate fires before any connection');
  assert.equal(rows[0].status, 'permanent_failure');
  assert.equal(rows[0].last_error, 'WEBHOOK_SSRF_BLOCKED');

  // Replay against a public resolution: the signed envelope lands and
  // the stage is 'sent' only (a generic receiver confirms nothing more).
  const deliveryId = await db(async (client) => {
    const found = await client.query('SELECT id FROM siem_deliveries WHERE tenant_id = $1', [owner.tenantId]);
    return found.rows[0].id;
  });
  await expectRequest(200, `/api/v1/siem/deliveries/${deliveryId}/replay`, { method: 'POST', token });
  resetSiemRateWindows();
  await processSiem(context, workerDeps({ transport: localTransport(port) }));
  rows = await deliveriesFor(owner.tenantId, created.destination.id);
  assert.equal(rows[0].status, 'sent');
  assert.equal(received.length, 1);
  const envelope = JSON.parse(received[0].body);
  assert.equal(envelope.schema_version, 1);
  assert.equal(envelope.events.length, 1);
  assert.equal(envelope.events[0].action, 'w7test.webhook.bound');
  const signature = received[0].headers['x-suzubase-signature'];
  const expected = webhookSignature('signing-secret',
    received[0].headers['x-suzubase-timestamp'], received[0].headers['x-suzubase-batch-id'], received[0].body);
  assert.equal(signature, expected, 'the batch is HMAC-signed with the destination secret');
});
