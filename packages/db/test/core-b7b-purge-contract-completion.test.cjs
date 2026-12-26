'use strict';
// CORE-B7B regression (filings F1+F2 of
// CORE-B7-REVIEW-VERDICT-20261225.md; batch 7 closed
// PASS_WITH_FILING on the strength of these two items):
//   F1 -- ten foreign keys whose child tables never entered the
//        purge contract of migration 0076: ai_analysis_runs,
//        ai_proposals, ai_review_runs, app_customization_resources,
//        migration_audit_log, authentication.migration_tokens and
//        workflow_comments (four keys). The batch-7 reviewer proved
//        on a live database that an application carrying rows in
//        these tables still failed product purge with
//        FAILED_RETRYABLE, workflow_comments_record_fk raising at
//        the records delete. Migration 0145 adds all seven tables
//        to purge_application_data's delete set and to
//        purge_application_verify's surface list -- plus the one
//        second-level child the verdict's "rest of the flagged FK
//        surface" covers: app_customization_resource_versions
//        (0084), which FK-references app_customization_resources
//        and would otherwise block the resources delete the same
//        way.
//   F2 -- the batch-7 trigger exemption (0134) checked only that
//        the named purge task is RUNNING/VERIFYING for the same
//        tenant+app; reviewer probe X4b showed a task whose lease
//        had expired an hour earlier still exempted a
//        published-version DELETE. Migration 0145 adds
//        lease_expires_at > clock_timestamp() to the exemption.
// These tests pin:
//   B7B-PURGE-01  shape A (the reviewer's application A): an app
//                carrying ONLY contract-external rows purges to
//                COMPLETED, every one of the seven surfaces at zero.
//   B7B-PURGE-02  shape B (the reviewer's application B): the same
//                rows on top of a published automation graph (the
//                batch-7 shape) also purge to COMPLETED.
//   B7B-PURGE-03  the F2 boundary: a RUNNING task with an expired
//                lease no longer exempts a published-version
//                DELETE; the same task with a live lease still does;
//                a merely PENDING task and a plain DELETE stay
//                blocked.
//   B7B-PURGE-04  definition pin: the deployed functions carry the
//                seven new deletes, the seven verify surfaces and
//                the lease-expiry condition.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID, randomBytes } = require('node:crypto');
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

const countTargetFor = (tenantId, appId, table) => withAdmin(async (db) => {
  const { rows } = await db.query(
    'SELECT count(*)::int AS n FROM ' + table + ' WHERE tenant_id = $1 AND target_app_id = $2',
    [tenantId, appId]);
  return rows[0].n;
});

// The two migration-channel tables are keyed by import_job_id; count
// the rows belonging to this application's import jobs.
const countViaJobsFor = (tenantId, appId, table) => withAdmin(async (db) => {
  const { rows } = await db.query(
    'SELECT count(*)::int AS n FROM ' + table + ' m WHERE m.tenant_id = $1 ' +
    'AND m.import_job_id IN (SELECT id FROM import_jobs WHERE tenant_id = $1 AND target_app_id = $2)',
    [tenantId, appId]);
  return rows[0].n;
});

// Seeds, directly in SQL, the full contract-external shape: a minimal
// workflow graph with approval comments hanging off an event, an
// action and a countersign instance (plus a correction row riding
// the self-FK), one row in each AI surface, one customization
// resource, and an import job with its audit-log and token children.
async function seedContractExternal({ tenantId, appId, actorId, recordId }) {
  const workflowId = randomUUID();
  const stateA = randomUUID();
  const stateB = randomUUID();
  const actionId = randomUUID();
  const eventId = randomUUID();
  const countersignId = randomUUID();
  const commentEvent = randomUUID();
  const commentAction = randomUUID();
  const commentCountersign = randomUUID();
  const commentCorrection = randomUUID();
  const importJobId = randomUUID();
  await withAdmin(async (client) => {
    await client.query('BEGIN');
    try {
      await client.query(
        `INSERT INTO workflow_definitions (tenant_id, app_id, id, version, status)
         VALUES ($1, $2, $3, 1, 'published')`,
        [tenantId, appId, workflowId]);
      await client.query(
        `INSERT INTO workflow_states (tenant_id, app_id, workflow_id, id, code, name, terminal, initial, assignees)
         VALUES ($1, $2, $3, $4, 'draft', 'Draft', false, true, '[]'::jsonb),
                ($1, $2, $3, $5, 'done', 'Done', true, false, '[]'::jsonb)`,
        [tenantId, appId, workflowId, stateA, stateB]);
      await client.query(
        `INSERT INTO workflow_actions
           (tenant_id, app_id, workflow_id, id, name, from_state_id, to_state_id, condition_expr, assignee_rule)
         VALUES ($1, $2, $3, $4, 'approve', $5, $6, '{}'::jsonb, '{}'::jsonb)`,
        [tenantId, appId, workflowId, actionId, stateA, stateB]);
      await client.query(
        `INSERT INTO record_workflow_state (tenant_id, app_id, record_id, workflow_id, workflow_version, state_id, revision)
         VALUES ($1, $2, $3, $4, 1, $5, 1)`,
        [tenantId, appId, recordId, workflowId, stateA]);
      await client.query(
        `INSERT INTO workflow_countersign_instances
           (tenant_id, app_id, id, record_id, workflow_id, action_id, from_state_id, executor_ids, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, '[]'::jsonb, 'open', $8)`,
        [tenantId, appId, countersignId, recordId, workflowId, actionId, stateA, actorId]);
      await client.query(
        `INSERT INTO record_events
           (tenant_id, app_id, event_id, record_id, record_revision, schema_version, actor_id, source, kind, changes)
         VALUES ($1, $2, $3, $4, 9101, 1, $5, 'api', 'record.updated', '{}'::jsonb)`,
        [tenantId, appId, eventId, recordId, actorId]);
      await client.query(
        `INSERT INTO workflow_comments
           (tenant_id, app_id, record_id, id, workflow_id, action_id, event_id, countersign_instance_id, author_id, body)
         VALUES ($1, $2, $3, $4, $5, NULL, $6, NULL, $7, 'event-linked approval comment'),
                ($1, $2, $3, $8, $5, $9, NULL, NULL, $7, 'action-linked approval comment'),
                ($1, $2, $3, $10, $5, NULL, NULL, $11, $7, 'countersign-linked approval comment')`,
        [tenantId, appId, recordId, commentEvent, workflowId, eventId, actorId,
         commentAction, actionId, commentCountersign, countersignId]);
      await client.query(
        `INSERT INTO workflow_comments
           (tenant_id, app_id, record_id, id, workflow_id, author_id, body, correction_of, correction_reason)
         VALUES ($1, $2, $3, $4, $5, $6, 'correction of the event-linked comment', $7, 'typo')`,
        [tenantId, appId, recordId, commentCorrection, workflowId, actorId, commentEvent]);
      await client.query(
        `INSERT INTO ai_analysis_runs (tenant_id, app_id, created_by, filter, sample_count, aggregates, report, actions)
         VALUES ($1, $2, $3, '{}'::jsonb, 1, '{}'::jsonb, 'b7b fixture analysis', '[]'::jsonb)`,
        [tenantId, appId, actorId]);
      await client.query(
        `INSERT INTO ai_review_runs (tenant_id, app_id, created_by, items, stats)
         VALUES ($1, $2, $3, '[]'::jsonb, '{}'::jsonb)`,
        [tenantId, appId, actorId]);
      await client.query(
        `INSERT INTO ai_proposals (tenant_id, id, kind, feature_id, target_app_id, title, status, created_by)
         VALUES ($1, $2, 'app-structure', 'app-review', $3, 'b7b fixture proposal', 'draft', $4)`,
        [tenantId, randomUUID(), appId, actorId]);
      const resourceId = randomUUID();
      const resourceSha = randomBytes(32).toString('hex');
      await client.query(
        `INSERT INTO app_customization_resources
           (tenant_id, app_id, id, name, kind, mime_type, content, sha256, created_by, updated_by)
         VALUES ($1, $2, $3, 'b7b.css', 'css', 'text/css', 'body{}', $4, $5, $5)`,
        [tenantId, appId, resourceId, resourceSha, actorId]);
      await client.query(
        `INSERT INTO app_customization_resource_versions
           (tenant_id, app_id, resource_id, version, kind, mime_type, content, sha256, created_by)
         VALUES ($1, $2, $3, 1, 'css', 'text/css', 'body{}', $4, $5)`,
        [tenantId, appId, resourceId, resourceSha, actorId]);
      await client.query(
        `INSERT INTO import_jobs (tenant_id, id, created_by, package_sha256, package_bytes, status, target_app_id)
         VALUES ($1, $2, $3, $4, 1, 'activated', $5)`,
        [tenantId, importJobId, actorId, 'b7b-package-' + importJobId, appId]);
      await client.query(
        `INSERT INTO migration_audit_log (tenant_id, id, import_job_id, target_app_id, operator_id, action, object_type)
         VALUES ($1, $2, $3, $4, $5, 'import.execute', 'application')`,
        [tenantId, randomUUID(), importJobId, appId, actorId]);
      await client.query(
        `INSERT INTO authentication.migration_tokens
           (tenant_id, id, import_job_id, target_app_id, issued_by, secret_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, now() + interval '1 hour')`,
        [tenantId, randomUUID(), importJobId, appId, actorId, 'b7b-secret-' + randomBytes(16).toString('hex')]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
}

// The batch-7 published-automation shape, re-seeded here so shape B
// carries it alongside the contract-external rows.
async function seedPublishedAutomation({ tenantId, appId, actorId, recordId }) {
  const ruleId = randomUUID();
  const eventId = randomUUID();
  const runId = randomUUID();
  const actionId = randomUUID();
  await withAdmin(async (client) => {
    await client.query('BEGIN');
    try {
      await client.query(
        `INSERT INTO automation_rules (tenant_id, app_id, id, name, current_version, enabled, created_by)
         VALUES ($1, $2, $3, 'B7B fixture rule', 1, true, $4)`,
        [tenantId, appId, ruleId, actorId]);
      await client.query(
        `INSERT INTO automation_rule_versions
           (tenant_id, app_id, rule_id, version, schema_version, trigger_json, condition_json, actions_json, status, created_by, published_by, published_at)
         VALUES ($1, $2, $3, 1, 1, '{}'::jsonb, '{}'::jsonb, '[]'::jsonb, 'published', $4, $4, now())`,
        [tenantId, appId, ruleId, actorId]);
      await client.query(
        `INSERT INTO record_events
           (tenant_id, app_id, event_id, record_id, record_revision, schema_version, actor_id, source, kind, changes)
         VALUES ($1, $2, $3, $4, 9102, 1, $5, 'api', 'record.created', '{}'::jsonb)`,
        [tenantId, appId, eventId, recordId, actorId]);
      await client.query(
        `INSERT INTO outbox (tenant_id, app_id, event_id, topic) VALUES ($1, $2, $3, 'record.created')`,
        [tenantId, appId, eventId]);
      await client.query(
        `INSERT INTO automation_runs
           (tenant_id, app_id, id, rule_id, rule_version, event_id, trigger_identity, idempotency_key,
            record_id, root_causation_id, causation_depth, status)
         VALUES ($1, $2, $3, $4, 1, $5, 'b7b-fixture', $6, $7, $8, 1, 'SUCCEEDED')`,
        [tenantId, appId, runId, ruleId, eventId, `b7b-run-${runId}`, recordId, randomUUID()]);
      await client.query(
        `INSERT INTO automation_run_actions
           (tenant_id, app_id, run_id, action_id, position, status, idempotency_key)
         VALUES ($1, $2, $3, $4, 0, 'SUCCEEDED', $5)`,
        [tenantId, appId, runId, actionId, `b7b-action-${actionId}`]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
  return { ruleId };
}

async function buildAppWithRecord() {
  const identity = await provision({ canManageRecycleBin: true, isAdmin: true });
  const token = await login(identity);
  const app = await createApp(token);
  const field = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  const record = await expectRequest(201, `/apps/${app.id}/records`, {
    method: 'POST', token, body: { data: { [field.fieldId]: '契約外子表あり' } },
  });
  return { identity, token, app, record };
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

async function assertContractExternalZero(tenantId, appId) {
  for (const table of ['workflow_comments', 'ai_analysis_runs', 'ai_review_runs',
    'app_customization_resources', 'app_customization_resource_versions']) {
    assert.equal(await countFor(tenantId, appId, table), 0, table + ' rows remain after purge');
  }
  assert.equal(await countTargetFor(tenantId, appId, 'ai_proposals'), 0,
    'ai_proposals rows remain after purge');
  assert.equal(await countTargetFor(tenantId, appId, 'import_jobs'), 0,
    'import_jobs rows remain after purge');
  for (const table of ['migration_audit_log', 'authentication.migration_tokens']) {
    assert.equal(await countViaJobsFor(tenantId, appId, table), 0, table + ' rows remain after purge');
  }
}

async function assertAppGone(tenantId, appId, token) {
  const remaining = await withAdmin(async (db) => {
    const { rows } = await db.query(
      'SELECT count(*)::int AS n FROM apps WHERE tenant_id = $1 AND id = $2',
      [tenantId, appId]);
    return rows[0].n;
  });
  assert.equal(remaining, 0, 'application row is gone after purge');
  const gone = await request(`/apps/${appId}`, { token });
  assert.equal(gone.status, 404, 'purged application must not be fetchable');
}

test('B7B-PURGE-01: an application carrying only contract-external rows purges to COMPLETED', async () => {
  const { identity, token, app, record } = await buildAppWithRecord();
  await seedContractExternal({
    tenantId: identity.tenantId, appId: app.id, actorId: identity.userId, recordId: record.id,
  });

  // Preconditions: every contract-external surface carries rows.
  assert.equal(await countFor(identity.tenantId, app.id, 'workflow_comments'), 4,
    'workflow comments are seeded (event/action/countersign/correction)');
  assert.equal(await countFor(identity.tenantId, app.id, 'ai_analysis_runs'), 1);
  assert.equal(await countFor(identity.tenantId, app.id, 'ai_review_runs'), 1);
  assert.equal(await countFor(identity.tenantId, app.id, 'app_customization_resources'), 1);
  assert.equal(await countFor(identity.tenantId, app.id, 'app_customization_resource_versions'), 1,
    'the second-level child of the customization surface is seeded');
  assert.equal(await countTargetFor(identity.tenantId, app.id, 'ai_proposals'), 1);
  assert.equal(await countTargetFor(identity.tenantId, app.id, 'import_jobs'), 1);
  assert.equal(await countViaJobsFor(identity.tenantId, app.id, 'migration_audit_log'), 1);
  assert.equal(await countViaJobsFor(identity.tenantId, app.id, 'authentication.migration_tokens'), 1);
  assert.equal(await countFor(identity.tenantId, app.id, 'automation_rule_versions'), 0,
    'shape A carries no automation (control separation from shape B)');

  const { done } = await purgeApp(token, app.id);
  assert.equal(done.status, 'COMPLETED',
    'purge of an app with only contract-external rows completes');
  await assertContractExternalZero(identity.tenantId, app.id);
  await assertAppGone(identity.tenantId, app.id, token);
});

test('B7B-PURGE-02: contract-external rows on a published-automation application purge to COMPLETED', async () => {
  const { identity, token, app, record } = await buildAppWithRecord();
  await seedPublishedAutomation({
    tenantId: identity.tenantId, appId: app.id, actorId: identity.userId, recordId: record.id,
  });
  await seedContractExternal({
    tenantId: identity.tenantId, appId: app.id, actorId: identity.userId, recordId: record.id,
  });

  assert.equal(await countFor(identity.tenantId, app.id, 'automation_rule_versions'), 1,
    'published version row is seeded');
  assert.equal(await countFor(identity.tenantId, app.id, 'workflow_comments'), 4,
    'workflow comments are seeded');

  const { done } = await purgeApp(token, app.id);
  assert.equal(done.status, 'COMPLETED',
    'purge of the composite app (published automation + contract-external rows) completes');
  for (const table of ['automation_rule_versions', 'automation_rules', 'automation_runs',
    'automation_run_actions', 'records', 'record_events', 'outbox']) {
    assert.equal(await countFor(identity.tenantId, app.id, table), 0,
      table + ' rows remain after purge');
  }
  await assertContractExternalZero(identity.tenantId, app.id);
  await assertAppGone(identity.tenantId, app.id, token);
});

// Runs one statement in its own transaction and returns the error (or
// null on success), always rolling back.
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

test('B7B-PURGE-03: the trigger exemption requires a live (unexpired) purge lease', async () => {
  const { identity, token, app, record } = await buildAppWithRecord();
  const seeded = await seedPublishedAutomation({
    tenantId: identity.tenantId, appId: app.id, actorId: identity.userId, recordId: record.id,
  });
  const scope = [identity.tenantId, app.id, seeded.ruleId];
  const deletePublished = (client) => client.query(
    `DELETE FROM automation_rule_versions
      WHERE tenant_id = $1 AND app_id = $2 AND rule_id = $3 AND version = 1`, scope);
  const withGuc = (taskId) => async (client) => {
    await client.query(`SELECT set_config('suzubase.purge_task_id', $1, true)`, [taskId]);
    return deletePublished(client);
  };

  // Plain DELETE: blocked (protection itself unchanged).
  let error = await attempt(deletePublished);
  assert.match(String(error && error.message), /published automation versions are immutable/,
    'plain DELETE of a published version must raise');

  // This application's own purge task, merely PENDING: blocked.
  await expectRequest(200, '/apps/' + app.id, { method: 'DELETE', token });
  const task = await expectRequest(201, '/apps/' + app.id + '/purge-tasks', {
    method: 'POST', token, body: {},
  });
  error = await attempt(withGuc(task.id));
  assert.match(String(error && error.message), /published automation versions are immutable/,
    'a merely-PENDING own purge task must not exempt');

  // The same task forced RUNNING with its lease expired an hour ago
  // (reviewer probe X4b): blocked since migration 0145.
  await withAdmin(async (db) => {
    await db.query(
      `UPDATE app_purge_tasks
          SET status = 'RUNNING', lease_token = $3, lease_expires_at = clock_timestamp() - interval '1 hour'
        WHERE tenant_id = $1 AND id = $2`,
      [identity.tenantId, task.id, randomUUID()]);
  });
  error = await attempt(withGuc(task.id));
  assert.match(String(error && error.message), /published automation versions are immutable/,
    'a RUNNING task with an EXPIRED lease must not exempt (F2)');

  // The same task with a live lease: the exemption works as designed.
  // The positive control deletes a second published version that no
  // automation run references (version 1 is FK-pinned by the seeded
  // runs, which would mask the trigger outcome with an FK error).
  await withAdmin(async (db) => {
    await db.query(
      `INSERT INTO automation_rule_versions
         (tenant_id, app_id, rule_id, version, schema_version, trigger_json, condition_json, actions_json, status, created_by, published_by, published_at)
       VALUES ($1, $2, $3, 2, 1, '{}'::jsonb, '{}'::jsonb, '[]'::jsonb, 'published', $4, $4, now())`,
      [identity.tenantId, app.id, seeded.ruleId, identity.userId]);
    await db.query(
      `UPDATE app_purge_tasks
          SET lease_expires_at = clock_timestamp() + interval '1 hour'
        WHERE tenant_id = $1 AND id = $2`,
      [identity.tenantId, task.id]);
  });
  const allowed = await attempt(async (client) => {
    await client.query(`SELECT set_config('suzubase.purge_task_id', $1, true)`, [task.id]);
    return client.query(
      `DELETE FROM automation_rule_versions
        WHERE tenant_id = $1 AND app_id = $2 AND rule_id = $3 AND version = 2`, scope);
  });
  assert.ok(!(allowed instanceof Error),
    'a RUNNING task with a live lease must exempt, got: ' + (allowed && allowed.message));
});

test('B7B-PURGE-04: the deployed functions carry the contract completion and the lease check', async () => {
  const definitions = await withAdmin(async (db) => {
    const { rows } = await db.query(
      `SELECT
         pg_get_functiondef('public.purge_application_data(uuid, uuid, uuid, uuid)'::regprocedure) AS purge_def,
         pg_get_functiondef('public.purge_application_verify(uuid, uuid, uuid, uuid)'::regprocedure) AS verify_def,
         pg_get_functiondef('public.prevent_published_automation_version_mutation()'::regprocedure) AS trigger_def`);
    return rows[0];
  });
  for (const fragment of [
    'DELETE FROM workflow_comments', 'DELETE FROM ai_analysis_runs',
    'DELETE FROM ai_review_runs', 'DELETE FROM ai_proposals',
    'DELETE FROM app_customization_resources', 'DELETE FROM app_customization_resource_versions',
    'DELETE FROM migration_audit_log', 'DELETE FROM authentication.migration_tokens',
  ]) {
    assert.ok(definitions.purge_def.includes(fragment),
      'purge_application_data carries: ' + fragment);
  }
  for (const fragment of [
    'workflow_comments', 'ai_analysis_runs', 'ai_review_runs', 'app_customization_resources',
    'ai_proposals_as_target', 'migration_audit_log_for_app_jobs', 'migration_tokens_for_app_jobs',
  ]) {
    assert.ok(definitions.verify_def.includes(fragment),
      'purge_application_verify carries surface: ' + fragment);
  }
  assert.ok(definitions.trigger_def.includes('lease_expires_at > clock_timestamp()'),
    'trigger exemption checks lease expiry (F2)');
});
