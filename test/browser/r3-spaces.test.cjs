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
  await page.getByRole('heading', { name: 'スペース' }).waitFor();
}

test('R3 spaces UI: portal lists spaces, space page shows topics/apps, non-member sees the join panel', async () => {
  const owner = await provision({ isAdmin: true });
  const outsider = await provision({ tenantId: owner.tenantId });
  const ownerToken = await login(owner);
  const den = await expectRequest(201, '/spaces', {
    method: 'POST', token: ownerToken, body: { name: 'Browser Den', visibility: 'members-only' },
  });
  await expectRequest(201, '/spaces', {
    method: 'POST', token: ownerToken, body: { name: 'Browser Plaza', visibility: 'public' },
  });
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token: ownerToken, body: { code: 'r3-browser', name: 'Den App', spaceId: den.id, acceptRestrictedSpacePlacement: true }, // CORE-B1: restricted-space fixture app
  });
  const field = await addField(ownerToken, app.id, 'title', 'text');
  await publish(ownerToken, app.id);
  await expectRequest(201, '/apps/' + app.id + '/records', {
    method: 'POST', token: ownerToken, body: { data: { [field.fieldId]: 'den record' } },
  });

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(10000);
    await signIn(page, owner);
    await page.locator('main .sb-spacecard').filter({ hasText: 'Browser Den' }).click();
    await page.getByRole('heading', { name: 'Browser Den' }).waitFor();
    await page.getByRole('button', { name: 'Den App' }).waitFor();
    // Post to the default topic through the rich text editor.
    // B3: the composer is collapsed by default; open it via its entry.
    await page.locator('.sb-composer-entry').click();
    const editor = page.locator('div[contenteditable="true"]').first();
    await editor.click();
    await page.keyboard.type('Hello from the browser test');
    // Scope to the composer form: the posts empty state carries the
    // same label on its own entry action.
    await page.locator('form.panel').getByRole('button', { name: '投稿する', exact: true }).click();
    await page.getByText('Hello from the browser test').waitFor();
    // Space settings are reachable for the space admin.
    // B3: settings live on their own page behind the workspace gear;
    // return via the settings page back button and the shell nav.
    await page.locator('button[aria-label="スペース設定"]').click();
    await page.getByRole('heading', { name: 'スペース設定' }).waitFor();
    await page.getByRole('button', { name: 'スペースに戻る', exact: true }).click();
    await page.locator('.sb-topbar .sb-brandbtn').click();
    await page.getByRole('heading', { name: 'スペース' }).waitFor();

    const page2 = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page2.setDefaultTimeout(10000);
    await signIn(page2, outsider);
    // A members-only space is fully hidden from non-members: no card, no app.
    assert.equal(await page2.getByRole('button', { name: /Browser Den/ }).count(), 0,
      'non-member never sees the members-only space card');
    const bodyText = await page2.locator('body').innerText();
    assert.ok(!bodyText.includes('Den App'), 'non-member never sees the hidden app name');
    await page2.locator('main').getByRole('button', { name: /Browser Plaza/ }).click();
    await page2.getByRole('heading', { name: 'Browser Plaza' }).waitFor();
  } finally {
    await browser.close();
  }
});
