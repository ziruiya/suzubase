// B2-D X-W2: governance analysis -- analyzer, rule engine, lifecycle.
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { test } = require('node:test');
const { configureRuntime, addField, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');
const {
  claimGovernanceRun, executeGovernanceRun, governanceAnalyzerServices,
} = require('../../../apps/api/dist/governance.js');

configureRuntime();

async function db(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function runAnalysis(tenantId) {
  const runId = await claimGovernanceRun(tenantId, 'manual', null);
  assert.ok(runId, 'the run claim succeeds when no run is active');
  return executeGovernanceRun(tenantId, runId, governanceAnalyzerServices());
}

async function violationsOf(tenantId, appId) {
  const rows = await db((client) => client.query(
    'SELECT rule_code, status, severity FROM governance_violations WHERE tenant_id = $1 AND app_id = $2 ORDER BY rule_code',
    [tenantId, appId]));
  return rows.rows;
}

test('B2-D W2-01 analysis: snapshots carry fact metrics and scores; preset violations detected once', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'w2basic');
  await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);

  const outcome = await runAnalysis(owner.tenantId);
  assert.equal(outcome.status, 'succeeded');
  assert.equal(outcome.appsTotal, 1);
  assert.equal(outcome.appsAnalyzed, 1);

  const snapshot = await db(async (client) => {
    const rows = await client.query(
      'SELECT metrics, scores, app_config_version FROM governance_app_snapshots WHERE tenant_id = $1 AND app_id = $2',
      [owner.tenantId, app.id]);
    assert.equal(rows.rows.length, 1);
    return rows.rows[0];
  });
  assert.equal(snapshot.metrics.fieldCount, 1);
  assert.equal(snapshot.metrics.recordCount, 0);
  assert.equal(snapshot.metrics.appAdminCount, 1, 'the creator is the only explicit administrator');
  assert.equal(snapshot.metrics.daysSinceLastRecordWrite, null, 'no records -> write inactivity is unknown as a number');
  assert.equal(snapshot.scores.scoringVersion, '1.0.0');
  assert.equal(typeof snapshot.scores.dimensions.structureComplexity, 'number');
  assert.ok(snapshot.scores.thresholds, 'score thresholds travel with the snapshot');

  const violations = await violationsOf(owner.tenantId, app.id);
  const codes = violations.map((row) => row.rule_code);
  assert.ok(codes.includes('insufficient-admins'), 'a single-administrator application is flagged');
  assert.ok(codes.includes('record-write-inactive'), 'an application with no writes is flagged for write inactivity');
  assert.ok(violations.every((row) => row.status === 'open'));

  // Second run: the same violations persist as single rows, with a
  // persisted event -- never a duplicate alert.
  const second = await runAnalysis(owner.tenantId);
  assert.equal(second.status, 'succeeded');
  const after = await violationsOf(owner.tenantId, app.id);
  assert.equal(after.length, violations.length, 'no duplicate violation rows');
  const events = await db((client) => client.query(
    `SELECT event, count(*)::int AS n FROM governance_violation_events e
     JOIN governance_violations v ON v.tenant_id = e.tenant_id AND v.id = e.violation_id
     WHERE e.tenant_id = $1 AND v.app_id = $2 GROUP BY event`,
    [owner.tenantId, app.id]));
  const byEvent = Object.fromEntries(events.rows.map((row) => [row.event, row.n]));
  assert.equal(byEvent.detected, violations.length);
  assert.equal(byEvent.persisted, violations.length);
});

test('B2-D W2-02 lifecycle: acknowledge holds, exemption suppresses, expiry reopens, fix resolves', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'w2cycle');
  await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  await runAnalysis(owner.tenantId);

  const list = await expectRequest(200, '/api/v1/governance/violations', { token });
  const target = list.violations.find((row) => row.ruleCode === 'insufficient-admins' && row.appId === app.id);
  assert.ok(target);
  const acked = await expectRequest(200, '/api/v1/governance/violations/' + target.id + '/acknowledge', { method: 'POST', token });
  assert.equal(acked.violation.status, 'acknowledged');
  await runAnalysis(owner.tenantId);
  let rows = await violationsOf(owner.tenantId, app.id);
  assert.equal(rows.find((row) => row.rule_code === 'insufficient-admins').status, 'acknowledged',
    'an acknowledged violation stays acknowledged while it persists');

  // Exemption: suppresses the violation while active.
  const exemption = await expectRequest(201, '/api/v1/governance/exemptions', {
    method: 'POST', token,
    body: { ruleCode: 'record-write-inactive', appId: app.id, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), reason: 'migration window' },
  });
  assert.ok(exemption.exemption.id);
  await runAnalysis(owner.tenantId);
  rows = await violationsOf(owner.tenantId, app.id);
  assert.equal(rows.find((row) => row.rule_code === 'record-write-inactive').status, 'exempted');
  // Expiry: force the exemption into the past; the next run reopens.
  await db((client) => client.query(
    'UPDATE governance_rule_exemptions SET expires_at = now() - interval \'1 minute\' WHERE tenant_id = $1 AND id = $2',
    [owner.tenantId, exemption.exemption.id]));
  await runAnalysis(owner.tenantId);
  rows = await violationsOf(owner.tenantId, app.id);
  assert.equal(rows.find((row) => row.rule_code === 'record-write-inactive').status, 'open',
    'an expired exemption reopens the violation');

  // Fix: write a record -> the write-inactivity rule stops firing and
  // the violation resolves on the next run.
  const field = await db(async (client) => {
    const found = await client.query(
      'SELECT field_id FROM fields WHERE tenant_id = $1 AND app_id = $2 LIMIT 1', [owner.tenantId, app.id]);
    return found.rows[0].field_id;
  });
  await expectRequest(201, '/apps/' + app.id + '/records', {
    method: 'POST', token, body: { data: { [field]: 'fresh write' } },
  });
  await runAnalysis(owner.tenantId);
  rows = await violationsOf(owner.tenantId, app.id);
  assert.equal(rows.find((row) => row.rule_code === 'record-write-inactive').status, 'resolved');
});

test('B2-D W2-03 custom code: unapproved code is flagged; an approval resolves it', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'w2code');
  await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  await db((client) => client.query(
    `INSERT INTO app_customization_resources (tenant_id, app_id, name, kind, mime_type, content, sha256, created_by, updated_by)
     VALUES ($1, $2, 'extra.js', 'javascript', 'text/javascript', 'void 0', 'abc', $3, $3)`,
    [owner.tenantId, app.id, owner.userId]));
  await runAnalysis(owner.tenantId);
  let rows = await violationsOf(owner.tenantId, app.id);
  assert.ok(rows.some((row) => row.rule_code === 'unapproved-custom-code' && row.status === 'open'));

  await expectRequest(201, '/api/v1/governance/approvals', { method: 'POST', token, body: { appId: app.id } });
  await runAnalysis(owner.tenantId);
  rows = await violationsOf(owner.tenantId, app.id);
  assert.equal(rows.find((row) => row.rule_code === 'unapproved-custom-code').status, 'resolved');
});

test('B2-D W2-04 rules API: overrides, custom DSL rules, validation, UNKNOWN never fires', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'w2rules');
  const field = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);

  const before = await expectRequest(200, '/api/v1/governance/rules', { token });
  assert.ok(before.rules.some((rule) => rule.code === 'insufficient-admins' && rule.preset && !rule.overridden));
  const overridden = await expectRequest(200, '/api/v1/governance/rules/insufficient-admins', {
    method: 'PUT', token, body: { severity: 'low' },
  });
  const rule = overridden.rules.find((entry) => entry.code === 'insufficient-admins');
  assert.equal(rule.severity, 'low');
  assert.equal(rule.overridden, true);
  assert.notEqual(overridden.rulesVersion, before.rulesVersion, 'the rules version tracks the effective set');
  const restored = await expectRequest(200, '/api/v1/governance/rules/insufficient-admins', { method: 'DELETE', token });
  assert.equal(restored.rules.find((entry) => entry.code === 'insufficient-admins').overridden, false);

  // A custom rule over an unavailable metric (metering never ran for
  // this tenant in a measurable way is NOT assumed: dailyRequestCount
  // may be a number) -- use a rule whose metric is null here: with no
  // records, daysSinceLastRecordWrite is null and nullMeans defaults
  // to unknown, so the rule must stay silent.
  await expectRequest(201, '/api/v1/governance/rules', {
    method: 'POST', token,
    body: {
      code: 'needs-write-evidence', name: 'Needs write evidence', severity: 'medium',
      definition: { all: [{ metric: 'daysSinceLastRecordWrite', op: 'gt', value: 100000 }] },
    },
  });
  // Invalid DSL is refused at the door.
  const invalid = await request('/api/v1/governance/rules', {
    method: 'POST', token,
    body: { code: 'bad-rule', name: 'Bad', severity: 'low', definition: { all: [{ metric: 'recordData', op: 'eq', value: 1 }] } },
  });
  assert.equal(invalid.status, 400);

  await runAnalysis(owner.tenantId);
  const rows = await violationsOf(owner.tenantId, app.id);
  assert.equal(rows.some((row) => row.rule_code === 'needs-write-evidence'), false,
    'an UNKNOWN rule outcome never creates a violation');
  const snapshot = await db(async (client) => {
    const found = await client.query(
      'SELECT metrics FROM governance_app_snapshots WHERE tenant_id = $1 AND app_id = $2 ORDER BY created_at DESC LIMIT 1',
      [owner.tenantId, app.id]);
    return found.rows[0].metrics;
  });
  assert.ok(snapshot.unknownRuleCount >= 1, 'unknown outcomes are counted on the snapshot');

  // A measurable custom rule fires and resolves with the facts.
  await expectRequest(201, '/api/v1/governance/rules', {
    method: 'POST', token,
    body: {
      code: 'has-records', name: 'Has records', severity: 'low',
      definition: { all: [{ metric: 'recordCount', op: 'gt', value: 0 }] },
    },
  });
  await expectRequest(201, '/apps/' + app.id + '/records', {
    method: 'POST', token, body: { data: { [field.fieldId]: 'counted' } },
  });
  await runAnalysis(owner.tenantId);
  let custom = await violationsOf(owner.tenantId, app.id);
  assert.ok(custom.some((row) => row.rule_code === 'has-records' && row.status === 'open'));
});

test('B2-D W2-05 result access: governance results are tenant-administrator only', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'w2gate');
  await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  await runAnalysis(owner.tenantId);

  const overview = await expectRequest(200, '/api/v1/governance/overview', { token });
  assert.ok(overview.latestCompletedRun, 'the completed run is visible to the administrator');
  assert.equal(overview.latestCompletedRun.principal, 'app_governance_analyzer');
  const appsReply = await expectRequest(200, '/api/v1/governance/apps', { token });
  assert.equal(appsReply.apps.length, 1);
  const detail = await expectRequest(200, '/api/v1/governance/apps/' + app.id, { token });
  assert.ok(detail.latestSnapshot);
  assert.ok(Array.isArray(detail.trend));

  const member = await provision({ tenantId: owner.tenantId });
  const memberToken = await login(member);
  for (const path of ['/api/v1/governance/overview', '/api/v1/governance/apps', '/api/v1/governance/violations', '/api/v1/governance/rules']) {
    const reply = await request(path, { token: memberToken });
    assert.equal(reply.status, 403, `${path} refuses a non-administrator member`);
  }
});

test('B2-D W2-06 manual trigger queues a run the worker path can claim exactly once', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  await createApp(token, 'w2queue');
  const queued = await expectRequest(201, '/api/v1/governance/analysis-runs', { method: 'POST', token });
  assert.equal(queued.status, 'queued');
  const claimed = await claimGovernanceRun(owner.tenantId, 'manual', null, queued.runId);
  assert.equal(claimed, queued.runId);
  const secondClaim = await claimGovernanceRun(owner.tenantId, 'manual', null);
  assert.equal(secondClaim, null, 'the per-tenant run lock refuses a concurrent run');
  const outcome = await executeGovernanceRun(owner.tenantId, claimed, governanceAnalyzerServices());
  assert.equal(outcome.status, 'succeeded');
});
