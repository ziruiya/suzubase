const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const {
  expectRequest, login, provision, publish,
} = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

async function signIn(page, identity) {
  await page.goto(origin);
  await page.getByLabel('Email or login name').fill(identity.email);
  await page.getByLabel('Password').fill(identity.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
}

test('R5 search UI: header search, highlight, open record, in-app full-text search', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token, body: { code: 'r5-browser', name: 'Search Browser App' },
  });
  const field = await expectRequest(201, '/apps/' + app.id + '/fields', {
    method: 'POST', token, body: { name: 'name', code: 'name', type: 'text', searchMode: 'name' },
  });
  await publish(token, app.id);
  const record = await expectRequest(201, '/apps/' + app.id + '/records', {
    method: 'POST', token, body: { data: { [field.fieldId]: 'ブラウザ検索対象レコード' } },
  });
  await expectRequest(201, '/apps/' + app.id + '/records/' + record.id + '/comments', {
    method: 'POST', token, body: { parts: [{ kind: 'text', text: 'ブラウザコメント本文です' }] },
  });
  await expectRequest(200, '/search/admin/sync', { method: 'POST', token, body: {} });

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(10000);
    await signIn(page, admin);

    // Header global search: type, submit, see the hit with a <mark> highlight.
    await page.getByRole('searchbox', { name: 'Global search' }).fill('ブラウザ検索');
    await page.locator('.global-search-form button[type="submit"]').click();
    await page.getByRole('heading', { name: 'Global search' }).waitFor();
    await page.getByText('1 record found').waitFor();
    await page.locator('.search-result-app', { hasText: 'Search Browser App' }).waitFor();
    const mark = page.locator('.search-snippet mark').first();
    await mark.waitFor();
    assert.equal(await mark.textContent(), 'ブラウザ検索');

    // Open the record from the result.
    await page.locator('.search-result-open').click();
    await page.getByText('ブラウザ検索対象レコード').first().waitFor();

    // Back home, open the app, then use the in-app full-text search entry.
    await page.getByRole('button', { name: 'Applications' }).click();
    await page.getByRole('button', { name: 'Search Browser App' }).and(page.locator('.app-card')).click();
    await page.getByRole('button', { name: 'Full-text search in this app' }).click();
    await page.getByRole('heading', { name: 'Global search' }).waitFor();
    await page.locator('.search-form input[type="search"]').first().fill('ブラウザコメント');
    await page.locator('form .primary[type="submit"]').click();
    await page.getByText('1 record found').waitFor();
    await page.locator('.search-source', { hasText: 'Comment' }).first().waitFor();
  } finally {
    await browser.close();
  }
});
