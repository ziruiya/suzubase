const assert = require('node:assert/strict');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, expectRequest, login, provision, publish, request } = require('./support.cjs');

async function req(status, method, path, options = {}) {
  const result = await request(path, { ...options, method });
  assert.equal(result.status, status, JSON.stringify(result.body));
  return result.body;
}

async function withSql(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function setup() {
  const admin = await provision({ isAdmin: true });
  const member = await provision({ tenantId: admin.tenantId });
  const outsider = await provision({ tenantId: admin.tenantId });
  return {
    admin, member, outsider,
    adminToken: await login(admin), memberToken: await login(member),
    outsiderToken: await login(outsider),
  };
}

const rich = (id, html, layout = { x: 0, y: 0, w: 12, h: 2 }) =>
  ({ instanceId: id, typeId: 'rich-text', config: { bodyHtml: html }, layout });
const recordList = (id, appId, extra = {}, layout = { x: 0, y: 0, w: 12, h: 6 }) =>
  ({ instanceId: id, typeId: 'record-list', config: { appId, ...extra }, layout });
const chartWidget = (id, appId, chartId, layout = { x: 0, y: 0, w: 6, h: 5 }) =>
  ({ instanceId: id, typeId: 'chart', config: { appId, chartId }, layout });
const onePage = (widgets) => [{ id: 'main', title: 'Main', widgets }];

async function homeView(token) {
  return expectRequest(200, '/portals/home', { token });
}
async function homeId(token) {
  return (await homeView(token)).portal.id;
}
async function getDraft(token, portalId) {
  return expectRequest(200, '/portals/' + portalId + '/draft', { token });
}
async function saveDraft(token, draft, pages, portalId) {
  await expectRequest(200, '/portals/' + portalId + '/draft', {
    method: 'PUT', token,
    body: { baseVersion: draft.version ?? draft.baseVersion, baseRevision: draft.revision, pages },
  });
  return getDraft(token, portalId);
}
async function publishPortal(token, portalId, status = 201) {
  return req(status, 'POST', '/portals/' + portalId + '/publish', { token, body: {} });
}
async function widgetData(status, token, portalId, instanceId, source = 'published') {
  return req(status, 'POST', '/portals/' + portalId + '/widgets/' + instanceId + '/data', {
    token, body: { source },
  });
}

async function makeApp(token, code, { spaceId, secretValue = '42' } = {}) {
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token, body: { code, name: 'App ' + code, ...(spaceId ? { spaceId, acceptRestrictedSpacePlacement: true } : {}) },
  });
  const title = await addField(token, app.id, 'title', 'text');
  const secret = await addField(token, app.id, 'secret', 'number');
  if (!spaceId) {
    // CORE-B1: spaceless apps now start shared; this suite's plain
    // apps are the no-grants control, so remove the creation preset.
    await expectRequest(200, '/apps/' + app.id + '/draft/acl', {
      method: 'PUT', token, body: { app: [], record: [], field: [] },
    });
  }
  await publish(token, app.id);
  const record = await expectRequest(201, '/apps/' + app.id + '/records', {
    method: 'POST', token, body: { data: { [title.fieldId]: 'row-' + code, [secret.fieldId]: secretValue } },
  });
  return { app, title, secret, record };
}

async function makeChart(token, app, groupField) {
  const saved = await expectRequest(201, '/apps/' + app.id + '/draft/charts', {
    method: 'POST', token,
    body: { name: 'By title', type: 'bar', groupBy: [{ fieldId: groupField.fieldId }], measures: [{ kind: 'count' }] },
  });
  const chartId = saved.charts[0].id;
  await publish(token, app.id);
  return chartId;
}

async function grantView(token, appId, userIds) {
  const app = userIds.map((id) => ({ action: 'view', subject: { kind: 'user', id } }));
  const record = userIds.map((id) => ({ action: 'view', subject: { kind: 'user', id }, conditions: [] }));
  await expectRequest(200, '/apps/' + appId + '/draft/acl', {
    method: 'PUT', token, body: { app, record, field: [] },
  });
  await publish(token, appId);
}

test('R4: home portal seeds once with the default blocks and renders for members', async () => {
  const ctx = await setup();
  const view = await homeView(ctx.memberToken);
  assert.equal(view.version, 1);
  const types = view.pages.flatMap((page) => page.widgets.map((widget) => widget.typeId));
  assert.deepEqual(types, ['announcements', 'process-inbox', 'notifications', 'space-list', 'app-grid']);
  await homeView(ctx.adminToken);
  const count = await withSql(async (client) => {
    const result = await client.query('SELECT count(*)::int AS n FROM portals WHERE tenant_id = $1', [ctx.admin.tenantId]);
    return result.rows[0].n;
  });
  assert.equal(count, 1, 'seed must be idempotent');
  const portalId = view.portal.id;
  const draft = await getDraft(ctx.adminToken, portalId);
  assert.equal(draft.version, null);
  assert.equal(draft.baseVersion, 1);
  // Non-admins cannot manage portals at all.
  await req(403, 'GET', '/portals/' + portalId + '/draft', { token: ctx.memberToken });
  await req(403, 'POST', '/portals', { token: ctx.memberToken, body: { name: 'Nope' } });
});

test('R4: draft validation fails closed; unknown types are preserved inert', async () => {
  const ctx = await setup();
  const portalId = await homeId(ctx.adminToken);
  let draft = await getDraft(ctx.adminToken, portalId);
  const put = (status, pages) => req(status, 'PUT', '/portals/' + portalId + '/draft', {
    token: ctx.adminToken,
    body: { baseVersion: draft.version ?? draft.baseVersion, baseRevision: draft.revision, pages },
  });
  // Unknown config key on a known type.
  await put(400, onePage([recordList('w1', 'x', { bogus: 1 })]));
  // Overlapping layout rectangles.
  await put(400, onePage([rich('w1', '<p>a</p>'), rich('w2', '<p>b</p>')]));
  // Oversized single config (>16KB).
  await put(400, onePage([rich('w1', '<p>' + 'x'.repeat(20000) + '</p>')]));
  // Below the registry minimum layout.
  await put(400, onePage([recordList('w1', 'x', {}, { x: 0, y: 0, w: 2, h: 6 })]));
  // Rich text is sanitized at save time.
  draft = await saveDraft(ctx.adminToken, draft,
    onePage([rich('w1', '<p>Hi</p><script>alert(1)</script>')]), portalId);
  const stored = draft.pages[0].widgets[0];
  assert.ok(!stored.config.bodyHtml.includes('<script'), 'script must be stripped at save');
  assert.ok(stored.config.bodyHtml.includes('Hi'));
  // Unknown (future) widget types survive a save verbatim and never render.
  const withFuture = onePage([
    rich('w1', '<p>Hi</p>'),
    { instanceId: 'future-1', typeId: 'future-thing', config: { anything: true }, layout: { x: 0, y: 2, w: 6, h: 2 } },
  ]);
  draft = await saveDraft(ctx.adminToken, draft, withFuture, portalId);
  assert.equal(draft.pages[0].widgets.length, 2);
  await publishPortal(ctx.adminToken, portalId);
  const view = await homeView(ctx.memberToken);
  assert.deepEqual(view.pages[0].widgets.map((widget) => widget.instanceId), ['w1'],
    'unknown widget types are never rendered');
});

test('R4: draft optimistic lock conflicts are 409', async () => {
  const ctx = await setup();
  const portalId = await homeId(ctx.adminToken);
  const draft = await getDraft(ctx.adminToken, portalId);
  const body = { baseVersion: draft.baseVersion, baseRevision: draft.revision, pages: onePage([rich('w1', '<p>v</p>')]) };
  await expectRequest(200, '/portals/' + portalId + '/draft', { method: 'PUT', token: ctx.adminToken, body });
  await req(409, 'PUT', '/portals/' + portalId + '/draft', { token: ctx.adminToken, body });
  await req(409, 'PUT', '/portals/' + portalId + '/draft', {
    token: ctx.adminToken, body: { ...body, baseVersion: 99, baseRevision: draft.revision + 1 },
  });
});

test('R4: publish precheck, publish and rollback copy semantics (M-03)', async () => {
  const ctx = await setup();
  const { app, title } = await makeApp(ctx.adminToken, 'r4-publish');
  const chartId = await makeChart(ctx.adminToken, app, title);
  const portalId = await homeId(ctx.adminToken);
  let draft = await getDraft(ctx.adminToken, portalId);
  // Draft may reference a missing chart (placeholder), publish may not.
  draft = await saveDraft(ctx.adminToken, draft, onePage([chartWidget('c1', app.id, 'missing-chart')]), portalId);
  const blocked = await publishPortal(ctx.adminToken, portalId, 422);
  assert.equal(blocked.problems[0].status, 'missing-target');
  draft = await saveDraft(ctx.adminToken, draft, onePage([chartWidget('c1', app.id, chartId)]), portalId);
  const published = await publishPortal(ctx.adminToken, portalId);
  assert.equal(published.published, 2);
  let versions = await expectRequest(200, '/portals/' + portalId + '/versions', { token: ctx.adminToken });
  assert.deepEqual(versions.map((row) => [row.version, row.status]), [[2, 'PUBLISHED'], [1, 'SUPERSEDED']]);
  // A second publish, then roll back to v2: it is COPIED into a new version.
  draft = await saveDraft(ctx.adminToken, await getDraft(ctx.adminToken, portalId),
    onePage([rich('t1', '<p>third</p>')]), portalId);
  await publishPortal(ctx.adminToken, portalId);
  const rolled = await expectRequest(201, '/portals/' + portalId + '/rollback', {
    method: 'POST', token: ctx.adminToken, body: { sourceVersion: 2 },
  });
  assert.equal(rolled.rolledBackFrom, 2);
  assert.equal(rolled.published, 4);
  const view = await homeView(ctx.adminToken);
  assert.equal(view.version, 4);
  assert.equal(view.pages[0].widgets[0].typeId, 'chart');
  versions = await expectRequest(200, '/portals/' + portalId + '/versions', { token: ctx.adminToken });
  const v4 = versions.find((row) => row.version === 4);
  assert.equal(v4.sourceVersion, 2);
  // The live version and unknown versions cannot be rollback sources.
  await req(422, 'POST', '/portals/' + portalId + '/rollback', { token: ctx.adminToken, body: { sourceVersion: 4 } });
  await req(422, 'POST', '/portals/' + portalId + '/rollback', { token: ctx.adminToken, body: { sourceVersion: 99 } });
});

test('R4-04: portal composition never widens access (space + app layers)', async () => {
  const ctx = await setup();
  // Private space + app, owned by the tenant admin (space creator).
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token: ctx.adminToken, body: { name: 'R4 Vault', visibility: 'members-only' },
  });
  const vault = await makeApp(ctx.adminToken, 'r4-vault', { spaceId: space.id });
  // Plain app with no grants for the member.
  const plain = await makeApp(ctx.adminToken, 'r4-plain');
  const portalId = await homeId(ctx.adminToken);
  const draft = await getDraft(ctx.adminToken, portalId);
  await saveDraft(ctx.adminToken, draft, onePage([
    recordList('vault-list', vault.app.id, {}, { x: 0, y: 0, w: 12, h: 6 }),
    recordList('plain-list', plain.app.id, {}, { x: 0, y: 6, w: 12, h: 6 }),
  ]), portalId);
  await publishPortal(ctx.adminToken, portalId);
  // Member: both widgets are filtered out of the view model entirely.
  const memberView = await homeView(ctx.memberToken);
  assert.deepEqual(memberView.pages[0].widgets, []);
  // …and the data endpoints answer 404 (existence is not leaked).
  await widgetData(404, ctx.memberToken, portalId, 'vault-list');
  await widgetData(404, ctx.memberToken, portalId, 'plain-list');
  // Admin (space creator) sees both with data.
  const adminView = await homeView(ctx.adminToken);
  assert.equal(adminView.pages[0].widgets.length, 2);
  const data = await widgetData(201, ctx.adminToken, portalId, 'vault-list');
  assert.equal(data.state, 'ok');
  assert.equal(data.data.items[0].data[vault.title.fieldId], 'row-r4-vault');
  // Granting app access (space layer untouched) is still not enough for the
  // vault app, but enough for the plain app.
  await grantView(ctx.adminToken, plain.app.id, [ctx.member.userId]);
  await grantView(ctx.adminToken, vault.app.id, [ctx.member.userId]);
  const memberView2 = await homeView(ctx.memberToken);
  assert.deepEqual(memberView2.pages[0].widgets.map((widget) => widget.instanceId), ['plain-list']);
  await widgetData(404, ctx.memberToken, portalId, 'vault-list');
  const plainData = await widgetData(201, ctx.memberToken, portalId, 'plain-list');
  assert.equal(plainData.data.items[0].data[plain.title.fieldId], 'row-r4-plain');
});

test('R4-04: field-blind columns never leak through record-list widgets', async () => {
  const ctx = await setup();
  const { app, title, secret } = await makeApp(ctx.adminToken, 'r4-blind');
  const who = { kind: 'user', id: ctx.member.userId };
  const creator = { kind: 'user', id: ctx.admin.userId };
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', {
    method: 'PUT', token: ctx.adminToken,
    body: {
      app: [{ action: 'view', subject: who }],
      record: [{ action: 'view', subject: who, conditions: [] }],
      field: [{ fieldId: secret.fieldId, action: 'view', subject: creator }],
    },
  });
  await publish(ctx.adminToken, app.id);
  const portalId = await homeId(ctx.adminToken);
  const draft = await getDraft(ctx.adminToken, portalId);
  await saveDraft(ctx.adminToken, draft, onePage([
    recordList('blind-list', app.id, { fieldIds: [title.fieldId, secret.fieldId] }),
  ]), portalId);
  await publishPortal(ctx.adminToken, portalId);
  const memberData = await widgetData(201, ctx.memberToken, portalId, 'blind-list');
  assert.deepEqual(memberData.data.columns.map((column) => column.fieldId), [title.fieldId]);
  assert.ok(!(secret.fieldId in memberData.data.items[0].data));
  assert.ok(!JSON.stringify(memberData).includes('"42"'), 'blind field value must not appear anywhere');
  const adminData = await widgetData(201, ctx.adminToken, portalId, 'blind-list');
  assert.deepEqual(adminData.data.columns.map((column) => column.fieldId).sort(),
    [title.fieldId, secret.fieldId].sort());
});

test('R4-04: a tampered published config is still authorized per request', async () => {
  const ctx = await setup();
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token: ctx.adminToken, body: { name: 'R4 Tamper Vault', visibility: 'members-only' },
  });
  const vault = await makeApp(ctx.adminToken, 'r4-tamper-vault', { spaceId: space.id });
  const plain = await makeApp(ctx.adminToken, 'r4-tamper-plain');
  await grantView(ctx.adminToken, plain.app.id, [ctx.member.userId]);
  const portalId = await homeId(ctx.adminToken);
  const draft = await getDraft(ctx.adminToken, portalId);
  await saveDraft(ctx.adminToken, draft, onePage([recordList('swap-list', plain.app.id)]), portalId);
  await publishPortal(ctx.adminToken, portalId);
  const before = await widgetData(201, ctx.memberToken, portalId, 'swap-list');
  assert.equal(before.state, 'ok');
  // Simulate a stored-config tamper: point the published widget at the vault app.
  await withSql(async (client) => {
    const result = await client.query(
      'SELECT portal_id, version, pages FROM portal_versions WHERE tenant_id = $1 AND status = $2',
      [ctx.admin.tenantId, 'PUBLISHED']);
    const row = result.rows[0];
    const pages = typeof row.pages === 'string' ? JSON.parse(row.pages) : row.pages;
    pages[0].widgets[0].config.appId = vault.app.id;
    await client.query(
      'UPDATE portal_versions SET pages = $1 WHERE tenant_id = $2 AND portal_id = $3 AND version = $4',
      [JSON.stringify(pages), ctx.admin.tenantId, row.portal_id, row.version]);
  });
  const memberView = await homeView(ctx.memberToken);
  assert.deepEqual(memberView.pages[0].widgets, [], 'tampered target must be filtered for non-members');
  await widgetData(404, ctx.memberToken, portalId, 'swap-list');
});

test('R4-06: topic embeds are write-checked and read-authorized', async () => {
  const ctx = await setup();
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token: ctx.adminToken, body: { name: 'R4 Topics', visibility: 'members-only' },
  });
  const other = await expectRequest(201, '/spaces', {
    method: 'POST', token: ctx.adminToken, body: { name: 'R4 Other', visibility: 'members-only' },
  });
  const inside = await makeApp(ctx.adminToken, 'r4-embed-in', { spaceId: space.id });
  const outside = await makeApp(ctx.adminToken, 'r4-embed-out', { spaceId: other.id });
  for (const userId of [ctx.member.userId, ctx.outsider.userId]) {
    await expectRequest(201, '/spaces/' + space.id + '/members', {
      method: 'POST', token: ctx.adminToken,
      body: { subjectKind: 'user', subjectId: userId, role: 'member' },
    });
  }
  await grantView(ctx.adminToken, inside.app.id, [ctx.member.userId]);
  const detail = await expectRequest(200, '/spaces/' + space.id, { token: ctx.adminToken });
  const topic = detail.topics[0];
  const post = (status, token, body) => req(status, 'POST',
    '/spaces/' + space.id + '/topics/' + topic.id + '/posts', { token, body });
  const embed = { kind: 'record-list', appId: inside.app.id };
  const created = await post(201, ctx.memberToken, { body: '<p>See below</p>', embeds: [embed] });
  assert.equal(created.embeds.length, 1);
  // Chart embeds require a chart; embeds into spaces the poster cannot enter fail.
  await post(400, ctx.memberToken, { body: '<p>x</p>', embeds: [{ kind: 'chart', appId: inside.app.id }] });
  await post(400, ctx.memberToken, { body: '<p>x</p>', embeds: [{ kind: 'record-list', appId: outside.app.id }] });
  // Data: the granted member reads rows; the ungranted space member gets the
  // contract placeholder state and no data whatsoever.
  const data = await expectRequest(201, '/spaces/' + space.id + '/topic-embeds/data', {
    method: 'POST', token: ctx.memberToken, body: { embed },
  });
  assert.equal(data.state, 'ok');
  assert.equal(data.data.items[0].data[inside.title.fieldId], 'row-r4-embed-in');
  const denied = await expectRequest(201, '/spaces/' + space.id + '/topic-embeds/data', {
    method: 'POST', token: ctx.outsiderToken, body: { embed },
  });
  assert.equal(denied.state, 'no-access');
  assert.ok(!JSON.stringify(denied).includes('row-r4-embed-in'));
  // Non-members of the space cannot read the posts or resolve embeds at all.
  const stranger = await provision({ tenantId: ctx.admin.tenantId });
  const strangerToken = await login(stranger);
  await req(404, 'GET', '/spaces/' + space.id + '/topics/' + topic.id + '/posts', {
    token: strangerToken,
  });
  await req(404, 'POST', '/spaces/' + space.id + '/topic-embeds/data', {
    token: strangerToken, body: { embed },
  });
});

test('R4 P1-02: a draft created before a rollback is stale and cannot publish', async () => {
  const ctx = await setup();
  const portalId = await homeId(ctx.adminToken);
  // Publish v2, then create a draft on top of it.
  let draft = await getDraft(ctx.adminToken, portalId);
  draft = await saveDraft(ctx.adminToken, draft, onePage([rich('a1', '<p>second</p>')]), portalId);
  await publishPortal(ctx.adminToken, portalId);
  draft = await getDraft(ctx.adminToken, portalId);
  assert.equal(draft.basePublishedVersion, null);
  draft = await saveDraft(ctx.adminToken, draft, onePage([rich('a1', '<p>draft on v2</p>')]), portalId);
  const withBase = await getDraft(ctx.adminToken, portalId);
  assert.equal(withBase.basePublishedVersion, 2);
  assert.equal(withBase.stale, false);
  // Roll back to v1 -> copied into published v4; the draft baseline (2) is stale.
  const rolled = await expectRequest(201, '/portals/' + portalId + '/rollback', {
    method: 'POST', token: ctx.adminToken, body: { sourceVersion: 1 },
  });
  assert.equal(rolled.published, 4);
  const stale = await getDraft(ctx.adminToken, portalId);
  assert.equal(stale.stale, true);
  await req(409, 'POST', '/portals/' + portalId + '/publish', { token: ctx.adminToken, body: {} });
  // Discard is the controlled rebase path; a fresh draft publishes cleanly.
  await expectRequest(200, '/portals/' + portalId + '/draft', { method: 'DELETE', token: ctx.adminToken });
  const fresh = await getDraft(ctx.adminToken, portalId);
  assert.equal(fresh.version, null);
  assert.equal(fresh.baseVersion, 4);
  const saved = await saveDraft(ctx.adminToken, fresh, onePage([rich('a1', '<p>rebased</p>')]), portalId);
  assert.equal(saved.basePublishedVersion, 4);
  const published = await publishPortal(ctx.adminToken, portalId);
  assert.equal(published.published, 5);
  const view = await homeView(ctx.adminToken);
  assert.equal(view.pages[0].widgets[0].config.bodyHtml, '<p>rebased</p>');
});

test('R4 P1-03: published widget data fails closed uniformly (404)', async () => {
  const ctx = await setup();
  const { app, title } = await makeApp(ctx.adminToken, 'r4-failclosed');
  const chartId = await makeChart(ctx.adminToken, app, title);
  const portalId = await homeId(ctx.adminToken);
  let draft = await getDraft(ctx.adminToken, portalId);
  draft = await saveDraft(ctx.adminToken, draft, onePage([
    { instanceId: 'future-1', typeId: 'future-thing', config: { anything: true }, layout: { x: 0, y: 0, w: 6, h: 2 } },
    chartWidget('c1', app.id, chartId, { x: 0, y: 2, w: 6, h: 5 }),
  ]), portalId);
  // While the draft exists, the admin-only draft source shows placeholders.
  const draftOutcome = await widgetData(201, ctx.adminToken, portalId, 'future-1', 'draft');
  assert.equal(draftOutcome.state, 'unknown-type');
  await publishPortal(ctx.adminToken, portalId);
  // Published source: the unknown widget 404s for admins and members alike.
  await widgetData(404, ctx.adminToken, portalId, 'future-1');
  await widgetData(404, ctx.memberToken, portalId, 'future-1');
  // Break the chart target in the stored published config: same uniform 404,
  // while a fresh draft (copied from the published pages) reports the
  // missing target as an editor placeholder.
  await withSql(async (client) => {
    const result = await client.query(
      'SELECT portal_id, version, pages FROM portal_versions WHERE tenant_id = $1 AND status = $2',
      [ctx.admin.tenantId, 'PUBLISHED']);
    const row = result.rows[0];
    const pages = typeof row.pages === 'string' ? JSON.parse(row.pages) : row.pages;
    pages[0].widgets.find((widget) => widget.instanceId === 'c1').config.chartId = 'gone';
    await client.query(
      'UPDATE portal_versions SET pages = $1 WHERE tenant_id = $2 AND portal_id = $3 AND version = $4',
      [JSON.stringify(pages), ctx.admin.tenantId, row.portal_id, row.version]);
  });
  await widgetData(404, ctx.adminToken, portalId, 'c1');
  const fresh = await getDraft(ctx.adminToken, portalId);
  await saveDraft(ctx.adminToken, fresh, fresh.pages, portalId);
  const draftMissing = await widgetData(201, ctx.adminToken, portalId, 'c1', 'draft');
  assert.equal(draftMissing.state, 'missing-target');
});

test('R4 P1-01: widget slots are held until providers settle; queue is bounded', async () => {
  const { createRequire } = require('node:module');
  const { join } = require('node:path');
  const apiRequire = createRequire(join(__dirname, '../../../apps/api/package.json'));
  apiRequire('reflect-metadata');
  const { WidgetDataService } = apiRequire('./dist/portal.js');
  const instance = {
    instanceId: 'x', typeId: 'rich-text', config: {}, layout: { x: 0, y: 0, w: 12, h: 2 },
  };
  function stubbed(sleepMs) {
    const service = new WidgetDataService(null, null, null, null, null, null, null);
    const tracker = { active: 0, maxActive: 0 };
    service.provide = async () => {
      tracker.active += 1;
      tracker.maxActive = Math.max(tracker.maxActive, tracker.active);
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
      tracker.active -= 1;
      return {};
    };
    return { service, tracker };
  }
  // Core regression: 12 concurrent callers, 2s providers. Every client times
  // out at the 1500ms budget, yet no more than 4 providers ever run at once —
  // slots are NOT freed when the client times out.
  const a = stubbed(2000);
  const outcomes = await Promise.all(
    Array.from({ length: 12 }, () => a.service.resolve({ tenantId: 'p1-01-a' }, instance)));
  assert.ok(outcomes.every((outcome) => outcome.state === 'timeout'),
    'every accepted caller times out at the client budget');
  assert.ok(a.tracker.maxActive <= 4, 'providers never exceeded the tenant cap: ' + a.tracker.maxActive);
  // Slots drain as providers settle; a fast provider then succeeds.
  a.service.provide = async () => ({});
  assert.equal((await a.service.resolve({ tenantId: 'p1-01-a' }, instance)).state, 'ok');
  // Queue bound: 4 running + 16 waiting is the cap; the 21st caller is busy.
  const b = stubbed(6000);
  const calls = Array.from({ length: 21 }, () => b.service.resolve({ tenantId: 'p1-01-b' }, instance));
  assert.equal((await calls[20]).state, 'busy');
  await Promise.all(calls);
  assert.ok(b.tracker.maxActive <= 4, 'providers never exceeded the tenant cap: ' + b.tracker.maxActive);
});

test('app favorites are private and idempotent, and app grids honor their saved group', async () => {
  const { adminToken, memberToken, member } = await setup();
  const { app } = await makeApp(adminToken, 'grouped');
  const { app: other } = await makeApp(adminToken, 'ungrouped');
  await grantView(adminToken, app.id, [member.userId]);
  await grantView(adminToken, other.id, [member.userId]);
  const group = await req(201, 'POST', '/tenant/app-groups', {
    token: adminToken, body: { name: 'Operations' },
  });
  await req(200, 'PUT', '/tenant/app-groups/apps/' + app.id, {
    token: adminToken, body: { groupId: group.id },
  });

  const favoritePath = '/apps/' + app.id + '/favorite';
  const list = (token, query = '') => req(200, 'GET', '/apps' + query, { token });
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await req(200, 'PUT', favoritePath, { token: adminToken }), { isFavorite: true });
  }
  const mine = await list(adminToken);
  assert.equal(mine.find(({ id }) => id === app.id).isFavorite, true);
  assert.equal(mine.find(({ id }) => id === app.id).groupId, group.id);
  assert.equal(mine.find(({ id }) => id === other.id).groupId, null);
  assert.equal((await list(memberToken)).find(({ id }) => id === app.id).isFavorite, false);
  const filtered = await list(memberToken, '?groupId=' + group.id);
  assert.deepEqual(filtered.map(({ id }) => id), [app.id]);

  const portalId = await homeId(adminToken);
  const draft = await getDraft(adminToken, portalId);
  const grid = {
    instanceId: 'group-grid', typeId: 'app-grid', config: { groupId: group.id },
    layout: { x: 0, y: 0, w: 12, h: 6 },
  };
  await saveDraft(adminToken, draft, onePage([grid]), portalId);
  await publishPortal(adminToken, portalId);
  for (const [token, isFavorite] of [[adminToken, true], [memberToken, false]]) {
    const widget = await widgetData(201, token, portalId, grid.instanceId);
    assert.equal(widget.state, 'ok');
    assert.deepEqual(widget.data.map(({ id, groupId, isFavorite }) => ({ id, groupId, isFavorite })),
      [{ id: app.id, groupId: group.id, isFavorite }]);
  }

  await req(200, 'PUT', favoritePath, { token: memberToken });
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await req(200, 'DELETE', favoritePath, { token: adminToken }), { isFavorite: false });
  }
  assert.equal((await list(adminToken)).find(({ id }) => id === app.id).isFavorite, false);
  assert.equal((await list(memberToken)).find(({ id }) => id === app.id).isFavorite, true);
});
