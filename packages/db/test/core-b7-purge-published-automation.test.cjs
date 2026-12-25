'use strict';
// CORE-B7 regression (defect recorded in DEPLOY-RECORD-COREB6-20261223.md
// and the NEXT-BATCH-LEDGER batch-6 entry): an application whose
// automation rules had ever been published could never be purged
// through the product path. The trigger
// automation_published_version_immutable (migration 0035) raises
// unconditionally for status='published' rows, so the
// automation_rule_versions delete inside purge_application_data always
// aborted the purge; the batch-6 production smoke could only clean
// such apps up with a superuser session in replica mode.
// Migration 0134 re-issues the trigger function with one narrow
// exemption -- a published-row DELETE is allowed only while the
// transaction-local GUC suzubase.purge_task_id names a purge task that
// is live (RUNNING/VERIFYING) for this exact tenant+app -- and
// re-issues purge_application_data to bind that GUC to the validated
// task after its tenant/lease checks pass, plus one sibling fix in the
// same statement order: child-run outbox rows are detached
// (outbox.parent_run_id = NULL) before the automation_runs delete,
// because outbox_automation_parent_run_fk is not deferrable and the
// 0129 order deleted runs first. These tests pin:
//   B7-PURGE-01  the product path (soft delete -> purge task ->
//                execute) purges an app carrying a published version
//                plus a full runs/webhook history to COMPLETED, with
//                the whole app subgraph at zero and GET app 404.
//   B7-PURGE-02  the immutability protection itself is unchanged for
//                every other context: plain DELETE and UPDATE of a
//                published row still raise, and so does a DELETE with
//                the GUC set to a random id, to a foreign task id, or
//                to this app's own task while it is merely PENDING.
//                A draft version still deletes normally.
//   B7-PURGE-03  a plain application without automation still purges
//                to COMPLETED (control group).
//   B7-PURGE-04  the deployed function definitions carry the binding
//                (definition pin, in the style of B5-PURGE-02).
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

const countFor = (tenantId, appId, table) => withAdmin(async (db) => {
  const { rows } = await db.query(
    'SELECT count(*)::int AS n FROM ' + table + ' WHERE tenant_id = $1 AND app_id = $2',
    [tenantId, appId]);
  return rows[0].n;
});

// Seeds, directly in SQL, an automation graph whose rule carries a
// PUBLISHED version (the exact shape that used to block purge), plus a
// record event, an outbox row, a run, a run action and a webhook
// delivery/attempt pair hanging off the given record -- and a child
// run whose event outbox row points back at the parent run
// (outbox.parent_run_id), the second shape the batch's FK audit
// proved fatal to the 0129 statement order.
async function seedPublishedAutomation({ tenantId, appId, actorId, recordId }) {
  const ruleId = randomUUID();
  const eventId = randomUUID();
  const runId = randomUUID();
  const actionId = randomUUID();
  const deliveryRowId = randomUUID();
  const deliveryId = randomUUID();
  const childEventId = randomUUID();
  const childRunId = randomUUID();
  await withAdmin(async (client) => {
    await client.query('BEGIN');
    try {
      await client.query(
        `INSERT INTO automation_rules (tenant_id, app_id, id, name, current_version, enabled, created_by)
         VALUES ($1, $2, $3, 'B7 fixture rule', 1, true, $4)`,
        [tenantId, appId, ruleId, actorId]);
      await client.query(
        `INSERT INTO automation_rule_versions
           (tenant_id, app_id, rule_id, version, schema_version, trigger_json, condition_json, actions_json, status, created_by, published_by, published_at)
         VALUES ($1, $2, $3, 1, 1, '{}'::jsonb, '{}'::jsonb, '[]'::jsonb, 'published', $4, $4, now())`,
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
         VALUES ($1, $2, $3, $4, 1, $5, 'b7-fixture', $6, $7, $8, 1, 'SUCCEEDED')`,
        [tenantId, appId, runId, ruleId, eventId, `b7-run-${runId}`, recordId, randomUUID()]);
      await client.query(
        `INSERT INTO automation_run_actions
           (tenant_id, app_id, run_id, action_id, position, status, idempotency_key)
         VALUES ($1, $2, $3, $4, 0, 'SUCCEEDED', $5)`,
        [tenantId, appId, runId, actionId, `b7-action-${actionId}`]);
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
      // Child run: its event's outbox row carries parent_run_id back to
      // the parent run (runs.event_id FK-references outbox, so the
      // outbox row is inserted before the child run itself).
      await client.query(
        `INSERT INTO record_events
           (tenant_id, app_id, event_id, record_id, record_revision, schema_version, actor_id, source, kind, changes)
         VALUES ($1, $2, $3, $4, 9002, 1, $5, 'automation', 'record.updated', '{}'::jsonb)`,
        [tenantId, appId, childEventId, recordId, actorId]);
      await client.query(
        `INSERT INTO outbox (tenant_id, app_id, event_id, topic, parent_run_id)
         VALUES ($1, $2, $3, 'record.updated', $4)`,
        [tenantId, appId, childEventId, runId]);
      await client.query(
        `INSERT INTO automation_runs
           (tenant_id, app_id, id, rule_id, rule_version, event_id, trigger_identity, idempotency_key,
            record_id, root_causation_id, parent_run_id, causation_depth, status)
         VALUES ($1, $2, $3, $4, 1, $5, 'b7-fixture-child', $6, $7, $8, $9, 2, 'SUCCEEDED')`,
        [tenantId, appId, childRunId, ruleId, childEventId, `b7-child-${childRunId}`, recordId, randomUUID(), runId]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
  return { ruleId };
}

async function buildPublishedApp() {
  const identity = await provision({ canManageRecycleBin: true, isAdmin: true });
  const token = await login(identity);
  const app = await createApp(token);
  const field = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  const record = await expectRequest(201, `/apps/${app.id}/records`, {
    method: 'POST', token, body: { data: { [field.fieldId]: '公開済み自動化あり' } },
  });
  const seeded = await seedPublishedAutomation({
    tenantId: identity.tenantId, appId: app.id, actorId: identity.userId, recordId: record.id,
  });
  return { identity, token, app, seeded };
}

async function purgeApp(token, appId) {
  await expectRequest(200, '/apps/' + appId, { method: 'DELETE', token });
  const task = await expectRequest(201, '/apps/' + appId + '/purge-tasks', {
    method: 'POST', token, body: {},
  });
  const done = await expectRequest(201, '/apps/' + appId + '/purge-tasks/' + task.id + '/execute', {
    method: 'POST', token, body: {},
  });
  return { task, done };
}

test('B7-PURGE-01: an application with a published automation version purges to COMPLETED', async () => {
  const { identity, token, app } = await buildPublishedApp();

  // Preconditions: the shapes that used to block purge are present.
  assert.equal(await countFor(identity.tenantId, app.id, 'automation_rule_versions'), 1,
    'published version row is seeded');
  assert.equal(await countFor(identity.tenantId, app.id, 'automation_runs'), 2,
    'parent and child runs are seeded');
  // (The API's own record.created outbox row may also exist for the
  // app; the shape that matters here is the seeded child-event row
  // whose parent_run_id points back at the parent run.)
  const childOutbox = await withAdmin(async (db) => {
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM outbox
        WHERE tenant_id = $1 AND app_id = $2 AND parent_run_id IS NOT NULL`,
      [identity.tenantId, app.id]);
    return rows[0].n;
  });
  assert.equal(childOutbox, 1,
    'the child event outbox row points back at the parent run');
  assert.equal(await countFor(identity.tenantId, app.id, 'automation_webhook_deliveries'), 1);

  const { done } = await purgeApp(token, app.id);
  assert.equal(done.status, 'COMPLETED',
    'purge of an app with a published automation version completes');

  for (const table of [
    'automation_rule_versions', 'automation_rules', 'automation_runs',
    'automation_run_actions', 'automation_webhook_deliveries',
    'automation_webhook_attempts', 'records', 'record_events', 'outbox',
  ]) {
    assert.equal(await countFor(identity.tenantId, app.id, table), 0,
      table + ' rows remain after purge');
  }
  const remaining = await withAdmin(async (db) => {
    const { rows } = await db.query(
      'SELECT count(*)::int AS n FROM apps WHERE tenant_id = $1 AND id = $2',
      [identity.tenantId, app.id]);
    return rows[0].n;
  });
  assert.equal(remaining, 0, 'application row is gone after purge');
  const gone = await request(`/apps/${app.id}`, { token });
  assert.equal(gone.status, 404, 'purged application must not be fetchable');
});

// Runs one statement in its own transaction and returns the error (or
// null on success), always rolling back so a successful probe delete
// of the draft row does not disturb later assertions.
async function attempt(fn) {
  return withAdmin(async (client) => {
    await client.query('BEGIN');
    try {
      const result = await fn(client);
      await client.query('ROLLBACK');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      return error;
    }
  });
}

test('B7-PURGE-02: published versions stay immutable outside the live purge context', async () => {
  const { identity, token, app, seeded } = await buildPublishedApp();
  const scope = [identity.tenantId, app.id, seeded.ruleId];
  const deletePublished = (client) => client.query(
    `DELETE FROM automation_rule_versions
      WHERE tenant_id = $1 AND app_id = $2 AND rule_id = $3 AND version = 1`, scope);

  // Plain DELETE: blocked.
  let error = await attempt(deletePublished);
  assert.match(String(error && error.message), /published automation versions are immutable/,
    'plain DELETE of a published version must raise');

  // Plain UPDATE: blocked.
  error = await attempt((client) => client.query(
    `UPDATE automation_rule_versions SET status = 'archived'
      WHERE tenant_id = $1 AND app_id = $2 AND rule_id = $3 AND version = 1`, scope));
  assert.match(String(error && error.message), /published automation versions are immutable/,
    'plain UPDATE of a published version must raise');

  // GUC set to a random id: still blocked.
  error = await attempt(async (client) => {
    await client.query(`SELECT set_config('suzubase.purge_task_id', $1, true)`, [randomUUID()]);
    return deletePublished(client);
  });
  assert.match(String(error && error.message), /published automation versions are immutable/,
    'a random purge_task_id must not exempt');

  // GUC set to a purge task id of ANOTHER application: still blocked.
  const other = await buildPublishedApp();
  await expectRequest(200, '/apps/' + other.app.id, { method: 'DELETE', token: other.token });
  const foreignTask = await expectRequest(201, '/apps/' + other.app.id + '/purge-tasks', {
    method: 'POST', token: other.token, body: {},
  });
  error = await attempt(async (client) => {
    await client.query(`SELECT set_config('suzubase.purge_task_id', $1, true)`, [foreignTask.id]);
    return deletePublished(client);
  });
  assert.match(String(error && error.message), /published automation versions are immutable/,
    'a foreign purge task id must not exempt');

  // GUC set to THIS application's own purge task while the task is
  // merely PENDING (created, not executing under a live lease):
  // still blocked. Only the purge function's own validated execution
  // context (task RUNNING/VERIFYING) may delete published rows.
  await expectRequest(200, '/apps/' + app.id, { method: 'DELETE', token });
  const ownTask = await expectRequest(201, '/apps/' + app.id + '/purge-tasks', {
    method: 'POST', token, body: {},
  });
  error = await attempt(async (client) => {
    await client.query(`SELECT set_config('suzubase.purge_task_id', $1, true)`, [ownTask.id]);
    return deletePublished(client);
  });
  assert.match(String(error && error.message), /published automation versions are immutable/,
    'a merely-PENDING own purge task must not exempt');

  // Control: a draft version deletes normally, no GUC involved.
  await withAdmin(async (client) => {
    await client.query(
      `INSERT INTO automation_rule_versions
         (tenant_id, app_id, rule_id, version, schema_version, trigger_json, condition_json, actions_json, status, created_by)
       VALUES ($1, $2, $3, 2, 1, '{}'::jsonb, '{}'::jsonb, '[]'::jsonb, 'draft', $4)`,
      [identity.tenantId, app.id, seeded.ruleId, identity.userId]);
  });
  const draftDelete = await attempt((client) => client.query(
    `DELETE FROM automation_rule_versions
      WHERE tenant_id = $1 AND app_id = $2 AND rule_id = $3 AND version = 2`, scope));
  assert.ok(!(draftDelete instanceof Error),
    'draft version delete must succeed, got: ' + (draftDelete && draftDelete.message));
});

test('B7-PURGE-03: a plain application without automation purges to COMPLETED', async () => {
  const identity = await provision({ canManageRecycleBin: true, isAdmin: true });
  const token = await login(identity);
  const app = await createApp(token);
  const { done } = await purgeApp(token, app.id);
  assert.equal(done.status, 'COMPLETED', 'purge of a plain app completes');
  const remaining = await withAdmin(async (db) => {
    const { rows } = await db.query(
      'SELECT count(*)::int AS n FROM apps WHERE tenant_id = $1 AND id = $2',
      [identity.tenantId, app.id]);
    return rows[0].n;
  });
  assert.equal(remaining, 0, 'application row is gone after purge');
});

test('B7-PURGE-04: the deployed functions carry the purge-task binding', async () => {
  const definitions = await withAdmin(async (db) => {
    const { rows } = await db.query(
      `SELECT
         pg_get_functiondef('public.purge_application_data(uuid, uuid, uuid, uuid)'::regprocedure) AS purge_def,
         pg_get_functiondef('public.prevent_published_automation_version_mutation()'::regprocedure) AS trigger_def`);
    return rows[0];
  });
  assert.ok(definitions.purge_def.includes("set_config('suzubase.purge_task_id'"),
    'purge_application_data binds suzubase.purge_task_id');
  assert.ok(definitions.trigger_def.includes("current_setting('suzubase.purge_task_id'"),
    'trigger function consults suzubase.purge_task_id');
  assert.ok(definitions.trigger_def.includes('app_purge_tasks'),
    'trigger exemption is bound to a live app_purge_tasks row');
});
