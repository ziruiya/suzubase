const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const { addField, createApp, expectRequest, login, provision, publish } = require('./support.cjs');

test('selector candidate lists filter options and reject out-of-list record writes', async () => {
  const owner = await provision();
  const other = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const { id: appId } = await createApp(token);
  const request = (status, method, path, body) => expectRequest(status, '/apps/' + appId + path, { method, token, body });
  const restricted = await addField(token, appId, 'assignee', 'user');
  const edit = (status, candidates) => request(status, 'PATCH', '/draft/fields/' + restricted.fieldId,
    { attributes: candidates ? { selectorCandidates: candidates } : null });
  await publish(token, appId);
  const before = await request(200, 'GET', '/selector-options');
  assert.deepEqual(new Set(before.user.map(({ id }) => id)), new Set([owner.userId, other.userId]));
  const existing = await request(201, 'POST', '/records', { data: { [restricted.fieldId]: owner.userId } });

  await edit(200, [owner.userId]);
  assert.deepEqual(await request(200, 'GET', '/selector-options'), before);
  await publish(token, appId);
  const restrictedOptions = await request(200, 'GET', '/selector-options');
  assert.deepEqual(restrictedOptions.user.map(({ id }) => id), [owner.userId]);
  assert.deepEqual(restrictedOptions.byField[restricted.fieldId], restrictedOptions.user);
  await request(400, 'POST', '/records', { data: { [restricted.fieldId]: other.userId } });
  await request(201, 'POST', '/records', { data: { [restricted.fieldId]: owner.userId } });
  await request(400, 'PUT', '/records/' + existing.id, {
    revision: existing.revision, data: { [restricted.fieldId]: other.userId },
  });

  const unrestricted = await addField(token, appId, 'observer', 'user');
  await publish(token, appId);
  const mixed = await request(200, 'GET', '/selector-options');
  assert.deepEqual(mixed.user, before.user);
  assert.deepEqual(mixed.byField[restricted.fieldId], restrictedOptions.user);
  await request(201, 'POST', '/records', {
    data: { [restricted.fieldId]: owner.userId, [unrestricted.fieldId]: other.userId },
  });
  await request(400, 'POST', '/records', {
    data: { [restricted.fieldId]: other.userId, [unrestricted.fieldId]: other.userId },
  });
  await edit(200, null);
  await publish(token, appId);
  assert.deepEqual(await request(200, 'GET', '/selector-options'), before);
  await request(200, 'PUT', '/records/' + existing.id, {
    revision: existing.revision, data: { [restricted.fieldId]: other.userId },
  });
});

test('publish rejects invalid selector candidate lists in draft definitions', async () => {
  const owner = await provision();
  const token = await login(owner);
  const { id: appId } = await createApp(token);
  const request = (status, method, path, body) => expectRequest(status, '/apps/' + appId + path, { method, token, body });
  const assignee = await addField(token, appId, 'assignee', 'user');
  const title = await addField(token, appId, 'title', 'text');
  const edit = (field, status, ids) => request(status, 'PATCH', '/draft/fields/' + field.fieldId,
    { attributes: { selectorCandidates: ids } });
  await edit(assignee, 400, []);
  await edit(title, 400, [owner.userId]);
  await edit(assignee, 200, [randomUUID()]);
  const assertBlocked = async (field) => {
    const result = await request(409, 'POST', '/publish');
    assert.ok(result.problems.some(({ fieldId, dependency }) => fieldId === field.fieldId && dependency === 'attributes'));
  };
  await assertBlocked(assignee);
  await edit(assignee, 200, [owner.userId]);
  const team = await addField(token, appId, 'team', 'group');
  await edit(team, 200, [owner.userId]);
  await assertBlocked(team);
  await request(200, 'PATCH', '/draft/fields/' + team.fieldId, { attributes: null });

  // Inject invalid stored attributes to exercise publish independently of draft input validation.
  const admin = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await admin.connect();
  try {
    await admin.query('UPDATE fields SET attributes = $1 WHERE tenant_id = $2 AND app_id = $3 AND field_id = $4',
      [JSON.stringify({ selectorCandidates: [owner.userId] }), owner.tenantId, appId, title.fieldId]);
  } finally {
    await admin.end();
  }
  await assertBlocked(title);
});
