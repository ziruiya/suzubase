const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { addField, expectRequest, login, provision, publish } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const apiOrigin = process.env.TEST_API_URL ?? 'http://api:3000';
// Real 120x80 PNG, generated with the API's own pure-JS codec (pngjs).
const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAHgAAABQCAYAAADSm7GJAAABYUlEQVR4Ae3BgQ2AAAgDsDp2uJ/rH4T24f2CIBgEQRAEQTAIgiAIgmAQBEEQBMEgCIIgCIJBEARBEASDIAiCIAgGQRAEQRAMgiAIgiAYBEEQBEEwCIIgCIJgEARBEATBIAiCIAiCQRAEQRAEgyAIgiAIBkEQ1DiL1TiLVZ3FapzFapzFapzFapzFqs5iNc5iNc5iNc5iNc5iNc5iVWexGmexGmexGmexGmexqrNYjbNYjbNYjbNYjbNY1Vmsxlmsxlmsxlmsxlmsxlms6ixW4yxW4yxW4yxW4yxWdRarcRarcRarcRarcRarOovVOIvVOIvVOIvVOIvVOItVncVqnMVqnMVqnMVqnMWqzmI1zmI1zmI1zmI1zmJVZ7EaZ7EaZ7EaZ7EaZ7EaZ7Gqs1iNs1iNs1iNs1iNs1jVWazGWazGWazGWazGWazqLFbjLFbjLFbjLFbjLFbjLFZ1FqtxFvsBfL4EttNYCeAAAAAASUVORK5CYII=', 'base64');

async function signIn(page, identity) {
  await page.goto(origin);
  await page.getByLabel('Email or login name').fill(identity.email);
  await page.getByLabel('Password').fill(identity.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
}

test('R7 wave 1 browser: thumbnails render, record/list print pages, F5 reuse with subtable rows',
  { timeout: 240000 }, async () => {
    const admin = await provision({ isAdmin: true });
    const token = await login(admin);
    const app = await expectRequest(201, '/apps', {
      method: 'POST', token, body: { code: 'r7w1-browser', name: 'Wave1 Browser App' },
    });
    const base = '/apps/' + app.id;
    const title = await addField(token, app.id, 'title', 'text');
    const photo = await addField(token, app.id, 'photo', 'attachment');
    const childId = randomUUID();
    const lines = await expectRequest(201, base + '/fields', {
      method: 'POST', token,
      body: {
        code: 'lines', name: 'lines', type: 'table',
        table: {
          fields: [{ fieldId: childId, name: 'item', code: 'item', type: 'text', required: false }],
          minRows: 0, maxRows: 5, addRows: true, deleteRows: true, reorderRows: true,
        },
      },
    });
    await publish(token, app.id);
    const upload = await fetch(new URL(base + '/files?' + new URLSearchParams({ name: 'photo.png', type: 'image/png' }), apiOrigin), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
      body: PNG_BYTES,
    });
    assert.equal(upload.status, 201);
    const file = await upload.json();
    const record = await expectRequest(201, base + '/records', {
      method: 'POST', token,
      body: {
        data: {
          [title.fieldId]: 'Print me',
          [photo.fieldId]: JSON.stringify([file.id]),
          [lines.fieldId]: JSON.stringify([{ rowId: randomUUID(), data: { [childId]: 'Widget' } }]),
        },
      },
    });
    assert.equal(String(record.recordNo), '1');

    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
    try {
      const page = await browser.newPage();
      await signIn(page, admin);
      await page.locator('.app-card').filter({ hasText: /Wave1 Browser App/ }).click();
      await page.getByRole('button', { name: 'Record 1', exact: true }).waitFor();
      // P2: list cards render the server thumbnail for image attachments.
      await page.locator('img.attachment-thumb').first().waitFor();
      await page.getByRole('button', { name: 'Record 1', exact: true }).click();
      await page.getByRole('heading', { name: 'Record 1' }).waitFor();
      // P2: detail view renders the thumbnail too.
      await page.locator('img.attachment-thumb').first().waitFor();
      // P3: record print page shows the authorized values and the
      // comments exclusion note; system fields are not printed as fields.
      await page.getByRole('button', { name: 'Print', exact: true }).click();
      await page.getByText('Comments are not included in this printout.').waitFor();
      assert.ok(await page.getByText('Print me').count() >= 1);
      await page.getByRole('button', { name: 'Back to record' }).click();
      await page.getByRole('heading', { name: 'Record 1' }).waitFor();
      // F5: reuse prefills the new-record form (incl. subtable rows),
      // saving creates a NEW record; the original is untouched.
      await page.getByRole('button', { name: 'Reuse as new record' }).click();
      await page.getByLabel('title').waitFor();
      assert.equal(await page.getByLabel('title').inputValue(), 'Print me');
      assert.ok(await page.evaluate(() =>
        [...document.querySelectorAll('input')].some((input) => input.value === 'Widget')));
      await page.getByRole('button', { name: 'Save to server' }).click();
      await page.getByRole('heading', { name: 'Record 2' }).waitFor();
      assert.ok(await page.getByText('Print me').count() >= 1);
      // P4/G7: list print entry renders the current list as a table.
      await page.getByRole('button', { name: 'Wave1 Browser App' }).click();
      await page.getByRole('button', { name: 'Record 1', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Print list' }).click();
      await page.locator('.print-table tbody tr').first().waitFor();
      assert.equal(await page.locator('.print-table tbody tr').count(), 2);
      assert.ok(await page.getByText('2 records').count() >= 1);
    } finally {
      await browser.close();
    }
  });

test('R7 wave 1 browser: search-mode list print traverses beyond the first 50 matches',
  { timeout: 240000 }, async () => {
    const admin = await provision({ isAdmin: true });
    const token = await login(admin);
    const app = await expectRequest(201, '/apps', {
      method: 'POST', token, body: { code: 'r7w1-search-print', name: 'Wave1 Search Print' },
    });
    const base = '/apps/' + app.id;
    const tag = await expectRequest(201, base + '/fields', {
      method: 'POST', token, body: { name: 'tag', code: 'tag', type: 'text', searchMode: 'name' },
    });
    await publish(token, app.id);
    for (let i = 0; i < 60; i += 1) {
      await expectRequest(201, base + '/records', {
        method: 'POST', token, body: { data: { [tag.fieldId]: 'PrintBatch' } },
      });
    }
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
    try {
      const page = await browser.newPage();
      await signIn(page, admin);
      await page.locator('.app-card').filter({ hasText: /Wave1 Search Print/ }).click();
      await page.getByLabel('Search value').waitFor();
      await page.getByLabel('Search value').fill('PrintBatch');
      await page.getByRole('button', { name: 'Search', exact: true }).click();
      // The interactive list shows one window (50); the printout must
      // traverse every window and contain all 60 matches (W1-CODE-03).
      await page.getByRole('button', { name: 'Print list' }).waitFor();
      await page.getByRole('button', { name: 'Print list' }).click();
      await page.locator('.print-table tbody tr').first().waitFor();
      assert.equal(await page.locator('.print-table tbody tr').count(), 60);
      assert.ok(await page.getByText('60 records').count() >= 1);
    } finally {
      await browser.close();
    }
  });
