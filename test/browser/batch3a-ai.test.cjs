// BATCH3-A browser smoke: the Directory AI tab (X-AI6 management
// plane) renders for administrators with the trial-grade platform
// note, the master switch persists, and non-administrators see no
// management surface.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { configureRuntime, provision } = require('../../packages/db/test/support.cjs');

configureRuntime();
const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

async function login(page, identity) {
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await button('ログイン').click();
  await button('アカウントメニュー').click();
  await button('ユーザー・組織').click();
  return button;
}

test('B3A browser: AI tab renders the management plane for admins, nothing for members', async () => {
  const owner = await provision({ isAdmin: true });
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
    page.setDefaultTimeout(10000);
    const button = await login(page, owner);
    await button('AI').click();
    await page.getByText('AI を有効にする（マスタースイッチ）', { exact: false }).waitFor();
    await page.getByText('プラットフォーム既定チャネル', { exact: true }).waitFor();
    await page.getByText('試用グレードです', { exact: false }).waitFor();
    await page.getByText('自前キー（BYOK）', { exact: false }).first().waitFor();
    await page.getByText('機能ごとの設定', { exact: true }).waitFor();
    await page.getByText('AI 提案', { exact: true }).waitFor();
    await page.getByText('提案はまだありません。', { exact: true }).waitFor();

    // Master switch persists through the API (controlled component:
    // click, then wait for the saved round-trip before asserting).
    const master = page.locator('label').filter({ hasText: 'マスタースイッチ' }).locator('input[type="checkbox"]');
    await master.click();
    await page.getByText('保存しました', { exact: true }).waitFor();
    assert.equal(await master.isChecked(), true);

    // A non-admin member never even gets the Directory entry (the
    // API side of the same gate is asserted by B3A-01 in the db
    // suite: settings/usage answer 403 for members).
    const member = await provision({ tenantId: owner.tenantId });
    const page2 = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
    page2.setDefaultTimeout(10000);
    await page2.goto(origin);
    await page2.getByLabel('メールアドレス').fill(member.email);
    await page2.getByLabel('パスワード', { exact: true }).fill(member.password);
    await page2.getByRole('button', { name: 'ログイン', exact: true }).click();
    await page2.getByRole('button', { name: 'アカウントメニュー' }).waitFor();
    assert.equal(await page2.getByRole('button', { name: 'ユーザー・組織', exact: true }).count(), 0,
      'non-administrators never see the Directory, hence no AI management plane');
  } finally {
    await browser.close();
  }
});
