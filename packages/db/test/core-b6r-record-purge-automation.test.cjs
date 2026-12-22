'use strict';
// CORE-B6 rework (F7; independent review P1-1/P1-2): permanent
// deletion of a recycled record that carries automation history.
// The 0130/0131 purge_record_data violated the FK graph -- it deleted
// outbox before automation_runs (runs.event_id FK-references outbox),
// ignored the parent_run_id self-FK / outbox.parent_run_id FK, and
// never deleted automation_webhook_deliveries / _attempts -- so every
// automation-touched record failed permanent deletion with a 500.
// Migration 0132 re-issues the function in FK order. Rework 2
// (review P1-3): 0132 still deleted notifications AFTER outbox, but
// notifications.event_id FK-references outbox (notification_outbox_fk),
// so any record that had triggered a notification failed the same
// way; migration 0133 moves the notifications delete (dual anchor:
// record_id, plus event_id in this record's event set) ahead of the
// outbox delete. The third group below covers that shape. This fixture is
// the mandatory regression: a record with a full automation graph
// (rule/version/event/outbox/run/action/delivery/attempt, a child run
// belonging to ANOTHER record, and a problem chain) must purge
// cleanly, the child run must survive with its parent detached, and a
// record without automation history must purge exactly as before.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { provision, login, createApp, addField, publish, request, expectRequest } = require('./support.cjs');

async function withAdmin(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function countRows(sql, params) {
  return withAdmin(async (client) => {
    const { rows } = await client.query(sql, params);
    return Number(rows[0].count);
  });
}

// Seeds the automation graph for `recordId` directly in SQL (the API
// has no fixture surface for historical runs). Returns the ids a purge
// must remove -- plus the child run on `childRecordId` that must
// survive with parent_run_id detached to NULL.
async function seedAutomationHistory({ tenantId, appId, actorId, recordId, childRecordId }) {
  const ruleId = randomUUID();
  const eventId = randomUUID();
  const runId = randomUUID();
  const actionId = randomUUID();
  const deliveryRowId = randomUUID();
  const deliveryId = randomUUID();
  const childRunId = randomUUID();
  const rootCausationId = randomUUID();
  await withAdmin(async (client) => {
    await client.query('BEGIN');
    try {
      await client.query(
        `INSERT INTO automation_rules (tenant_id, app_id, id, name, current_version, enabled, created_by)
         VALUES ($1, $2, $3, 'B6R fixture rule', 1, true, $4)`,
        [tenantId, appId, ruleId, actorId]);
      await client.query(
        `INSERT INTO automation_rule_versions
           (tenant_id, app_id, rule_id, version, schema_version, trigger_json, condition_json, actions_json, status, created_by)
         VALUES ($1, $2, $3, 1, 1, '{}'::jsonb, '{}'::jsonb, '[]'::jsonb, 'published', $4)`,
        [tenantId, appId, ruleId, actorId]);
      await client.query(
        `INSERT INTO record_events
           (tenant_id, app_id, event_id, record_id, record_revision, schema_version, actor_id, source, kind, changes)
         VALUES ($1, $2, $3, $4, 9001, 1, $5, 'api', 'record.created', '{}'::jsonb)`,
        [tenantId, appId, eventId, recordId, actorId]);
      await client.query(
        `INSERT INTO outbox (tenant_id, app_id, event_id, topic) VALUES ($1, $2, $3, 'record.created')`,
        [tenantId, appId, eventId]);
      await client.query(
        `INSERT INTO automation_runs
           (tenant_id, app_id, id, rule_id, rule_version, event_id, trigger_identity, idempotency_key,
            record_id, root_causation_id, causation_depth, status)
         VALUES ($1, $2, $3, $4, 1, $5, 'b6r-fixture', $6, $7, $8, 1, 'SUCCEEDED')`,
        [tenantId, appId, runId, ruleId, eventId, `b6r-run-${runId}`, recordId, rootCausationId]);
      await client.query(
        `INSERT INTO automation_run_actions
           (tenant_id, app_id, run_id, action_id, position, status, idempotency_key)
         VALUES ($1, $2, $3, $4, 0, 'SUCCEEDED', $5)`,
        [tenantId, appId, runId, actionId, `b6r-action-${actionId}`]);
      await client.query(
        `INSERT INTO automation_webhook_deliveries
           (tenant_id, app_id, id, run_id, action_id, delivery_id, status, attempts)
         VALUES ($1, $2, $3, $4, $5, $6, 'SUCCEEDED', 1)`,
        [tenantId, appId, deliveryRowId, runId, actionId, deliveryId]);
      await client.query(
        `INSERT INTO automation_webhook_attempts
           (tenant_id, app_id, id, delivery_row_id, delivery_id, attempt_number, outcome)
         VALUES ($1, $2, $3, $4, $5, 1, 'SUCCEEDED')`,
        [tenantId, appId, randomUUID(), deliveryRowId, deliveryId]);
      // Child run: belongs to ANOTHER record, parented on this run.
      await client.query(
        `INSERT INTO automation_runs
           (tenant_id, app_id, id, rule_id, rule_version, event_id, trigger_identity, idempotency_key,
            record_id, root_causation_id, parent_run_id, causation_depth, status)
         VALUES ($1, $2, $3, $4, 1, NULL, 'b6r-fixture-child', $5, $6, $7, $8, 2, 'SUCCEEDED')`,
        [tenantId, appId, childRunId, ruleId, `b6r-child-${childRunId}`, childRecordId, rootCausationId, runId]);
      // Problem chain whose last run is this record's run.
      await client.query(
        `INSERT INTO automation_problem_chains (tenant_id, root_causation_id, reason, last_run_id)
         VALUES ($1, $2, 'b6r fixture chain', $3)`,
        [tenantId, rootCausationId, runId]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
  return { ruleId, eventId, runId, actionId, deliveryRowId, childRunId };
}

async function recycleAndPurge(token, appId, record) {
  await expectRequest(200, `/apps/${appId}/records/${record.id}`, {
    method: 'DELETE', token, body: { revision: record.revision },
  });
  const bin = await expectRequest(200, `/apps/${appId}/records/recycle`, { token });
  const entry = bin.items.find((item) => item.id === record.id);
  assert.ok(entry, 'record should be listed in the recycle bin');
  return expectRequest(200, `/apps/${appId}/records/${record.id}/permanent`, {
    method: 'DELETE', token, body: { revision: entry.revision },
  });
}

test('B6R F7: permanent deletion succeeds for a record with automation history', async () => {
  const tenantId = (await provision({})).tenantId;
  const author = await provision({ tenantId, canManageRecycleBin: true });
  const token = await login(author);
  const app = await createApp(token);
  const field = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  const record = await expectRequest(201, `/apps/${app.id}/records`, {
    method: 'POST', token, body: { data: { [field.fieldId]: '自動化履歴あり' } },
  });
  const childRecord = await expectRequest(201, `/apps/${app.id}/records`, {
    method: 'POST', token, body: { data: { [field.fieldId]: '子runの所有者' } },
  });
  const seeded = await seedAutomationHistory({
    tenantId, appId: app.id, actorId: author.userId, recordId: record.id, childRecordId: childRecord.id,
  });

  const outcome = await recycleAndPurge(token, app.id, record);
  assert.equal(outcome.purged, true);

  const bin = await expectRequest(200, `/apps/${app.id}/records/recycle`, { token });
  assert.ok(!bin.items.some((item) => item.id === record.id), 'bin must not list the purged record');
  const gone = await request(`/apps/${app.id}/records/${record.id}`, { token });
  assert.equal(gone.status, 404, 'purged record must not be fetchable');

  // The whole automation subgraph of the purged record is gone.
  const scope = [tenantId, app.id];
  assert.equal(await countRows(
    'SELECT count(*)::int AS count FROM automation_runs WHERE tenant_id=$1 AND app_id=$2 AND record_id=$3',
    [...scope, record.id]), 0, 'runs of the purged record remain');
  assert.equal(await countRows(
    'SELECT count(*)::int AS count FROM automation_run_actions WHERE tenant_id=$1 AND app_id=$2 AND run_id=$3',
    [...scope, seeded.runId]), 0, 'run actions remain');
  assert.equal(await countRows(
    'SELECT count(*)::int AS count FROM automation_webhook_deliveries WHERE tenant_id=$1 AND app_id=$2 AND id=$3',
    [...scope, seeded.deliveryRowId]), 0, 'webhook deliveries remain');
  assert.equal(await countRows(
    'SELECT count(*)::int AS count FROM automation_webhook_attempts WHERE tenant_id=$1 AND app_id=$2 AND delivery_row_id=$3',
    [...scope, seeded.deliveryRowId]), 0, 'webhook attempts remain');
  assert.equal(await countRows(
    'SELECT count(*)::int AS count FROM outbox WHERE tenant_id=$1 AND app_id=$2 AND event_id=$3',
    [...scope, seeded.eventId]), 0, 'outbox row remains');
  assert.equal(await countRows(
    'SELECT count(*)::int AS count FROM automation_problem_chains WHERE tenant_id=$1 AND last_run_id=$2',
    [tenantId, seeded.runId]), 0, 'problem chain remains');

  // The child run of the OTHER record survives, detached.
  const child = await withAdmin(async (client) => {
    const { rows } = await client.query(
      'SELECT parent_run_id FROM automation_runs WHERE tenant_id=$1 AND app_id=$2 AND id=$3',
      [tenantId, app.id, seeded.childRunId]);
    return rows[0];
  });
  assert.ok(child, 'child run must survive the purge');
  assert.equal(child.parent_run_id, null, 'child run parent must be detached to NULL');
  const childFetched = await request(`/apps/${app.id}/records/${childRecord.id}`, { token });
  assert.equal(childFetched.status, 200, 'the other record itself must be untouched');
});

// Seeds a RECORD notification in the exact shape mergeNotification
// lands (notification-merge.ts): source_type='RECORD', record_id and
// event_id both set, event_id pointing at an outbox row of the same
// record event. A second row exercises the event_id anchor arm: its
// record_id is NULL (the purpose='import' shape) but its event_id
// belongs to this record's event set, so the purge must take it via
// the event arm. Returns the event id used.
async function seedRecordNotification({ tenantId, appId, actorId, recordId }) {
  const eventId = randomUUID();
  await withAdmin(async (client) => {
    await client.query('BEGIN');
    try {
      await client.query(
        `INSERT INTO record_events
           (tenant_id, app_id, event_id, record_id, record_revision, schema_version, actor_id, source, kind, changes)
         VALUES ($1, $2, $3, $4, 9002, 1, $5, 'api', 'record.updated', '{}'::jsonb)`,
        [tenantId, appId, eventId, recordId, actorId]);
      await client.query(
        `INSERT INTO outbox (tenant_id, app_id, event_id, topic) VALUES ($1, $2, $3, 'record.updated')`,
        [tenantId, appId, eventId]);
      await client.query(
        `INSERT INTO notifications
           (tenant_id, source_type, app_id, record_id, event_id, user_id, rule_key, title, body,
            email_state, merge_key, sources, purpose, priority)
         VALUES ($1, 'RECORD', $2, $3, $4, $5, 'automation-notify', 'B6R2 fixture notification', 'body',
            'pending', $6, '[{"ruleKey":"automation-notify","kind":"automation","at":"2026-12-23T00:00:00.000Z"}]'::jsonb,
            'automation', 1)`,
        [tenantId, appId, recordId, eventId, actorId, `v1:${actorId}:b6r2-event-${eventId}:automation`]);
      await client.query(
        `INSERT INTO notifications
           (tenant_id, source_type, app_id, record_id, event_id, user_id, rule_key, title, body,
            email_state, merge_key, sources, purpose, priority)
         VALUES ($1, 'RECORD', $2, NULL, $3, $4, 'import-complete', 'B6R2 fixture import notification', 'body',
            'pending', $5, '[]'::jsonb, 'import', 2)`,
        [tenantId, appId, eventId, actorId, `v1:${actorId}:b6r2-event-${eventId}:import`]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
  return { eventId };
}

test('B6R2 F7: permanent deletion succeeds for a record with RECORD notifications', async () => {
  const tenantId = (await provision({})).tenantId;
  const author = await provision({ tenantId, canManageRecycleBin: true });
  const token = await login(author);
  const app = await createApp(token);
  const field = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  const record = await expectRequest(201, `/apps/${app.id}/records`, {
    method: 'POST', token, body: { data: { [field.fieldId]: '通知あり' } },
  });
  const seeded = await seedRecordNotification({
    tenantId, appId: app.id, actorId: author.userId, recordId: record.id,
  });

  const outcome = await recycleAndPurge(token, app.id, record);
  assert.equal(outcome.purged, true);

  const bin = await expectRequest(200, `/apps/${app.id}/records/recycle`, { token });
  assert.ok(!bin.items.some((item) => item.id === record.id), 'bin must not list the purged record');
  const gone = await request(`/apps/${app.id}/records/${record.id}`, { token });
  assert.equal(gone.status, 404, 'purged record must not be fetchable');

  const scope = [tenantId, app.id];
  assert.equal(await countRows(
    'SELECT count(*)::int AS count FROM notifications WHERE tenant_id=$1 AND app_id=$2 AND record_id=$3',
    [...scope, record.id]), 0, 'notifications anchored by record_id remain');
  assert.equal(await countRows(
    'SELECT count(*)::int AS count FROM notifications WHERE tenant_id=$1 AND app_id=$2 AND event_id=$3',
    [...scope, seeded.eventId]), 0, 'notifications anchored by event_id remain');
  assert.equal(await countRows(
    'SELECT count(*)::int AS count FROM outbox WHERE tenant_id=$1 AND app_id=$2 AND event_id=$3',
    [...scope, seeded.eventId]), 0, 'outbox row remains');
  assert.equal(await countRows(
    'SELECT count(*)::int AS count FROM record_events WHERE tenant_id=$1 AND app_id=$2 AND record_id=$3',
    [...scope, record.id]), 0, 'record events remain');
});

test('B6R F7 control: permanent deletion still works without automation history', async () => {
  const tenantId = (await provision({})).tenantId;
  const author = await provision({ tenantId, canManageRecycleBin: true });
  const token = await login(author);
  const app = await createApp(token);
  const field = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  const record = await expectRequest(201, `/apps/${app.id}/records`, {
    method: 'POST', token, body: { data: { [field.fieldId]: '履歴なし' } },
  });
  const outcome = await recycleAndPurge(token, app.id, record);
  assert.equal(outcome.purged, true);
  const gone = await request(`/apps/${app.id}/records/${record.id}`, { token });
  assert.equal(gone.status, 404);
});
