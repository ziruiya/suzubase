const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createApp, expectRequest, login, provision, request } = require('./support.cjs');

test('customization history restores an immutable validated snapshot and audits rollback', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const app = await createApp(token, 'custom-history');
  const original = 'document.body.dataset.rollback = "original";';
  const changed = 'document.body.dataset.rollback = "changed";';
  const uploaded = await expectRequest(201, `/apps/${app.id}/customization/resources`, {
    method: 'POST', token, body: { name: 'rollback-test', kind: 'javascript', content: original },
  });
  await expectRequest(200, `/apps/${app.id}/customization/resources/${uploaded.id}`, {
    method: 'PATCH', token, body: { content: changed },
  });

  const versions = await expectRequest(200, `/apps/${app.id}/customization/resources/${uploaded.id}/versions`, { token });
  assert.deepEqual(versions.map(({ version }) => version), [2, 1]);
  assert.notEqual(versions[0].sha256, versions[1].sha256);

  const restored = await expectRequest(201, `/apps/${app.id}/customization/resources/${uploaded.id}/rollback`, {
    method: 'POST', token, body: { version: 1 },
  });
  assert.equal(restored.version, 3);
  assert.equal(restored.restoredVersion, 1);
  assert.equal(restored.sha256, versions[1].sha256);

  const sessionId = 'custom-history-session-0001';
  const bootstrap = await expectRequest(200,
    `/apps/${app.id}/customization/bootstrap?session=${sessionId}`, { token });
  assert.equal(bootstrap.resources.find(({ id }) => id === uploaded.id).content, original);
  const audit = await request('/tenant/audit-events?action=app.customization_resource.rollback', { token });
  assert.equal(audit.status, 200);
  assert.ok(audit.body.items.some(({ action, detail }) =>
    action === 'app.customization_resource.rollback' && detail.restoredVersion === 1 && detail.version === 3));
});
