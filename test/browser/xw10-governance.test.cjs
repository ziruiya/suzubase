// X-W10 governance chain browser coverage (closing standard 13):
// the tenant governance console renders its settings form for a
// tenant administrator, the application governance panel renders
// inside application settings, a general member gets no actionable
// governance surface anywhere (the API refuses with 403 and the
// panels stay unrendered / formless), and with the feature gate
// deferred the console answers with the not-available note.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const {
  configureRuntime, createApp, expectRequest, login, provision,
} = require('../../packages/db/test/support.cjs');

configureRuntime();
const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

async function signIn(page, account) {
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(account.email);
  await page.getByLabel('パスワード', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.getByRole('button', { name: 'アカウントメニュー' }).waitFor();
}

async function enableGovernance(token, tenantAdmin, reviewer, approver) {
  await expectRequest(200, '/tenant/feature-gates/xw10-customization-governance', {
    method: 'PUT', token, body: { state: 'available' },
  });
  await expectRequest(200, '/tenant/customization-governance/settings', {
    method: 'PUT', token: tenantAdmin,
    body: {
      governanceEnabled: true, mode: 'STANDARD', mandatory: false,
      reviewerPool: [reviewer.userId], approverPool: [approver.userId],
    },
  });
}

test('XW10 browser: governance surfaces follow the role matrix', async () => {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const reviewer = await provision({ tenantId: admin.tenantId });
  const approver = await provision({ tenantId: admin.tenantId });
  const member = await provision({ tenantId: admin.tenantId });
  await enableGovernance(adminToken, adminToken, reviewer, approver);
  const app = await createApp(adminToken, 'gov-ui');

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    // Tenant administrator: the console shows the settings form.
    const adminPage = await browser.newPage();
    await signIn(adminPage, admin);
    await adminPage.getByRole('button', { name: 'アカウントメニュー' }).click();
    await adminPage.getByRole('button', { name: 'ユーザー・組織' }).click();
    await adminPage.getByRole('button', { name: 'カスタマイズ管理', exact: true }).click();
    await adminPage.getByLabel('カスタマイズ管理を有効化').waitFor();
    await adminPage.getByRole('button', { name: '保存', exact: true }).first().waitFor();
    await adminPage.getByLabel('審査者プール').waitFor();

    // Application administrator: the governance panel renders inside
    // the application settings customization tab.
    await adminPage.getByRole('button', { name: 'アプリ一覧に戻る' }).click();
    await adminPage.locator('.sb-approw', { hasText: app.name }).click();
    await adminPage.getByRole('heading', { name: app.name }).waitFor();
    await adminPage.getByRole('button', { name: 'その他', exact: true }).click();
    await adminPage.getByRole('menuitem', { name: '設定', exact: true }).click();
    await adminPage.getByRole('button', { name: 'カスタマイズ', exact: true }).click();
    await adminPage.getByRole('button', { name: '申請を作成', exact: true }).waitFor();
    await adminPage.getByText('このアプリは強制モードの対象です。').waitFor();
    await adminPage.close();

    // General member: no actionable governance surface. The app
    // panel never renders (its list call is refused with 403), and
    // the directory console shows no settings form.
    const memberPage = await browser.newPage();
    await signIn(memberPage, member);
    const directoryButton = memberPage.getByRole('button', { name: 'ユーザー・組織' });
    if (await directoryButton.count()) {
      await directoryButton.click();
      const govTab = memberPage.getByRole('button', { name: 'カスタマイズ管理', exact: true });
      if (await govTab.count()) {
        await govTab.click();
        await memberPage.waitForTimeout(1500);
        assert.equal(
          await memberPage.getByLabel('カスタマイズ管理を有効化').count(), 0,
          'member must not see the governance settings form',
        );
      }
      await memberPage.getByRole('button', { name: 'アプリ一覧に戻る' }).click();
      await memberPage.getByRole('button', { name: 'アカウントメニュー' }).waitFor();
    }
    const card = memberPage.locator('.sb-approw', { hasText: app.name });
    if (await card.count()) {
      await card.first().click();
      await memberPage.getByRole('button', { name: 'その他', exact: true }).click();
      await memberPage.getByRole('menuitem', { name: '設定', exact: true }).click();
      await memberPage.getByRole('button', { name: 'カスタマイズ', exact: true }).click();
      await memberPage.waitForTimeout(1500);
      assert.equal(
        await memberPage.getByRole('button', { name: '申請を作成', exact: true }).count(), 0,
        'member must not see the governance request form',
      );
    }
    await memberPage.close();
  } finally {
    await browser.close();
  }
});

test('XW10 browser: gate deferred shows the not-available note', async () => {
  const admin = await provision({ isAdmin: true });
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage();
    await signIn(page, admin);
    await page.getByRole('button', { name: 'アカウントメニュー' }).click();
    await page.getByRole('button', { name: 'ユーザー・組織' }).click();
    await page.getByRole('button', { name: 'カスタマイズ管理', exact: true }).click();
    await page.getByText('カスタマイズ管理は現在利用できません').waitFor();
    assert.equal(await page.getByLabel('カスタマイズ管理を有効化').count(), 0);
    await page.close();
  } finally {
    await browser.close();
  }
});
