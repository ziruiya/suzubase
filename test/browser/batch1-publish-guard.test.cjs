const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { addField, createApp, expectRequest, login, provision, publish } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

// Batch 1 segment B (P2-01): a guard-less settings-tab publish refused by
// the low-risk acknowledgement gate must name every unacknowledged item in
// the real UI (never only an error code), let the user confirm each one, and
// then publish.
test('B-UI P2-01 settings-tab publish: 409 unacknowledged items are listed one by one, confirmed, then published', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'b1-guard-ui');
  const base = '/apps/' + app.id;
  const amount = await addField(token, app.id, 'amount', 'number');
  const price = await addField(token, app.id, 'price', 'number');
  await publish(token, app.id);
  await expectRequest(201, base + '/draft/views', { method: 'POST', token, body: {
    name: 'By amount', conditions: [], sort: { fieldId: amount.fieldId, direction: 'asc' },
    columns: [{ fieldId: amount.fieldId, width: 140 }, { fieldId: price.fieldId, width: 140 }],
  } });
  const before = await publish(token, app.id);
  for (const [field, name] of [[amount, 'Amount renamed'], [price, 'Price renamed']]) {
    await expectRequest(200, base + '/draft/fields/' + field.fieldId, { method: 'PATCH', token, body: { name } });
  }
  const expectedIds = [`view-reference:${amount.fieldId}`, `view-reference:${price.fieldId}`].sort();

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1400 } });
    page.setDefaultTimeout(15000);
    const button = (name) => page.getByRole('button', { name, exact: true });
    await page.goto(origin);
    await page.getByLabel('メールアドレス').fill(owner.email);
    await page.getByLabel('パスワード', { exact: true }).fill(owner.password);
    await button('ログイン').click();
    await page.locator('.sb-approw').filter({ hasText: 'Orders' }).click();
    await button('その他').click();
  await page.getByRole('menuitem', { name: '設定', exact: true }).click();
    await page.locator('nav.tabs').getByRole('button', { name: '権限', exact: true }).click();
    await button('確認して公開').click();

    const refused = page.getByTestId('impact-unacknowledged');
    await refused.waitFor();
    await page.getByText('以下 2 项尚未确认', { exact: false }).or(page.getByText('次の 2 件がまだ確認されていない', { exact: false })).first().waitFor();
    const listed = (await refused.locator('[data-unacknowledged-id]').evaluateAll((items) =>
      items.map((item) => item.getAttribute('data-unacknowledged-id')))).sort();
    assert.deepEqual(listed, expectedIds);
    for (const id of expectedIds) {
      const text = await refused.locator(`[data-unacknowledged-id="${id}"]`).innerText();
      assert.match(text, /is referenced by a view/, 'each item carries its own message, not only a code');
    }
    assert.equal(await page.locator('.impact-unknowns li[data-unacknowledged="true"]').count(), 2);
    // Nothing was published by the refused attempt.
    assert.equal((await expectRequest(201, base + '/publish/impact', { method: 'POST', token })).baseVersion, before.publishedSchemaVersion);

    const confirm = button('この内容で公開する');
    assert.equal(await confirm.isDisabled(), true, 'confirm stays disabled until every low-risk item is checked');
    const boxes = await page.locator('.impact-unknowns input[type="checkbox"]').all();
    assert.equal(boxes.length, 2);
    await boxes[0].check();
    assert.equal(await confirm.isDisabled(), true);
    await boxes[1].check();
    await confirm.click();
    await page.getByText('事前チェックが完了し、アプリの設定を公開しました。').waitFor();
    await refused.waitFor({ state: 'detached' });
    const after = await expectRequest(201, base + '/publish/impact', { method: 'POST', token });
    assert.equal(after.baseVersion, before.publishedSchemaVersion + 1);
    assert.equal(after.hasDraft, false);
  } finally {
    await browser.close();
  }
});
