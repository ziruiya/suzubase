// B2-E X-W7 browser smoke: the Directory Governance tab renders
// (closes the B2D-P3-2 browser-coverage gap for the governance
// surface) and the SIEM tab is fully operable -- create a destination,
// see it listed with its delivery-stage surface, issue a Pull token.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { configureRuntime, provision } = require('../../packages/db/test/support.cjs');

configureRuntime();
const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

test('B2-E browser: Governance tab renders; SIEM tab manages destinations and pull tokens', async () => {
  const owner = await provision({ isAdmin: true });
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
    page.setDefaultTimeout(10000);
    const button = (name) => page.getByRole('button', { name, exact: true });
    await page.goto(origin);
    await page.getByLabel('メールアドレス').fill(owner.email);
    await page.getByLabel('パスワード', { exact: true }).fill(owner.password);
    await button('ログイン').click();

    await button('アカウントメニュー').click();
    await button('ユーザー・組織').click();
    // B2D-P3-2: the Governance tab (B2-D's web surface) gets its
    // browser smoke coverage here.
    await button('アプリガバナンス').click();
    await page.getByText('分析の概要', { exact: true }).waitFor();
    await page.getByText('アプリ別ガバナンス', { exact: true }).waitFor();

    // SIEM tab: destinations surface + create flow.
    await button('SIEM連携').click();
    await page.getByText('送信先（SIEM）', { exact: true }).waitFor();
    const panel = page.locator('fieldset').filter({ hasText: '送信先（SIEM）' });
    await panel.getByLabel('名前', { exact: true }).first().fill('browser-hec');
    await panel.getByLabel('エンドポイントURL').fill('https://splunk.example.test:8088');
    await panel.getByLabel('シークレット（トークン等）').fill('hec-test-token');
    await panel.getByRole('button', { name: '送信先を作成', exact: true }).click();
    await page.getByRole('cell', { name: 'browser-hec', exact: true }).waitFor();
    await page.getByRole('cell', { name: 'https://splunk.example.test:8088', exact: true }).waitFor();

    // The delivery status surface renders (stages are distinct columns
    // of the same surface, and the deliveries list exists).
    await page.getByText('配送一覧', { exact: true }).waitFor();

    // Pull token issuance shows the secret exactly once.
    const tokens = page.getByRole('group', { name: 'Pull トークン（sba1_）' });
    await tokens.getByLabel('名前', { exact: true }).fill('browser-pull');
    await tokens.getByRole('button', { name: 'トークンを発行', exact: true }).click();
    const issued = await page.locator('code').first().textContent();
    assert.match(issued ?? '', /^sba1_[A-Za-z0-9_-]{43}$/);
    await page.getByRole('cell', { name: 'browser-pull', exact: true }).waitFor();
  } finally {
    await browser.close();
  }
});
