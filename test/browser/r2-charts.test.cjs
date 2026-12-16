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
    await page.getByLabel('メールアドレス').fill(identity.email);
    await page.getByLabel('パスワード').fill(identity.password);
    await page.getByRole('button', { name: 'ログイン' }).click();
    await page.getByRole('button', { name: /Orders r2-ui/ }).and(page.locator('.app-card')).click();
    await page.locator('.sb-rtable tbody tr').first().waitFor();

    // Saved chart from the selector renders an SVG column chart.
    await page.getByRole('button', { name: 'その他', exact: true }).click();
    await page.getByRole('menuitem', { name: 'グラフ', exact: true }).click();
    // The panel now opens on the first saved chart; switch to ad hoc first so
    // selecting the saved chart from the list is a real change that runs it.
    await page.getByRole('combobox', { name: 'グラフ', exact: true }).selectOption('adhoc');
    await page.getByRole('combobox', { name: 'グラフ', exact: true }).selectOption({ label: 'Deals by status' });
    await page.locator('svg[aria-label="縦棒グラフ"]').waitFor();
    assert.ok(await page.locator('svg[aria-label="縦棒グラフ"] rect').count() >= 2);

    // Switching the rendering type re-renders the same data as a table.
    await page.getByLabel('表示形式').selectOption('table');
    await page.locator('table.data-table').waitFor();
    const tableText = await page.locator('table.data-table').innerText();
    assert.match(tableText, /Open/);
    assert.match(tableText, /2/);

    // Ad hoc: group by status with a sum, rendered as bars.
    await page.getByRole('combobox', { name: 'グラフ', exact: true }).selectOption('adhoc');
    await page.getByLabel('グループ（大）').selectOption(status.fieldId);
    await page.getByLabel('集計').selectOption('sum');
    await page.getByLabel('フィールド').selectOption(amount.fieldId);
    await page.getByRole('button', { name: '集計', exact: true }).click();
    await page.locator('svg[aria-label="横棒グラフ"]').waitFor();

    // Settings → Charts: create a chart in the draft.
    await page.getByRole('button', { name: 'レコード一覧に戻る' }).click();
    await page.getByRole('button', { name: 'その他', exact: true }).click();
    await page.getByRole('menuitem', { name: '設定', exact: true }).click();
    await page.getByRole('button', { name: 'グラフ', exact: true }).click();
    await page.getByLabel('グラフ名').fill('Won deals');
    await page.getByLabel('グループ（大）').selectOption(status.fieldId);
    await page.getByRole('button', { name: 'グラフを下書きに追加' }).click();
    await page.getByText('グラフを下書きに保存しました').waitFor();
    await page.getByText('Won deals').waitFor();
  } finally {
    await browser.close();
  }
});
