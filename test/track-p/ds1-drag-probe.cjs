'use strict';
/* Probe: replicate DS-1's first drag with 30s timeouts to distinguish
 * a real drag regression from environment timeout flakiness. */
require('/workspace/test/browser/secure-context.cjs');
const { randomUUID } = require('node:crypto');
const { chromium } = require('playwright');
const { createApp, expectRequest, login, provision, publish } = require('/workspace/packages/db/test/support.cjs');
const origin = process.env.TEST_WEB_URL ?? 'http://web:5173';
(async () => {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token, 'probe');
  const root = '/apps/' + app.id;
  const write = (s, m, p, b) => expectRequest(s, root + p, { method: m, token, body: b });
  const add = (b) => write(201, 'POST', '/fields', b);
  const title = await add({ name: 'Title', code: 'title', type: 'text' });
  const qty = await add({ name: 'Quantity', code: 'quantity', type: 'number' });
  const layout = [title, qty].map(({ fieldId }) => ({ id: randomUUID(), cells: [{ fieldId, width: 12 }] }));
  await write(200, 'PUT', '/draft/layout', layout);
  await publish(token, app.id);
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1500 } });
  page.setDefaultTimeout(30000);
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(owner.email);
  await page.getByLabel('パスワード', { exact: true }).fill(owner.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.locator('.app-card').filter({ hasText: /Orders/ }).click();
  await page.getByRole('button', { name: '設定', exact: true }).click();
  const canvas = page.locator('.form-canvas');
  await canvas.getByRole('heading', { name: 'フォームのレイアウト' }).waitFor();
  const card = (f) => canvas.locator('[data-field="' + f.fieldId + '"]');
  const afterQuantity = canvas.locator('[data-drop="after:' + qty.fieldId + '"]');
  const putPromise = page.waitForResponse((r) => r.request().method() === 'PUT'
    && r.url().endsWith('/api/apps/' + app.id + '/draft/layout') && r.ok(), { timeout: 30000 });
  const from = await card(title).boundingBox();
  const to = await afterQuantity.boundingBox();
  console.log('boxes', JSON.stringify(from), JSON.stringify(to));
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 20 });
  console.log('dragging-status', await canvas.locator('[data-layout-status="dragging"]').count(),
    'is-over', await afterQuantity.and(canvas.locator('.is-over')).count());
  await page.mouse.up();
  const resp = await putPromise;
  const rows = resp.request().postDataJSON();
  console.log('PUT-ROWS', JSON.stringify(rows.map((r) => r.cells.map((c) => [c.fieldId === title.fieldId ? 'TITLE' : 'QTY', c.width]))));
  await browser.close();
})().catch((e) => { console.error('PROBE-FAILED', e); process.exit(1); });
