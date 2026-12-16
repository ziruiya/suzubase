'use strict';
// B2-B segment 1: the deactivation three-state machine is visible and
// operable from the tenant directory (the surface administrators really
// open): two-phase disable notice, pending status, the management exception
// queue tab, administrator-chosen handover and reactivation.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { createApp, expectRequest, login, provision } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

test('B2B-S1-B1 directory drives disable -> pending -> exception handover -> inactive -> reactivate', async () => {
  const admin = await provision({ isAdmin: true });
  const leaver = await provision({ tenantId: admin.tenantId });
  const recipient = await provision({ tenantId: admin.tenantId });
  const token = await login(admin);
  const names = { leaver: 'Leaver ' + leaver.userId.slice(0, 6), recipient: 'Recipient ' + recipient.userId.slice(0, 6) };
  await expectRequest(200, '/tenant/users/' + leaver.userId, { method: 'PATCH', token, body: { displayName: names.leaver } });
  await expectRequest(200, '/tenant/users/' + recipient.userId, { method: 'PATCH', token, body: { displayName: names.recipient } });
  const app = await createApp(token, 'b2bseg1');
  const base = '/apps/' + app.id;
  const initial = { id: randomUUID(), code: 'assigned', name: 'Assigned', initial: true, terminal: false, assignees: [{ kind: 'user', id: leaver.userId }] };
  await expectRequest(200, base + '/workflow/draft', { method: 'PUT', token, body: { states: [initial], actions: [] } });
  await expectRequest(201, base + '/workflow/publish', { method: 'POST', token });
  await expectRequest(200, base + '/workflow/enabled', { method: 'PATCH', token, body: { enabled: true } });
  await expectRequest(201, base + '/records', { method: 'POST', token, body: { data: {} } });

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
    page.setDefaultTimeout(7000);
    const button = (name) => page.getByRole('button', { name, exact: true });
    await page.goto(origin);
    await page.getByLabel('メールアドレス').fill(admin.email);
    await page.getByLabel('パスワード', { exact: true }).fill(admin.password);
    await button('ログイン').click();
    await button('アカウントメニュー').click();
    await button('ユーザー・組織').click();
    const member = page.locator('details.panel').filter({ has: page.locator('summary', { hasText: names.leaver }) });
    const open = async () => { if (!await member.evaluate((element) => element.open)) await member.locator('summary').click(); };
    await open();
    await member.locator('[data-member-status="active"]').waitFor();
    await member.getByRole('button', { name: '無効にする ' + names.leaver }).click();
    await member.getByRole('note').filter({ hasText: 'すぐにログイン' }).waitFor();
    await member.getByText('引き継ぎ先が未設定のため').waitFor();
    // The confirm button is no longer blocked by pending assignments.
    const confirm = member.getByRole('button', { name: '無効化を確定 ' + names.leaver });
    assert.equal(await confirm.isDisabled(), false);
    await confirm.click();
    await page.getByRole('status').waitFor();

    await open();
    await member.locator('[data-member-status="deactivation_pending_transfer"]').waitFor();

    await button('引き継ぎ例外').click();
    const row = page.locator('tr[data-exception]').filter({ hasText: names.leaver });
    await row.getByText('引き継ぎ先未設定').waitFor();
    await row.getByLabel('引き継ぎ先').selectOption({ label: names.recipient });
    await row.getByRole('button', { name: '担当を引き継ぐ' }).click();
    await page.getByText('未処理の引き継ぎ例外はありません').waitFor();

    await page.locator('.sb-sidebar').getByRole('button', { name: 'メンバー', exact: true }).click();
    await open();
    await member.locator('[data-member-status="inactive"]').waitFor();
    await member.getByRole('button', { name: '再有効化 ' + names.leaver }).click();
    await page.getByRole('status').waitFor();
    await open();
    await member.locator('[data-member-status="active"]').waitFor();
  } finally {
    await browser.close();
  }
  const directory = await expectRequest(200, '/tenant/directory', { token });
  assert.equal(directory.members.find(({ id }) => id === leaver.userId).status, 'active');
});
