'use strict';
// Batch2-A seg4 X-S2: the BASIC gate administration tab in the real UI.
// A tenant administrator opens Users & organizations > BASIC gate, issues
// the access password (shown once), enables the gate, then rotates it.
// The secret is checked against the live perimeter probe and is not shown
// again once the tab is left; a fresh sign-in in the same browser without
// the access password is refused. Ground truth is read back over the API.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { expectRequest, login, provision } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const api = process.env.TEST_API_URL ?? 'http://api:3000';
const probe = (tenantId, secret) => fetch(new URL(`/auth/perimeter/${tenantId}`, api), {
  headers: { 'x-forwarded-for': '198.18.250.1', ...(secret && { authorization: 'Basic ' + Buffer.from(`suzubase:${secret}`).toString('base64') }) },
});

test('XS2-B1 BASIC gate tab: issue the access password once, enable, rotate', async () => {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(8000);
    page.on('dialog', (dialog) => void dialog.accept());
    const button = (name) => page.getByRole('button', { name, exact: true });
    const openTab = async () => {
      await button('アカウントメニュー').click();
      await button('ユーザー・組織').click();
      await button('BASIC 認証（アクセスパスワード）').click();
      await page.getByRole('heading', { name: '状態' }).waitFor();
    };
    const signIn = async () => {
      await page.getByLabel('メールアドレス').fill(admin.email);
      await page.getByLabel('パスワード', { exact: true }).fill(admin.password);
      await button('ログイン').click();
    };
    await page.goto(origin);
    await signIn();
    await openTab();
    await page.getByText('アクセスパスワードは未発行です。').waitFor();
    assert.equal(await button('有効にする').isDisabled(), true);

    await button('アクセスパスワードを発行').click();
    const shown = page.locator('[data-basic-secret]');
    const secret = (await shown.textContent()).trim();
    assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
    await button('有効にする').click();
    await page.locator('[data-basic-gate="on"]').waitFor();
    assert.equal((await probe(admin.tenantId)).status, 401);
    assert.equal((await probe(admin.tenantId, secret)).status, 200);
    const view = await expectRequest(200, '/tenant/basic-gate', { token: adminToken });
    assert.deepEqual([view.enabled, view.configured, JSON.stringify(view).includes(secret)], [true, true, false]);

    // Shown once: leaving the tab and coming back does not reveal it again.
    await button('セキュアアクセス（クライアント証明書）').click();
    await page.getByRole('heading', { name: 'アクセスポリシー' }).waitFor();
    await button('BASIC 認証（アクセスパスワード）').click();
    await page.locator('[data-basic-gate="on"]').waitFor();
    assert.equal(await page.locator('[data-basic-secret]').count(), 0);
    assert.equal((await page.content()).includes(secret), false);

    // Rotation: a new value is shown, the old one stops working.
    await button('ローテーション').click();
    const rotated = (await page.locator('[data-basic-secret]').textContent()).trim();
    assert.notEqual(rotated, secret);
    assert.equal((await probe(admin.tenantId, secret)).status, 401);
    assert.equal((await probe(admin.tenantId, rotated)).status, 200);

    // The gate is real for this browser: a fresh sign-in from outside the
    // trusted IPs without the access password is refused like a wrong
    // password, and the real reason is in the audit log.
    await page.reload();
    await signIn();
    await page.getByRole('alert').waitFor();
    assert.equal(await button('ユーザー・組織').count(), 0);
    // (The admin's existing session is not re-challenged: it reads the trail.)
    const audit = await expectRequest(200, '/tenant/audit-events?action=auth.basic_gate_denied', { token: adminToken });
    assert.ok(JSON.stringify(audit).includes('auth.basic_gate_denied'), JSON.stringify(audit));
    assert.equal(JSON.stringify(audit).includes(rotated), false);
  } finally {
    await browser.close();
  }
});
