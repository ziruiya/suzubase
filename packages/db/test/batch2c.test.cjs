'use strict';
// B2-C prior set -- X-S4 tenant branding, X-M1-L locale three concepts,
// X-M1-P platform mail (relay status + failure history), plus the X-S8
// guard assertion that a tenant time-zone change never rewrites an
// existing reservation's pinned zone/instant. B2B-MERGE-1 (planner
// canon tiebreak) is covered by r2-charts on the fresh database.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { PNG } = require('../../../apps/api/node_modules/pngjs');
const { configureRuntime, createApp, expectRequest, login, provision, request } = require('./support.cjs');
const { deliverNotificationEmail } = require('../../../apps/api/dist/notification-worker.js');

const api = process.env.TEST_API_URL;
const unique = (prefix) => prefix + randomUUID().slice(0, 8);

async function sql(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

function pngBuffer(width, height) {
  const png = new PNG({ width, height });
  png.data.fill(96);
  return PNG.sync.write(png);
}

async function putRaw(path, token, contentType, body) {
  const response = await fetch(new URL(path, api), {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType, 'x-forwarded-for': '127.0.0.1' },
    body,
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

test('B2C-XS4 branding: upload sniffing, public surface, link validation, delete', async () => {
  const admin = await provision({ isAdmin: true });
  const member = await provision({ tenantId: admin.tenantId });
  const adminToken = await login(admin);
  const memberToken = await login(member);

  assert.equal((await request('/tenant/branding', { token: memberToken })).status, 403);
  assert.equal((await request('/tenant/branding')).status, 401);
  const empty = await expectRequest(200, '/tenant/branding', { token: adminToken });
  assert.deepEqual(empty.assets, []);
  assert.equal(empty.logoLinkUrl, null);

  const logo = pngBuffer(4, 3);
  const put = await putRaw('/tenant/branding/logo', adminToken, 'image/png', logo);
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.contentType, 'image/png');
  assert.equal(put.body.width, 4);
  assert.equal(put.body.height, 3);

  const svg = await putRaw('/tenant/branding/logo', adminToken, 'image/png',
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
  assert.equal(svg.status, 400, 'SVG must be rejected by sniffing');
  const mismatch = await putRaw('/tenant/branding/logo', adminToken, 'image/jpeg', logo);
  assert.equal(mismatch.status, 400, 'declared type must match sniffed content');
  const wide = await putRaw('/tenant/branding/logo', adminToken, 'image/png', pngBuffer(2049, 1));
  assert.equal(wide.status, 400, 'dimension cap must reject');
  const text = await putRaw('/tenant/branding/background', adminToken, 'image/png', Buffer.from('not an image'));
  assert.equal(text.status, 400);

  const bg = await putRaw('/tenant/branding/background', adminToken, 'image/png', pngBuffer(8, 8));
  assert.equal(bg.status, 200, JSON.stringify(bg.body));

  const pub = await expectRequest(200, `/public-branding/${admin.tenantId}`);
  assert.equal(pub.logoUrl, `/public-branding/${admin.tenantId}/logo`);
  assert.equal(pub.backgroundUrl, `/public-branding/${admin.tenantId}/background`);
  const logoResponse = await fetch(new URL(pub.logoUrl, api));
  assert.equal(logoResponse.status, 200);
  assert.match(logoResponse.headers.get('content-type') ?? '', /image\/png/);
  assert.ok(Buffer.from(await logoResponse.arrayBuffer()).equals(logo), 'public logo bytes round-trip');

  for (const bad of ['http://example.com/', 'javascript:alert(1)', '//example.com/x', 'https://user:pass@example.com/']) {
    const res = await request('/tenant/branding/link', { method: 'PUT', token: adminToken, body: { url: bad } });
    assert.equal(res.status, 400, 'bad link must be 400: ' + bad);
  }
  const good = await expectRequest(200, '/tenant/branding/link', {
    method: 'PUT', token: adminToken, body: { url: 'https://example.com/portal' },
  });
  assert.equal(good.logoLinkUrl, 'https://example.com/portal');
  assert.equal((await expectRequest(200, `/public-branding/${admin.tenantId}`)).logoLinkUrl, 'https://example.com/portal');

  assert.equal((await request('/public-branding/123e4567-e89b-42d3-a456-426614174000')).status, 404);
  await expectRequest(200, '/tenant/branding/logo', { method: 'DELETE', token: adminToken });
  assert.equal((await request(`/public-branding/${admin.tenantId}/logo`)).status, 404);
});

test('B2C-XML-L locale: system language, member snapshot independence, self-service, error envelope', async () => {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);

  const p0 = await expectRequest(200, '/auth/profile', { token: adminToken });
  assert.equal(p0.systemLanguage, 'ja');
  assert.equal(p0.language, 'ja');
  assert.equal(p0.systemTimeZone, 'Asia/Tokyo');
  assert.equal(p0.timeZone, 'Asia/Tokyo');

  const dir = await expectRequest(200, '/tenant/directory', { token: adminToken });
  const settings = await expectRequest(200, '/tenant/settings', {
    method: 'PUT', token: adminToken,
    body: { allowAppCreation: dir.settings.allowAppCreation, systemLanguage: 'zh', timeZone: 'Asia/Shanghai' },
  });
  assert.equal(settings.systemLanguage, 'zh');
  assert.equal(settings.timeZone, 'Asia/Shanghai');
  assert.equal((await request('/tenant/settings', {
    method: 'PUT', token: adminToken, body: { allowAppCreation: true, systemLanguage: 'en' },
  })).status, 400);

  const loginName = unique('lm');
  const created = await expectRequest(201, '/tenant/users', {
    method: 'POST', token: adminToken,
    body: { displayName: 'Locale Member', loginName, email: loginName + '@example.test', password: 'Locale-Member-2026!' },
  });
  const snapshot = await sql('SELECT language, display_time_zone FROM tenant_members WHERE tenant_id = $1 AND user_id = $2',
    [admin.tenantId, created.id]);
  assert.equal(snapshot[0].language, 'zh');
  assert.equal(snapshot[0].display_time_zone, 'Asia/Shanghai');

  await expectRequest(200, '/tenant/settings', {
    method: 'PUT', token: adminToken,
    body: { allowAppCreation: dir.settings.allowAppCreation, systemLanguage: 'ja', timeZone: 'UTC' },
  });
  const after = await sql('SELECT language, display_time_zone FROM tenant_members WHERE tenant_id = $1 AND user_id = $2',
    [admin.tenantId, created.id]);
  assert.equal(after[0].language, 'zh', 'later tenant change must not rewrite the member snapshot');
  assert.equal(after[0].display_time_zone, 'Asia/Shanghai');

  const badTz = await request('/auth/profile/locale', {
    method: 'PUT', token: adminToken, body: { displayTimeZone: 'Not/AZone' },
  });
  assert.equal(badTz.status, 400);
  assert.equal(typeof badTz.body.code, 'string', 'error body carries a stable machine code');

  const unauthJa = await fetch(new URL('/auth/profile', api), { headers: { 'Accept-Language': 'ja' } });
  const unauthJaBody = await unauthJa.json();
  assert.equal(unauthJa.status, 401);
  assert.equal(unauthJaBody.code, 'unauthorized');
  assert.equal(unauthJaBody.message, '認証が必要です');
  const unauthZh = await fetch(new URL('/auth/profile', api), { headers: { 'Accept-Language': 'zh-CN' } });
  const unauthZhBody = await unauthZh.json();
  assert.equal(unauthZhBody.code, 'unauthorized');
  assert.equal(unauthZhBody.message, '需要登录');
  const unauthDefault = await fetch(new URL('/auth/profile', api));
  const unauthDefaultBody = await unauthDefault.json();
  assert.equal(unauthDefaultBody.code, 'unauthorized');
  assert.equal(unauthDefaultBody.message, 'Unauthorized', 'no explicit language keeps the original message');

  const member = await provision({ tenantId: admin.tenantId });
  const memberToken = await login(member);
  const forbiddenJa = await fetch(new URL('/tenant/branding', api), {
    headers: { Authorization: `Bearer ${memberToken}`, 'Accept-Language': 'ja', 'x-forwarded-for': '127.0.0.1' },
  });
  const forbiddenJaBody = await forbiddenJa.json();
  assert.equal(forbiddenJa.status, 403);
  assert.equal(forbiddenJaBody.message, '権限がありません');
  assert.equal(typeof forbiddenJaBody.code, 'string');
});

test('B2C-XML-L X-S8 guard: tenant zone change never rewrites a pinned reservation', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const org = await expectRequest(201, '/tenant/organizations', {
    method: 'POST', token, body: { name: unique('Guard Org '), parentId: null },
  });
  const created = await expectRequest(201, '/tenant/organization-reservations', { method: 'POST', token });
  assert.equal(created.timeZone, 'Asia/Tokyo');
  await expectRequest(200, '/tenant/organization-reservations/' + created.id + '/operations', {
    method: 'PUT', token, body: { operations: [{ op: 'renameOrganization', organizationId: org.id, name: 'Guard Org Renamed' }] },
  });
  const slot = new Date(Date.now() + 86_400_000);
  slot.setUTCMinutes(slot.getUTCMinutes() < 30 ? 30 : 0, 0, 0);
  if (slot.getUTCMinutes() === 0) slot.setUTCHours(slot.getUTCHours() + 1);
  const executeAt = slot.toISOString();
  const scheduled = await expectRequest(201, '/tenant/organization-reservations/' + created.id + '/schedule', {
    method: 'POST', token, body: { executeAt },
  });
  assert.equal(Date.parse(scheduled.executeAt), Date.parse(executeAt));
  const dir = await expectRequest(200, '/tenant/directory', { token });
  await expectRequest(200, '/tenant/settings', {
    method: 'PUT', token,
    body: { allowAppCreation: dir.settings.allowAppCreation, timeZone: 'America/New_York' },
  });
  const after = await expectRequest(200, '/tenant/organization-reservations/' + created.id, { token });
  assert.equal(after.timeZone, 'Asia/Tokyo', 'reservation keeps its creation-time zone');
  assert.equal(Date.parse(after.executeAt), Date.parse(executeAt), 'reservation keeps its pinned instant');
});

test('B2C-XML-P mail: relay status, failure recording, one-month/last-10 window', async () => {
  configureRuntime();
  const admin = await provision({ isAdmin: true });
  const member = await provision({ tenantId: admin.tenantId });
  const adminToken = await login(admin);
  const memberToken = await login(member);

  const settings = await expectRequest(200, '/tenant/mail-settings', { token: adminToken });
  assert.equal(settings.mode, 'platform-relay');
  assert.equal(settings.from, null, 'test stack configures no platform sender');
  assert.equal(settings.relayAuthorized, null);
  assert.equal((await request('/tenant/mail-failures', { token: memberToken })).status, 403);

  const app = await createApp(memberToken, unique('mailapp'));
  const notificationRows = await sql(
    `INSERT INTO notifications (tenant_id, user_id, app_id, rule_key, source_type, title, body, email_state)
     VALUES ($1, $2, $3, 'test', 'RECORD', 'Mail test', 'Body', 'pending') RETURNING id`,
    [admin.tenantId, member.userId, app.id]);
  const failingSend = Object.assign(
    async () => { throw new Error('Connection refused by relay'); },
    { server: 'relay.example.test:587', from: 'no-reply@example.test' });
  const progressed = await deliverNotificationEmail({ tenantId: admin.tenantId, userId: admin.userId }, failingSend);
  assert.equal(progressed, true);
  const rows = await sql('SELECT recipient, server, error, notification_id FROM mail_send_failures WHERE tenant_id = $1',
    [admin.tenantId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].server, 'relay.example.test:587');
  assert.equal(rows[0].error, 'Connection refused by relay');
  assert.equal(rows[0].notification_id, notificationRows[0].id);

  await sql(`INSERT INTO mail_send_failures (tenant_id, recipient, attempted_at, server, error)
    VALUES ($1, 'old@example.test', clock_timestamp() - interval '2 months', 'relay.example.test:587', 'old')`,
  [admin.tenantId]);
  for (let i = 0; i < 11; i += 1) {
    await sql(`INSERT INTO mail_send_failures (tenant_id, recipient, attempted_at, server, error)
      VALUES ($1, $2, clock_timestamp() - ($3 || ' minutes')::interval, 'relay.example.test:587', 'recent')`,
    [admin.tenantId, `recent${i}@example.test`, String(i + 1)]);
  }
  const view = await expectRequest(200, '/tenant/mail-failures', { token: adminToken });
  assert.equal(view.failures.length, 10);
  assert.ok(view.failures.every((failure) => failure.recipient !== 'old@example.test'));
  const times = view.failures.map((failure) => new Date(failure.attemptedAt).getTime());
  assert.ok(times.every((value, index) => index === 0 || times[index - 1] >= value), 'newest first');
});
