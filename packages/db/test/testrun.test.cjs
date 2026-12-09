const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const { addField, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

// TRACK-T counterexamples (design package A1): a draft automation that on
// record save would (a) create a record in another app, (b) notify the
// assignee, (c) call a webhook must, inside the preset-role test run,
// change NO formal-side counter, while the shadow action list itemises all
// three actions as not executed.
const emptyGroup = { operator: 'and', groups: [] };
const ruleConfig = (trigger, actions) => ({
  schemaVersion: 1, trigger,
  conditions: { eventSnapshot: emptyGroup, currentState: emptyGroup }, actions,
});

test('TRACK-T test run: shadow actions only, zero formal side effects, role-gated workflow, read-only lookup refs', async () => {
  const owner = await provision({ isAdmin: true });
  const recipient = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);

  // Target (master/ledger) app and source app with a lookup into it.
  const target = await createApp(token, 'tr-target');
  const tKey = await expectRequest(201, `/apps/${target.id}/fields`, {
    token, method: 'POST', body: { code: 'tr_code', name: 'tr_code', type: 'text', uniqueValue: true },
  });
  const tLabel = await addField(token, target.id, 'tr_label', 'text');
  await publish(token, target.id);

  const source = await createApp(token, 'tr-source');
  const title = await addField(token, source.id, 'tr_title', 'text');
  const assignee = await addField(token, source.id, 'tr_assignee', 'user');
  const local = await addField(token, source.id, 'tr_key', 'text');
  const copy = await addField(token, source.id, 'tr_copy', 'text');
  const lookupField = await expectRequest(201, `/apps/${source.id}/fields`, {
    token, method: 'POST', body: {
      code: 'tr_lookup', name: 'Lookup', type: 'lookup',
      lookup: { appId: target.id, keyFieldId: tKey.fieldId, localKeyFieldId: local.fieldId,
        copies: [{ sourceFieldId: tLabel.fieldId, targetFieldId: copy.fieldId }] },
    },
  });
  await publish(token, source.id);

  const post = (path, body, status = 201) => expectRequest(status, path, { token, method: 'POST', body });
  const targetRecord = await post(`/apps/${target.id}/records`, { data: { [tKey.fieldId]: 'EQ-1', [tLabel.fieldId]: '設備A' } });
  const formalRecord = await post(`/apps/${source.id}/records`, { data: { [title.fieldId]: '正式レコード', [local.fieldId]: 'EQ-1' } });

  // Webhook endpoint (never called by the test run).
  const endpoint = await post(`/apps/${source.id}/automation/webhook-endpoints`, {
    name: 'TR hook', url: 'https://example.com/hook', policy: 'AUTO_RETRY_AT_LEAST_ONCE', secret: 'track-t-secret-1',
  });
  await request(`/apps/${source.id}/automation/webhook-endpoints/${endpoint.id}/validate`, { token, method: 'POST' });

  // Automation rule: on record.created -> create record in target + notify + webhook.
  const base = `/apps/${source.id}/automation`;
  const saved = await post(`${base}/rules`, {
    name: 'TR on create',
    config: ruleConfig({ eventType: 'record.created' }, [
      { actionId: randomUUID(), type: 'CREATE_RECORD', targetAppId: target.id, targetFieldIds: [tLabel.fieldId],
        mappings: [{ targetFieldId: tLabel.fieldId, mode: 'source', sourceFieldId: title.fieldId }] },
      { actionId: randomUUID(), type: 'NOTIFY',
        notify: { recipientUserIds: [recipient.userId], title: '担当: {{' + title.fieldId + '}}', body: '確認してください' } },
      { actionId: randomUUID(), type: 'WEBHOOK', webhook: { endpointId: endpoint.id } },
    ]),
  });
  const version = saved.version.version;
  await post(`${base}/rules/${saved.rule.id}/grants`, {
    version, sourceAppId: source.id, readableFieldIds: [title.fieldId, assignee.fieldId],
    targetAppIds: [target.id], writableFieldIds: [tLabel.fieldId],
    allowedOperations: ['CREATE_RECORD', 'NOTIFY', 'WEBHOOK'],
  });
  const preflight = await post(`${base}/rules/${saved.rule.id}/preflight`, { version });
  assert.equal(preflight.publishable, true, JSON.stringify(preflight.findings));
  await post(`${base}/rules/${saved.rule.id}/publish`, { version });
  await post(`${base}/rules/${saved.rule.id}/enable`, { enabled: true });

  const sql = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await sql.connect();
  const counts = async () => {
    const one = async (query, params) => Number((await sql.query(query, params)).rows[0].n);
    return {
      targetRecords: await one('SELECT count(*) AS n FROM records WHERE tenant_id=$1 AND app_id=$2 AND deleted_at IS NULL', [owner.tenantId, target.id]),
      notifications: await one('SELECT count(*) AS n FROM notifications WHERE tenant_id=$1', [owner.tenantId]),
      webhookDeliveries: await one('SELECT count(*) AS n FROM automation_webhook_deliveries WHERE tenant_id=$1', [owner.tenantId]),
      outbox: await one('SELECT count(*) AS n FROM outbox WHERE tenant_id=$1 AND app_id=$2', [owner.tenantId, source.id]),
      automationRuns: await one('SELECT count(*) AS n FROM automation_runs WHERE tenant_id=$1 AND app_id=$2', [owner.tenantId, source.id]),
    };
  };
  try {
    const before = await counts();

    // --- test run session: default role is the preset submitter ---
    const tr = `/apps/${source.id}/testrun`;
    const opened = await post(`${tr}/session`, {});
    assert.equal(opened.session.role, 'submitter');
    assert.deepEqual(opened.records, []);

    const created = await post(`${tr}/records`, {
      data: { [title.fieldId]: '試し報修', [assignee.fieldId]: recipient.userId, [local.fieldId]: 'EQ-1' },
    });
    const kinds = created.actions.map((action) => action.kind).sort();
    assert.deepEqual(kinds, ['create_record', 'notify', 'webhook']);
    assert.ok(created.actions.every((action) => action.executed === false));
    const notifyAction = created.actions.find((action) => action.kind === 'notify');
    assert.equal(notifyAction.summary.title, '担当: 試し報修');
    assert.ok(notifyAction.summary.recipients.some((entry) => entry.userId === recipient.userId));
    const webhookAction = created.actions.find((action) => action.kind === 'webhook');
    assert.equal(webhookAction.summary.endpointUrl, 'https://example.com/hook');
    const createAction = created.actions.find((action) => action.kind === 'create_record');
    assert.equal(createAction.summary.targetAppId, target.id);

    const payload = await expectRequest(200, `${tr}/session`, { token });
    // Shadow space holds the source record plus the simulated target record.
    assert.equal(payload.records.length, 2);
    assert.ok(payload.records.some((record) => record.appId === target.id));
    // The test-run surface must not leak any formal business record.
    const payloadJson = JSON.stringify(payload);
    assert.ok(!payloadJson.includes(formalRecord.id), 'formal source record leaked into test run');
    assert.ok(!payloadJson.includes(targetRecord.id), 'formal target record leaked into test run');

    // --- counterexample counts: nothing formal moved ---
    assert.deepEqual(await counts(), before);

    // --- workflow inside the shadow space, role gated ---
    const shadow = payload.records.find((record) => record.appId === source.id);
    await post(`${tr}/records/${shadow.id}/transition`, { to: 'submitted' });
    const denied = await request(`${tr}/records/${shadow.id}/transition`, { token, method: 'POST', body: { to: 'approved' } });
    assert.equal(denied.status, 403, 'submitter must not approve');
    await expectRequest(200, `${tr}/session/role`, { token, method: 'PUT', body: { role: 'approver' } });
    await post(`${tr}/records/${shadow.id}/transition`, { to: 'approved' });
    await post(`${tr}/records/${shadow.id}/transition`, { to: 'completed' });
    const afterFlow = await expectRequest(200, `${tr}/session`, { token });
    assert.equal(afterFlow.records.find((record) => record.id === shadow.id).status, 'completed');
    assert.ok(afterFlow.actions.filter((action) => action.kind === 'workflow').length >= 3);
    assert.ok(afterFlow.actions.every((action) => action.executed === false));
    // Workflow transitions sent no notifications either.
    assert.deepEqual(await counts(), before);

    // --- lookup refs: read-only master data, id + label only ---
    const refs = await expectRequest(200, `${tr}/lookup-refs?fieldId=${lookupField.fieldId}`, { token });
    assert.equal(refs.readOnly, true);
    assert.ok(refs.items.some((item) => item.id === targetRecord.id && item.label === 'EQ-1'));
    assert.ok(refs.items.every((item) => Object.keys(item).sort().join(',') === 'id,label'));
    const notLookup = await request(`${tr}/lookup-refs?fieldId=${title.fieldId}`, { token });
    assert.equal(notLookup.status, 400);

    // --- closing the session wipes the shadow space ---
    await expectRequest(200, `${tr}/session`, { token, method: 'DELETE' });
    const gone = await request(`${tr}/session`, { token });
    assert.equal(gone.status, 404);
    const remaining = await sql.query('SELECT count(*) AS n FROM testrun_records WHERE tenant_id=$1', [owner.tenantId]);
    assert.equal(Number(remaining.rows[0].n), 0);
  } finally {
    await sql.end();
  }
});
