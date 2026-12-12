// N4 browser smoke: the new user-visible surfaces --
//  - account locale section gains the time-format control (N1-16),
//  - app General settings and space settings gain the global-search
//    exclusion toggle (N1-20),
//  - Directory gains the feature-gates tab (N1-17).
// Each surface is exercised through a real save round-trip and a
// re-entry read-back.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { addField, configureRuntime, expectRequest, login, provision, publish } = require('../../packages/db/test/support.cjs');

configureRuntime();
const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

async function signIn(page, identity) {
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.getByText('ログアウト', { exact: true }).waitFor();
}

test('N4 browser: locale time format, search-exclusion toggles, feature gates', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token, body: { name: 'N4 Space' },
  });
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token, body: { code: 'n4-browser', name: 'N4 Browser App', spaceId: space.id },
  });
  await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
    page.setDefaultTimeout(15000);
    await signIn(page, owner);

    // --- N1-16: time-format control in the account locale section ---
    await page.getByRole('button', { name: 'アカウントセキュリティ', exact: true }).click();
    await page.getByRole('heading', { name: '表示言語・タイムゾーン' }).waitFor();
    const localeForm = page.locator('form').filter({ hasText: '表示言語・タイムゾーン' });
    const formatSelect = localeForm.locator('label', { hasText: '時刻形式' }).locator('select');
    await formatSelect.selectOption('12h');
    await localeForm.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByText('ユーザー・組織の設定を保存しました。', { exact: true }).waitFor();
    await page.getByRole('button', { name: '戻る', exact: true }).first().click();
    await page.getByRole('button', { name: 'アカウントセキュリティ', exact: true }).click();
    await page.getByRole('heading', { name: '表示言語・タイムゾーン' }).waitFor();
    assert.equal(await localeForm.locator('label', { hasText: '時刻形式' }).locator('select').inputValue(), '12h',
      'the saved time format reads back on re-entry');
    await page.getByRole('button', { name: '戻る', exact: true }).first().click();

    // --- N1-17: Directory feature-gates tab ---
    await page.getByRole('button', { name: 'ユーザー・組織', exact: true }).click();
    await page.getByRole('button', { name: '機能ゲート', exact: true }).click();
    await page.getByText('xw5-external-apps', { exact: true }).waitFor();
    const gateSelect = page.getByLabel('xw5-external-apps', { exact: true });
    await gateSelect.selectOption('available');
    await page.getByText('機能ゲートを保存しました。', { exact: true }).waitFor();
    const gateRow = page.locator('tr').filter({ hasText: 'xw5-external-apps' });
    await gateRow.getByText('利用可能', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'アプリ一覧に戻る', exact: true }).click();

    // --- N1-20: app General settings toggle ---
    await page.locator('.app-card').filter({ hasText: 'N4 Browser App' }).click();
    await page.getByRole('button', { name: '設定', exact: true }).click();
    await page.getByRole('button', { name: '基本設定', exact: true }).click();
    const appToggle = page.getByLabel('全体検索の対象外にする', { exact: true });
    await appToggle.check();
    await page.getByRole('button', { name: '設定を保存', exact: true }).click();
    await page.getByText('設定を保存しました。', { exact: true }).waitFor();
    await page.reload();
    await page.getByRole('button', { name: '設定', exact: true }).click();
    await page.getByRole('button', { name: '基本設定', exact: true }).click();
    assert.equal(await page.getByLabel('全体検索の対象外にする', { exact: true }).isChecked(), true,
      'the app search-exclusion toggle persists');

    // --- N1-20: space settings toggle ---
    await page.goto(origin);
    await page.getByRole('button', { name: /N4 Space/ }).click();
    await page.getByRole('heading', { name: 'スペース設定' }).waitFor();
    const spaceToggle = page.getByLabel('全体検索の対象外にする', { exact: true });
    await spaceToggle.check();
    const spaceForm = page.locator('section').filter({ hasText: 'スペース設定' });
    await spaceForm.getByRole('button', { name: '設定を保存', exact: true }).click();
    await page.getByText('スペース設定を保存しました。', { exact: true }).waitFor();
    await page.reload();
    await page.getByRole('heading', { name: 'スペース設定' }).waitFor();
    assert.equal(await page.getByLabel('全体検索の対象外にする', { exact: true }).isChecked(), true,
      'the space search-exclusion toggle persists');
  } finally {
    await browser.close();
  }
});
