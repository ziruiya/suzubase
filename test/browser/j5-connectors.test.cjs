// J5 browser smoke: the Directory "Connectors" tab and the J5-2
// presentation rules.
//   - The factory gate state is preview (J5-2): a tenant administrator
//     reaches the panel with NO gate change, the gate panel shows the
//     preview factory state, and members still see nothing.
//   - The panel presents the deployment configuration state honestly:
//     this stack wires the Entra environment, so no "not configured"
//     banner appears and authorization can start (the OAuth round trip
//     itself is covered by the API contract tests; no real Microsoft
//     365 tenant is involved anywhere in this batch).
//   - The tenant enable path works through the real UI: the admin
//     promotes j5-connectors to available in the gate panel.
//   - Q8: the automation rule builder names the cross-app record
//     action with the app-to-app linkage phrasing and shows its
//     guidance line.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { configureRuntime, createApp, login, provision, publish } = require('../../packages/db/test/support.cjs');

configureRuntime();
const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

async function launch() {
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
  page.setDefaultTimeout(15000);
  return { browser, page };
}

async function signIn(page, identity) {
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.getByRole('button', { name: 'アカウントメニュー' }).waitFor();
}

test('J5 browser: factory preview reaches the connectors tab; tenant promotion works', async () => {
  const owner = await provision({ isAdmin: true });
  await login(owner);
  const { browser, page } = await launch();
  try {
    await signIn(page, owner);

    // The gate panel reports the preview factory state for
    // j5-connectors (J5-2) -- no override has been set for this tenant.
    await page.getByRole('button', { name: 'アカウントメニュー' }).click();
    await page.getByRole('button', { name: 'ユーザー・組織', exact: true }).click();
    await page.getByRole('button', { name: '機能ゲート', exact: true }).click();
    const gateRow = page.locator('tr', { hasText: 'j5-connectors' });
    await gateRow.waitFor();
    assert.ok((await gateRow.textContent()).includes('プレビュー（管理者のみ）'),
      'j5-connectors factory state must read as preview');

    // Connectors tab at factory preview: the administrator lands on
    // the working panel directly (no gate change first).
    await page.getByRole('button', { name: '連携コネクタ', exact: true }).click();
    await page.getByRole('heading', { name: '連携コネクタ' }).waitFor();
    // This stack is configured, so the "not configured" state must
    // NOT be presented.
    assert.equal(await page.locator('text=Microsoft 365 連携は未設定です').count(), 0,
      'a configured deployment must not show the not-configured banner');

    const form = page.locator('form').filter({ hasText: '相手テナント ID' }).first();
    await form.locator('label', { hasText: '名前' }).first().locator('input').fill('Browser Teams');
    await form.getByRole('button', { name: '接続を作成', exact: true }).click();
    await page.getByText('接続を作成しました。', { exact: true }).waitFor();
    await page.getByText('Browser Teams', { exact: true }).waitFor();
    await page.getByText('認証待ち', { exact: true }).waitFor();

    // Start authorization: the button is live on a configured
    // deployment and the panel surfaces the authorize link plus the
    // return-URL completion field.
    const authorizeButton = page.getByRole('button', { name: '認証する', exact: true });
    assert.equal(await authorizeButton.isEnabled(), true, 'authorize must be enabled when configured');
    await authorizeButton.click();
    await page.getByText('認証を開始しました。リンク先で認証を完了してください。', { exact: true }).waitFor();
    await page.getByRole('link', { name: '認証ページを開く' }).waitFor();
    const href = await page.getByRole('link', { name: '認証ページを開く' }).getAttribute('href');
    assert.ok(href && href.includes('oauth2/v2.0/authorize'), `authorize link expected, got ${href}`);
    assert.ok(href.includes('code_challenge_method=S256'), 'PKCE S256 must be on the authorize link');

    // Tenant enable path: promote the gate to available through the
    // real gate UI.
    await page.getByRole('button', { name: '機能ゲート', exact: true }).click();
    await page.getByText('j5-connectors', { exact: true }).waitFor();
    await page.getByLabel('j5-connectors', { exact: true }).selectOption('available');
    await page.getByText('機能ゲートを保存しました。', { exact: true }).waitFor();
  } finally {
    await browser.close();
  }
});

test('J5 browser Q8: rule builder names the cross-app action as app-to-app linkage', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'j52link');
  await publish(token, app.id);
  const { browser, page } = await launch();
  try {
    await signIn(page, owner);
    await page.locator('.sb-approw').filter({ hasText: 'Orders' }).first().click();
    await page.getByRole('button', { name: 'その他', exact: true }).click();
    await page.getByRole('menuitem', { name: '設定', exact: true }).click();
    await page.getByRole('button', { name: '自動化', exact: true }).click();

    const actionsFieldset = page.locator('fieldset', { hasText: '操作（上から順に実行）' });
    await actionsFieldset.waitFor();
    const typeSelect = actionsFieldset.locator('select').first();
    const optionTexts = await typeSelect.locator('option').allTextContents();
    assert.ok(optionTexts.some((text) => text.includes('別アプリにレコードを追加（アプリ間連携）')),
      `CREATE_RECORD must be labelled as app-to-app linkage, got: ${optionTexts.join(' / ')}`);
    await typeSelect.selectOption('CREATE_RECORD');
    await page.getByText('アプリ間連携：選んだアプリに新しいレコードを作成し、このレコードの値を引き継げます。',
      { exact: true }).waitFor();
  } finally {
    await browser.close();
  }
});
