// J5 wave 1 browser smoke: the Directory "Connectors" tab — enable the
// gate through the real UI, create a Teams connection, see it listed as
// pending authorization, and start the authorization flow (the OAuth
// round trip itself is covered by the API contract tests; no real
// Microsoft 365 tenant is involved anywhere in this batch).
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { configureRuntime, login, provision } = require('../../packages/db/test/support.cjs');

configureRuntime();
const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

test('J5 browser: connectors tab creates a connection and starts authorization', async () => {
  const owner = await provision({ isAdmin: true });
  await login(owner);
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
    page.setDefaultTimeout(15000);
    await page.goto(origin);
    await page.getByLabel('メールアドレス').fill(owner.email);
    await page.getByLabel('パスワード', { exact: true }).fill(owner.password);
    await page.getByRole('button', { name: 'ログイン', exact: true }).click();
    await page.getByRole('button', { name: 'アカウントメニュー' }).waitFor();

    // Enable the gate first (factory state is deferred).
    await page.getByRole('button', { name: 'アカウントメニュー' }).click();
    await page.getByRole('button', { name: 'ユーザー・組織', exact: true }).click();
    await page.getByRole('button', { name: '機能ゲート', exact: true }).click();
    await page.getByText('j5-connectors', { exact: true }).waitFor();
    await page.getByLabel('j5-connectors', { exact: true }).selectOption('available');
    await page.getByText('機能ゲートを保存しました。', { exact: true }).waitFor();

    // Connectors tab.
    await page.getByRole('button', { name: '連携コネクタ', exact: true }).click();
    await page.getByRole('heading', { name: '連携コネクタ' }).waitFor();

    const form = page.locator('form').filter({ hasText: '相手テナント ID' }).first();
    await form.locator('label', { hasText: '名前' }).first().locator('input').fill('Browser Teams');
    await form.getByRole('button', { name: '接続を作成', exact: true }).click();
    await page.getByText('接続を作成しました。', { exact: true }).waitFor();
    await page.getByText('Browser Teams', { exact: true }).waitFor();
    await page.getByText('認証待ち', { exact: true }).waitFor();

    // Start authorization: the panel surfaces the authorize link and the
    // return-URL completion field.
    await page.getByRole('button', { name: '認証する', exact: true }).click();
    await page.getByText('認証を開始しました。リンク先で認証を完了してください。', { exact: true }).waitFor();
    await page.getByRole('link', { name: '認証ページを開く' }).waitFor();
    const href = await page.getByRole('link', { name: '認証ページを開く' }).getAttribute('href');
    assert.ok(href && href.includes('oauth2/v2.0/authorize'), `authorize link expected, got ${href}`);
    assert.ok(href.includes('code_challenge_method=S256'), 'PKCE S256 must be on the authorize link');
  } finally {
    await browser.close();
  }
});
