const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const {
  addField, createApp, expectRequest, login, provision, publish,
} = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

test('R2 charts UI: ad hoc aggregation renders, saved chart opens from the list, settings CRUD', async () => {
  const identity = await provision();
  const token = await login(identity);
  const app = await createApp(token, 'r2-ui');
  const base = '/apps/' + app.id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const status = await request(201, 'POST', '/fields', {
    name: 'Status', code: 'status', type: 'select',
    options: [{ value: 'open', label: 'Open' }, { value: 'won', label: 'Won' }],
  });
  const amount = await addField(token, app.id, 'amount', 'number');
  await publish(token, app.id);
  await request(201, 'POST', '/records', { data: { [status.fieldId]: 'open', [amount.fieldId]: '10' } });
  await request(201, 'POST', '/records', { data: { [status.fieldId]: 'open', [amount.fieldId]: '20' } });
  await request(201, 'POST', '/records', { data: { [status.fieldId]: 'won', [amount.fieldId]: '7' } });
  // A saved column chart, published before the browser session.
  await request(201, 'POST', '/draft/charts', {
    name: 'Deals by status', type: 'column',
    groupBy: [{ fieldId: status.fieldId }], measures: [{ kind: 'count' }],
  });
  await publish(token, app.id);

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(10000);
    await page.goto(origin);
    await page.getByLabel('Email or login name').fill(identity.email);
    await page.getByLabel('Password').fill(identity.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('button', { name: /Orders r2-ui/ }).and(page.locator('.app-card')).click();
    await page.getByRole('button', { name: 'Record 1', exact: true }).waitFor();

    // Saved chart from the selector renders an SVG column chart.
    await page.getByRole('button', { name: 'Charts' }).click();
    await page.getByLabel('Chart', { exact: true }).selectOption({ label: 'Deals by status' });
    await page.locator('svg[aria-label="Column chart"]').waitFor();
    assert.ok(await page.locator('svg[aria-label="Column chart"] rect').count() >= 2);

    // Switching the rendering type re-renders the same data as a table.
    await page.getByLabel('Display type').selectOption('table');
    await page.locator('table.data-table').waitFor();
    const tableText = await page.locator('table.data-table').innerText();
    assert.match(tableText, /Open/);
    assert.match(tableText, /2/);

    // Ad hoc: group by status with a sum, rendered as bars.
    await page.getByLabel('Chart', { exact: true }).selectOption('adhoc');
    await page.getByLabel('Group (large)').selectOption(status.fieldId);
    await page.getByLabel('Aggregation').selectOption('sum');
    await page.getByLabel('Field').selectOption(amount.fieldId);
    await page.getByRole('button', { name: 'Aggregate' }).click();
    await page.locator('svg[aria-label="Bar chart"]').waitFor();

    // Settings → Charts: create a chart in the draft.
    await page.getByRole('button', { name: 'Back to records' }).click();
    await page.getByRole('button', { name: 'Settings' }).click();
    await page.getByRole('button', { name: 'Charts', exact: true }).click();
    await page.getByLabel('Chart name').fill('Won deals');
    await page.getByLabel('Group (large)').selectOption(status.fieldId);
    await page.getByRole('button', { name: 'Add chart to draft' }).click();
    await page.getByText('Chart saved to the draft.').waitFor();
    await page.getByText('Won deals').waitFor();
  } finally {
    await browser.close();
  }
});
