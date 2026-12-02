const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { expectRequest, login, provision } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const apiOrigin = process.env.TEST_API_URL ?? 'http://api:3000';

async function signIn(page, identity) {
  await page.goto(origin);
  await page.getByLabel('Email or login name').fill(identity.email);
  await page.getByLabel('Password').fill(identity.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
}

test('R2 customization: isolated iframe, resource controls and cross-tenant denial', async () => {
  const admin = await provision({ isAdmin: true });
  const member = await provision({ isAdmin: false });
  const adminToken = await login(admin);
  const memberToken = await login(member);
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token: adminToken, body: { code: 'r2-custom-browser', name: 'R2 Custom Browser' },
  });

  const denied = await fetch(`${apiOrigin}/apps/${app.id}/customization/resources`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'denied', kind: 'css', content: 'body { display: none }' }),
  });
  assert.equal(denied.status, 403);

  await expectRequest(201, `/apps/${app.id}/customization/resources`, {
    method: 'POST',
    token: adminToken,
    body: {
      name: 'isolated-js',
      kind: 'javascript',
      content: `document.body.dataset.customization = 'active';`,
      sortOrder: 0,
      enabled: true,
    },
  });
  await expectRequest(201, `/apps/${app.id}/customization/resources`, {
    method: 'POST',
    token: adminToken,
    body: {
      name: 'isolated-css',
      kind: 'css',
      content: `body[data-customization="active"] { --suzubase-isolated: 1; }`,
      sortOrder: 1,
      enabled: true,
    },
  });

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(10000);
    await signIn(page, admin);
    await page.getByRole('button', { name: 'R2 Custom Browser' }).click();
    await page.getByTitle('SuzuBase isolated customization').waitFor({ state: 'attached' });
    const frame = page.frameLocator('iframe[title="SuzuBase isolated customization"]');
    await frame.locator('body').waitFor({ state: 'attached' });
    let customization = null;
    for (let attempt = 0; attempt < 100 && customization !== 'active'; attempt += 1) {
      customization = await frame.locator('body').evaluate((body) => body.dataset.customization ?? null);
      if (customization !== 'active') await page.waitForTimeout(100);
    }
    assert.equal(customization, 'active');
    const data = await frame.locator('body').evaluate((body) => {
      let credentialRead = 'allowed';
      let localStorageRead = 'allowed';
      try { void window.parent.localStorage.getItem('session'); credentialRead = 'denied'; } catch { credentialRead = 'failed'; }
      try { void window.localStorage.getItem('x'); localStorageRead = 'denied'; } catch { localStorageRead = 'failed'; }
      return {
        customization: body.dataset.customization ?? null,
        credentialRead,
        localStorageRead,
      };
    });
    assert.equal(data.customization, 'active');
    assert.equal(data.credentialRead, 'failed');
    assert.equal(data.localStorageRead, 'failed');

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Customization' }).click();
    await page.getByText('isolated-js').waitFor();
    const jsRow = page.getByText('isolated-js').locator('xpath=ancestor::li');
    await jsRow.getByRole('button', { name: 'Disable' }).click();
    await page.getByRole('button', { name: 'Enable' }).first().waitFor();
    page.once('dialog', (dialog) => dialog.accept());
    await page.getByRole('button', { name: 'Emergency disable all customization' }).click();
    await page.getByRole('button', { name: 'Enable' }).first().waitFor();
  } finally {
    await browser.close();
  }
});
