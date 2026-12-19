const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const {
  addField, expectRequest, login, provision, publish,
} = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

async function signIn(page, identity) {
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード').fill(identity.password);
  await page.getByRole('button', { name: 'ログイン' }).click();
  await page.getByRole('button', { name: 'アカウントメニュー' }).waitFor();
}

test('R4 portals UI: published widget renders for the owner, manager publishes, member sees neither', async () => {
  const admin = await provision({ isAdmin: true });
  const member = await provision({ tenantId: admin.tenantId });
  const adminToken = await login(admin);
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token: adminToken, body: { name: 'R4 Browser Vault', visibility: 'members-only' },
  });
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token: adminToken, body: { code: 'r4-browser', name: 'Vault App', spaceId: space.id, acceptRestrictedSpacePlacement: true }, // CORE-B1: restricted-space fixture app
  });
  const field = await addField(adminToken, app.id, 'title', 'text');
  await publish(adminToken, app.id);
  await expectRequest(201, '/apps/' + app.id + '/records', {
    method: 'POST', token: adminToken, body: { data: { [field.fieldId]: 'browser-secret-row' } },
  });
  const home = await expectRequest(200, '/portals/home', { token: adminToken });
  const portalId = home.portal.id;
  const draft = await expectRequest(200, '/portals/' + portalId + '/draft', { token: adminToken });
  await expectRequest(200, '/portals/' + portalId + '/draft', {
    method: 'PUT', token: adminToken,
    body: {
      baseVersion: draft.baseVersion, baseRevision: draft.revision,
      pages: [{
        id: 'main', title: 'Main',
        widgets: [{
          instanceId: 'vault-list', typeId: 'record-list',
          config: { appId: app.id }, layout: { x: 0, y: 0, w: 12, h: 6 },
        }],
      }],
    },
  });
  await expectRequest(201, '/portals/' + portalId + '/publish', { method: 'POST', token: adminToken, body: {} });

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(10000);
    await signIn(page, admin);
    // The published record-list widget renders its data on the home portal.
    await page.getByText('browser-secret-row').waitFor();
    // Portal manager: create a portal, add a rich-text widget, publish it.
    await page.getByRole('button', { name: 'アカウントメニュー' }).click();
    await page.getByRole('button', { name: 'ポータル' }).click();
    await page.getByRole('heading', { name: 'ポータル一覧' }).waitFor();
    await page.getByLabel('新しいポータル名').fill('Browser Portal');
    await page.getByRole('button', { name: 'ポータルを作成' }).click();
    await page.getByRole('heading', { name: 'Browser Portalを編集' }).waitFor();
    await page.getByRole('button', { name: 'ページを追加' }).click();
    await page.getByLabel('ブロックの種類').selectOption('rich-text');
    await page.getByRole('button', { name: 'ウィジェットを追加' }).click();
    await page.getByRole('button', { name: '公開', exact: true }).click();
    await page.getByText(/バージョン 1 を公開しました。/).waitFor();
    await page.getByText('v1 · 公開済み').waitFor();

    const page2 = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page2.setDefaultTimeout(10000);
    await signIn(page2, member);
    // No portal management for non-admins, and the private-space widget is
    // not even rendered for the member.
    assert.equal(await page2.getByRole('button', { name: 'ポータル' }).count(), 0);
    assert.equal(await page2.getByText('browser-secret-row').count(), 0);
  } finally {
    await browser.close();
  }
});
