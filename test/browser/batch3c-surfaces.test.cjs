// BATCH3-C browser smoke: the two new user-visible surfaces --
// Directory > Performance (X-W3) and the portal manager display
// targets panel (X-W1) -- render for tenant administrators, and a
// Todo announcement shows its badge on the home portal.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { configureRuntime, provision } = require('../../packages/db/test/support.cjs');

configureRuntime();
const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const apiUrl = process.env.TEST_API_URL ?? 'http://127.0.0.1:3000';

async function login(page, identity) {
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.getByRole('button', { name: 'アカウントメニュー' }).waitFor();
}

test('B3C browser: performance tab, display-targets panel and Todo badge render', async () => {
  const owner = await provision({ isAdmin: true });
  // Seed one announcement of each kind through the API.
  const loginReply = await fetch(new URL('/auth/login', apiUrl), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: owner.email, password: owner.password }),
  }).then((response) => response.json());
  const token = loginReply.accessToken;
  assert.equal(typeof token, 'string');
  for (const [kind, title] of [['announcement', 'B3C お知らせ'], ['todo', 'B3C やること']]) {
    const response = await fetch(new URL('/announcements', apiUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ kind, title, body: 'batch3c smoke' }),
    });
    assert.equal(response.status, 201);
  }

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
    page.setDefaultTimeout(15000);
    await login(page, owner);

    // Home portal: both announcements render; the Todo carries its badge.
    await page.getByText('B3C お知らせ', { exact: true }).waitFor();
    // The Todo badge shares the title element, so match by substring.
    await page.getByText('B3C やること', { exact: false }).first().waitFor();
    await page.getByText('ToDo', { exact: true }).first().waitFor();

    // Directory > Performance renders the X-W3 surface.
    await page.getByRole('button', { name: 'アカウントメニュー' }).click();
    await page.getByRole('button', { name: 'ユーザー・組織', exact: true }).click();
    await page.getByRole('button', { name: '性能', exact: true }).click();
    await page.getByText('API リクエストの応答時間と負荷の状況です', { exact: false }).waitFor();
    await page.getByText('性能改善ヒント', { exact: true }).waitFor();
    await page.getByText('応答時間の分布', { exact: true }).waitFor();

    // Portal manager: the display-targets panel lists the seeded items.
    await page.getByRole('button', { name: 'アカウントメニュー' }).click();
    await page.getByRole('button', { name: 'ポータル', exact: true }).click();
    await page.getByText('表示対象', { exact: true }).first().waitFor();
    await page.getByText('B3C お知らせ', { exact: true }).waitFor();
    // Expand the announcement's target editor and save an empty
    // audience (everyone) -- the save round-trip must succeed.
    const details = page.locator('details').filter({ hasText: 'B3C お知らせ' });
    await details.locator('summary').click();
    await details.getByRole('button', { name: '対象を保存', exact: true }).click();
    await page.getByText('表示対象を保存しました。', { exact: true }).waitFor();
  } finally {
    await browser.close();
  }
});
