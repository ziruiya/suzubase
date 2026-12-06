'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { addField, configureRuntime, createApp, expectRequest, login, provision, publish } = require('./support.cjs');

test('M-01 API shape: /notifications and portal notifications widget return sourceType and ruleKey consistently', async () => {
  configureRuntime();
  const { deliverNotifications } = require('../../../apps/api/dist/notification-worker.js');
  const systemSecret = process.env.SUZUBASE_SYSTEM_NOTIFICATION_SECRET;
  assert.ok(systemSecret, 'integration system notification credential must be configured');

  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'm01-shape');
  const kindField = await addField(token, app.id, 'kind', 'text');
  const user = [{ kind: 'user', id: owner.userId }];
  await publish(token, app.id);

  const rules = [
    {
      id: randomUUID(), enabled: true, trigger: 'created', recipients: user,
      conditions: [{ fieldId: kindField.fieldId, operator: 'eq', value: 'same-title' }],
      title: 'Deployment backup failed', body: 'Custom same-title body',
    },
    {
      id: randomUUID(), enabled: true, trigger: 'created', recipients: user,
      conditions: [{ fieldId: kindField.fieldId, operator: 'eq', value: 'same-body' }],
      title: 'Custom same-body title',
      body: 'A backup operation failed. Check deployment logs and local alerts for diagnostics.',
    },
    {
      id: randomUUID(), enabled: true, trigger: 'created', recipients: user,
      conditions: [{ fieldId: kindField.fieldId, operator: 'eq', value: 'record-default' }],
      title: 'Record notification', body: 'Custom record default body',
    },
    {
      id: randomUUID(), enabled: true, trigger: 'created', recipients: user,
      conditions: [{ fieldId: kindField.fieldId, operator: 'eq', value: 'business' }],
      title: 'Order approved', body: 'Order 42 was approved.',
    },
  ];
  await expectRequest(200, `/apps/${app.id}/notification-rules`, { token, method: 'PUT', body: { rules } });
  await publish(token, app.id);

  for (const value of ['same-title', 'same-body', 'record-default', 'business']) {
    await expectRequest(201, `/apps/${app.id}/records`, {
      token, method: 'POST', body: { data: { [kindField.fieldId]: value } },
    });
  }
  assert.equal((await deliverNotifications(owner, false)).inserted, 4);

  await expectRequest(201, '/notifications/system/deliver', {
    method: 'POST',
    headers: { 'x-suzubase-system-secret': systemSecret },
    body: {
      tenantId: owner.tenantId,
      sourceEventId: randomUUID(),
      dedupKey: `m01-backup:${randomUUID()}`,
      eventType: 'BACKUP_FAILED',
      occurredAt: new Date().toISOString(),
      targetRole: 'TENANT_ADMIN',
      payload: { operation: 'create', status: 'failed' },
    },
  });

  const list = await expectRequest(200, '/notifications', { token });
  assert.equal(list.items.length, 5);

  const home = await expectRequest(200, '/portals/home', { token });
  const widget = await expectRequest(201, `/portals/${home.portal.id}/widgets/home-notifications/data`, {
    token, method: 'POST', body: { source: 'published' },
  });
  assert.equal(widget.state, 'ok');
  assert.equal(widget.data.items.length, 5);
  assert.deepEqual(widget.data.items, list.items, 'portal notifications widget and /notifications must share exact item shape');

  const systemItem = list.items.find((item) => item.sourceType === 'SYSTEM');
  assert.ok(systemItem);
  assert.equal(systemItem.ruleKey, 'system:BACKUP_FAILED');
  assert.equal(systemItem.title, 'Deployment backup failed');

  const sameTitleItem = list.items.find((item) => item.body === 'Custom same-title body');
  assert.equal(sameTitleItem.sourceType, 'RECORD');
  assert.equal(sameTitleItem.title, 'Deployment backup failed');
  assert.equal(sameTitleItem.ruleKey, rules[0].id);

  const sameBodyItem = list.items.find((item) => item.title === 'Custom same-body title');
  assert.equal(sameBodyItem.sourceType, 'RECORD');
  assert.equal(sameBodyItem.ruleKey, rules[1].id);

  const recordDefaultItem = list.items.find((item) => item.title === 'Record notification');
  assert.equal(recordDefaultItem.sourceType, 'RECORD');
  assert.equal(recordDefaultItem.ruleKey, rules[2].id);

  const businessItem = list.items.find((item) => item.title === 'Order approved');
  assert.equal(businessItem.sourceType, 'RECORD');
  assert.equal(businessItem.ruleKey, rules[3].id);
});
