'use strict';
// Batch2-A seg1 X-S3: restricted password-change flow in the real UI.
// Login with an administrator-set temporary password -> the app shows
// only the change-password screen (business UI unreachable) -> after the
// change the user lands on the normal business surface.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { createApp, expectRequest, login, provision } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

test('XS3-B1 login with a must-change password is routed to the change screen, then into the business surface', async () => {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const member = await provision({ tenantId: admin.tenantId, canCreateApps: true });
  await createApp(await login(member), 'xs3orders');
  const temporary = 'Temporary-' + randomBytes(6).toString('hex');
  await expectRequest(200, `/tenant/users/${member.userId}/password`, { method: 'PUT', token: adminToken, body: { password: temporary } });
  const own = 'Own-Choice-' + randomBytes(6).toString('hex');

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(8000);
    await page.goto(origin);
    await page.getByLabel('メールアドレス').fill(member.email);
    await page.getByLabel('パスワード', { exact: true }).fill(temporary);
    await page.getByRole('button', { name: 'ログイン' }).click();
    await page.getByRole('heading', { name: 'パスワードの変更が必要です' }).waitFor();
    assert.equal(await page.locator('.sb-approw').count(), 0, 'no business UI while restricted');
    await page.getByLabel('現在のパスワード').fill(temporary);
    await page.getByLabel('新しいパスワード', { exact: true }).fill(own);
    await page.getByLabel('新しいパスワード（確認）').fill(own);
    await page.getByRole('button', { name: 'パスワードを変更' }).click();
    await page.locator('.sb-approw').filter({ hasText: /Orders/ }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'パスワードの変更が必要です' }).count(), 0);
    // The new password now yields a full session directly.
    const relogin = await expectRequest(200, '/auth/login', { method: 'POST', body: { email: member.email, password: own } });
    assert.equal(relogin.passwordChangeRequired, undefined);
  } finally {
    await browser.close();
  }
});
