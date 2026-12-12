// N4 directed tests:
//  - N1-20 (segment 1): global-search scope designation at the INDEX
//    layer -- app-level and space-level exclusion, restore, audit.
//  - N1-16 (segment 1): member time-format override (profile API) and
//    the CSV 'local' export face (member effective time zone + format).
//  - N1-17 (segment 2): feature gates (plan B) -- registry factory
//    states, tenant overrides, preview semantics, audit, admin gate.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Client } = require('pg');
const { addField, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

const req = (status, method, path, options = {}) => expectRequest(status, path, { method, ...options });

async function auditCount(tenantId, action) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query(
      'SELECT count(*)::int AS n FROM tenant_audit_events WHERE tenant_id = $1 AND action = $2',
      [tenantId, action]);
    return rows[0].n;
  } finally { await client.end(); }
}

async function sync(token) {
  return req(200, 'POST', '/search/admin/sync', { token, body: {} });
}

async function searchCount(token, q) {
  const result = await req(200, 'GET', '/search/global?q=' + encodeURIComponent(q), { token });
  return { count: Number(result.count), items: result.items };
}

async function appWithRecord(token, code, term, extra = {}) {
  const app = await req(201, 'POST', '/apps', { token, body: { code, name: 'App ' + code, ...extra } });
  // searchMode: 'name' makes the field project into the search index.
  const field = await req(201, 'POST', '/apps/' + app.id + '/fields', {
    token, body: { code: 'title', name: 'title', type: 'text', searchMode: 'name' },
  });
  await publish(token, app.id);
  const record = await req(201, 'POST', '/apps/' + app.id + '/records', {
    token, body: { data: { [field.fieldId]: term } },
  });
  return { app, field, record };
}

test('N4-20-A app-level search exclusion removes and restores index documents', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const { app } = await appWithRecord(token, 'n4scopea', 'n4scopealpha');
  const other = await appWithRecord(token, 'n4scopea2', 'n4scopealpha');
  await sync(token);
  const before = await searchCount(token, 'n4scopealpha');
  assert.equal(before.count, 2, 'both applications indexed by default');

  const saved = await req(200, 'PATCH', '/apps/' + app.id + '/settings', {
    token, body: { searchExcluded: true },
  });
  assert.equal(saved.searchExcluded, true);
  await sync(token);
  const excluded = await searchCount(token, 'n4scopealpha');
  assert.equal(excluded.count, 1, 'excluded application leaves the index even for an administrator');
  assert.equal(excluded.items[0].appId, other.app.id);

  await req(200, 'PATCH', '/apps/' + app.id + '/settings', { token, body: { searchExcluded: false } });
  await sync(token);
  const restored = await searchCount(token, 'n4scopealpha');
  assert.equal(restored.count, 2, 'restoring the designation re-indexes the application');
  assert.ok(await auditCount(owner.tenantId, 'app.search-scope.update') >= 2, 'both changes audited');
});

test('N4-20-B space-level search exclusion covers its applications', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const space = await req(201, 'POST', '/spaces', { token, body: { name: 'N4 Scope Space' } });
  const { app } = await appWithRecord(token, 'n4scopeb', 'n4scopebeta', { spaceId: space.id });
  await sync(token);
  assert.equal((await searchCount(token, 'n4scopebeta')).count, 1, 'indexed by default');

  const patched = await req(200, 'PATCH', '/spaces/' + space.id, { token, body: { searchExcluded: true } });
  assert.equal(patched.searchExcluded, true);
  await sync(token);
  assert.equal((await searchCount(token, 'n4scopebeta')).count, 0,
    'space exclusion removes its applications from the index');
  const settings = await req(200, 'GET', '/apps/' + app.id + '/settings', { token });
  assert.equal(settings.searchExcluded, false, 'the application-level flag is untouched');

  await req(200, 'PATCH', '/spaces/' + space.id, { token, body: { searchExcluded: false } });
  await sync(token);
  assert.equal((await searchCount(token, 'n4scopebeta')).count, 1, 'restore re-indexes');
  assert.ok(await auditCount(owner.tenantId, 'space.search-scope.update') >= 2, 'both changes audited');
});

test('N4-16-A member time-format override round-trips through the profile API', async () => {
  const owner = await provision();
  const token = await login(owner);
  const initial = await req(200, 'GET', '/auth/profile', { token });
  assert.equal(initial.timeFormat, '24h', 'platform default applies without an override');
  assert.equal(initial.memberTimeFormat, null);

  const saved = await req(200, 'PUT', '/auth/profile/locale', { token, body: { timeFormat: '12h' } });
  assert.equal(saved.timeFormat, '12h');
  assert.equal(saved.memberTimeFormat, '12h');
  const profile = await req(200, 'GET', '/auth/profile', { token });
  assert.equal(profile.timeFormat, '12h');
  assert.equal(profile.memberTimeFormat, '12h');

  const rejected = await request('/auth/profile/locale', { method: 'PUT', token, body: { timeFormat: '13h' } });
  assert.equal(rejected.status, 400, 'invalid time format rejected');

  const cleared = await req(200, 'PUT', '/auth/profile/locale', { token, body: { timeFormat: null } });
  assert.equal(cleared.timeFormat, '24h', 'clearing the override restores the default');
  assert.equal(cleared.memberTimeFormat, null);

  const other = await provision({ tenantId: owner.tenantId });
  const otherToken = await login(other);
  const otherProfile = await req(200, 'GET', '/auth/profile', { token: otherToken });
  assert.equal(otherProfile.timeFormat, '24h', 'overrides are per-member');
});

test('N4-16-B CSV local export follows the member effective locale, not the tenant zone', async () => {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token, 'n4csv');
  const at = await addField(token, app.id, 'at', 'datetime');
  await publish(token, app.id);
  await req(201, 'POST', '/apps/' + app.id + '/records', {
    token, body: { data: { [at.fieldId]: '2026-06-01T15:04:05Z' } },
  });
  const origin = process.env.TEST_API_URL ?? 'http://api:3000';
  const download = async () => {
    const response = await fetch(new URL('/apps/' + app.id + '/csv/export?dateFormat=local', origin), {
      headers: { Authorization: 'Bearer ' + token },
    });
    assert.equal(response.status, 200);
    return response.text();
  };

  // Default member: tenant zone (Asia/Tokyo) in 24h form.
  const baseline = await download();
  assert.match(baseline, /2026\/06\/02 00:04:05/, 'tenant zone applies by default: ' + baseline);
  assert.doesNotMatch(baseline, /PM/, 'no 12h marker by default');

  // Member override: UTC + 12h -- the exported face must follow.
  await req(200, 'PUT', '/auth/profile/locale', {
    token, body: { displayTimeZone: 'UTC', timeFormat: '12h' },
  });
  const overridden = await download();
  assert.match(overridden, /03:04:05 PM/, 'member zone + 12h form apply: ' + overridden);
  assert.doesNotMatch(overridden, /00:04:05/, 'tenant zone no longer applies');
});

test('N4-17-A feature gates: factory states, overrides, preview, audit, admin gate', async () => {
  const owner = await provision({ isAdmin: true });
  const adminToken = await login(owner);
  const member = await provision({ tenantId: owner.tenantId });
  const memberToken = await login(member);

  const forbidden = await request('/tenant/feature-gates', { token: memberToken });
  assert.equal(forbidden.status, 403, 'the administration view is administrator-only');

  const list = await req(200, 'GET', '/tenant/feature-gates', { token: adminToken });
  const gate = list.features.find(({ id }) => id === 'xw5-external-apps');
  assert.ok(gate, 'registered feature listed');
  assert.deepEqual(
    { factory: gate.factoryState, override: gate.overrideState, effective: gate.effectiveState },
    { factory: 'deferred', override: null, effective: 'deferred' });

  const availabilityOf = async (token) => {
    const view = await req(200, 'GET', '/tenant/feature-gates/availability', { token });
    return new Map(view.features.map((feature) => [feature.id, feature]));
  };
  assert.equal((await availabilityOf(adminToken)).get('xw5-external-apps').usable, false,
    'deferred is unusable even for administrators');

  const preview = await req(200, 'PUT', '/tenant/feature-gates/xw5-external-apps', {
    token: adminToken, body: { state: 'preview' },
  });
  assert.equal(preview.effectiveState, 'preview');
  assert.equal((await availabilityOf(adminToken)).get('xw5-external-apps').usable, true,
    'preview is usable by tenant administrators');
  assert.equal((await availabilityOf(memberToken)).get('xw5-external-apps').usable, false,
    'preview is not usable by ordinary members');

  const available = await req(200, 'PUT', '/tenant/feature-gates/xw5-external-apps', {
    token: adminToken, body: { state: 'available' },
  });
  assert.equal(available.effectiveState, 'available');
  assert.equal((await availabilityOf(memberToken)).get('xw5-external-apps').usable, true,
    'available is usable by members');

  const cleared = await req(200, 'PUT', '/tenant/feature-gates/xw5-external-apps', {
    token: adminToken, body: { state: null },
  });
  assert.equal(cleared.overrideState, null);
  assert.equal(cleared.effectiveState, 'deferred', 'clearing restores the factory state');

  const memberWrite = await request('/tenant/feature-gates/xw5-external-apps', {
    method: 'PUT', token: memberToken, body: { state: 'available' },
  });
  assert.equal(memberWrite.status, 403, 'members cannot change gate states');
  const unknown = await request('/tenant/feature-gates/no-such-feature', {
    method: 'PUT', token: adminToken, body: { state: 'available' },
  });
  assert.equal(unknown.status, 404, 'unregistered features are rejected');
  const invalid = await request('/tenant/feature-gates/xw5-external-apps', {
    method: 'PUT', token: adminToken, body: { state: 'on' },
  });
  assert.equal(invalid.status, 400, 'invalid states are rejected');

  const after = await req(200, 'GET', '/tenant/feature-gates', { token: adminToken });
  const other = after.features.find(({ id }) => id === 'xw10-workflow-diagram-states');
  assert.equal(other.overrideState, null, 'other features are untouched');
  assert.ok(await auditCount(owner.tenantId, 'feature-gate.state.update') >= 3,
    'state transitions are audited');
});
