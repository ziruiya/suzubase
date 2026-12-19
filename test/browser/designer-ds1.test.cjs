const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { createApp, expectRequest, login, provision, publish } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

async function fixture() {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token, 'designer-ds1');
  const root = '/apps/' + app.id;
  const write = (status, method, path, body) => expectRequest(status, root + path, { method, token, body });
  const add = (body) => write(201, 'POST', '/fields', body);
  const title = await add({ name: 'Title', code: 'title', type: 'text' });
  const qty = await add({ name: 'Quantity', code: 'quantity', type: 'number' });
  const group = await add({ name: 'Totals', code: 'totals', type: 'layout', layoutElement: { kind: 'group', text: 'Totals' } });
  const total = await add({ name: 'Total', code: 'total', type: 'calculation', formula: [{ kind: 'field', fieldId: qty.fieldId }] });
  const unit = randomUUID();
  const table = await add({ name: 'Lines', code: 'lines', type: 'table', table: {
    minRows: 0, maxRows: 10, addRows: true, deleteRows: true, reorderRows: true,
    fields: [{ fieldId: unit, name: 'Units', code: 'units', type: 'number' },
      { fieldId: randomUUID(), name: 'Line total', code: 'line_total', type: 'calculation', formula: [{ kind: 'field', fieldId: unit }] }],
  } });
  const layout = [title, qty, total, table].map(({ fieldId }, index) => ({
    id: randomUUID(), ...(index >= 2 && { groupFieldId: group.fieldId }), cells: [{ fieldId, width: 12 }],
  }));
  await write(200, 'PUT', '/draft/layout', layout);
  await publish(token, app.id);
  return { owner, app, title, qty, total, table, layout };
}

async function drag(page, source, target, whileDragging = async () => {}) {
  await source.scrollIntoViewIfNeeded();
  await target.scrollIntoViewIfNeeded();
  const from = await source.boundingBox();
  const to = await target.boundingBox();
  assert.ok(from && to);
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 20 });
  await whileDragging();
  await page.mouse.up();
}

test('DS-1 edits a published grouped form, persists draft layout and edits formulas with localized tokens', async () => {
  const { owner, app, title, qty, total, table, layout } = await fixture();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1500 } });
    page.setDefaultTimeout(8000);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const openSettings = async (language = 'ja') => {
      const labels = language === 'zh'
        ? { email: '邮箱地址', password: '密码', login: '登录', settings: '设置', other: '其他' }
        : { email: 'メールアドレス', password: 'パスワード', login: 'ログイン', settings: '設定', other: 'その他' };
      await page.getByLabel(labels.email).fill(owner.email);
      await page.getByLabel(labels.password, { exact: true }).fill(owner.password);
      await button(labels.login).click();
      await page.locator('.sb-approw').filter({ hasText: /Orders/ }).click();
      await button(labels.other).click();
      await page.getByRole('menuitem', { name: labels.settings, exact: true }).click();
    };
    await page.goto(origin);
    await openSettings('ja');
    const canvas = page.locator('.form-canvas');
    await canvas.getByRole('heading', { name: 'フォームのレイアウト' }).waitFor();
    await canvas.getByRole('heading', { name: 'Totals', exact: true }).waitFor();
    const card = (field) => canvas.locator('[data-field="' + field.fieldId + '"]');
    assert.equal(await card(title).locator('input:disabled').count(), 1);
    assert.equal(await card(total).locator('output').count(), 1);
    await card(table).getByText('行がありません').waitFor();
    await page.getByLabel('言語').selectOption('zh');
    await page.reload();
    await openSettings('zh');
    await canvas.getByRole('heading', { name: '表单布局' }).waitFor();

    const row = (id) => canvas.locator('[data-row="' + id + '"]');
    const saved = canvas.locator('[data-layout-status="saved"]');
    const layoutPut = () => page.waitForResponse((response) => response.request().method() === 'PUT' &&
      response.url().endsWith('/api/apps/' + app.id + '/draft/layout') && response.ok());
    const afterQuantity = canvas.locator('[data-drop="after:' + qty.fieldId + '"]');
    let put = layoutPut();
    await drag(page, card(title), afterQuantity, async () => {
      await canvas.locator('[data-layout-status="dragging"]').waitFor();
      await afterQuantity.and(canvas.locator('.is-over')).waitFor();
    });
    await canvas.locator('[data-layout-status="saving"]').waitFor();
    const grouped = (await put).request().postDataJSON();
    assert.deepEqual(grouped.find(({ id }) => id === layout[1].id).cells.map(({ fieldId, width }) => [fieldId, width]),
      [[qty.fieldId, 6], [title.fieldId, 6]]);
    await saved.waitFor();

    for (const [side, expected] of [['before', [title, qty]], ['after', [qty, title]]]) {
      const half = canvas.locator('[data-drop="half:' + side + ':' + qty.fieldId + '"]');
      put = layoutPut();
      await drag(page, card(title), half, () => half.and(canvas.locator('.is-over')).waitFor());
      const rows = (await put).request().postDataJSON();
      assert.deepEqual(rows.find(({ id }) => id === layout[1].id).cells.map(({ fieldId }) => fieldId),
        expected.map(({ fieldId }) => fieldId));
      await saved.waitFor();
    }

    await card(title).click();
    const handle = canvas.getByRole('slider', { name: '调整字段宽度 · Title' });
    const grip = await handle.boundingBox();
    const grid = await row(layout[1].id).locator('.layout-row').boundingBox();
    put = layoutPut();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2 - grid.width / 6, grip.y + grip.height / 2, { steps: 10 });
    await canvas.getByText('三分之一宽', { exact: true }).waitFor();
    await page.mouse.up();
    assert.equal((await put).request().postDataJSON()[0].cells[1].width, 4);
    await saved.waitFor();

    put = layoutPut();
    await drag(page, row(layout[1].id).getByRole('button', { name: '移动整行' }), canvas.locator('[data-drop="gap:end"]'));
    assert.equal((await put).request().postDataJSON().at(-1).id, layout[1].id);
    await saved.waitFor();
    put = layoutPut();
    await button('撤销').click();
    assert.equal((await put).request().postDataJSON()[0].id, layout[1].id);
    await saved.waitFor();

    put = layoutPut();
    await drag(page, canvas.getByRole('button', { name: '移动分组' }), canvas.locator('[data-drop="gap:' + layout[1].id + '"]'));
    assert.deepEqual((await put).request().postDataJSON().map(({ id }) => id), [layout[2].id, layout[3].id, layout[1].id]);
    await saved.waitFor();

    await card(title).click();
    await canvas.getByLabel('分组', { exact: true }).selectOption({ label: 'Totals' });
    put = layoutPut();
    await button('加入分组').press('Enter');
    assert.ok((await put).request().postDataJSON().every(({ groupFieldId }) => groupFieldId === layout[2].groupFieldId));
    await saved.waitFor();
    put = layoutPut();
    await button('移出分组').press('Enter');
    assert.equal((await put).request().postDataJSON().at(-1).groupFieldId, undefined);
    await saved.waitFor();

    await card(total).click();
    const formula = page.locator('.property-panel .formula-editor').first();
    await formula.getByRole('button', { name: 'Quantity', exact: true }).first().click();
    await formula.getByRole('button', { name: '删除选中的令牌' }).click();
    // CORE-B4: the infix editor moves the cursor into the new function's
    // first empty argument automatically — there is no "insert into
    // argument" step any more; picking the field fills the argument.
    await formula.getByRole('button', { name: '求和', exact: true }).click();
    await formula.getByRole('button', { name: 'Quantity', exact: true }).click();
    const patch = page.waitForResponse((response) => response.request().method() === 'PATCH' &&
      response.url().endsWith('/draft/fields/' + total.fieldId) && response.ok());
    // TRACK-S: field settings autosave — no manual save button; the PATCH above is the autosave.
    assert.deepEqual((await patch).request().postDataJSON().formula,
      [{ kind: 'function', name: 'SUM', args: [[{ kind: 'field', fieldId: qty.fieldId }]] }]);
    await card(table).click();
    const childFormula = page.locator('.property-panel .formula-editor');
    await childFormula.getByRole('button', { name: 'Units', exact: true }).first().waitFor();
    await childFormula.getByRole('button', { name: '清空公式' }).click();
    await childFormula.getByRole('button', { name: '绝对值', exact: true }).click();
    // CORE-B4: cursor auto-enters the first argument (see above).
    await childFormula.getByRole('button', { name: 'Units', exact: true }).click();
    const childPatch = page.waitForResponse((response) => response.request().method() === 'PATCH' &&
      response.url().endsWith('/draft/fields/' + table.fieldId) && response.ok());
    // TRACK-S: field settings autosave — no manual save button; the PATCH above is the autosave.
    const [units, lineTotal] = (await childPatch).request().postDataJSON().table.fields;
    assert.deepEqual(lineTotal.formula, [{ kind: 'function', name: 'ABS', args: [[{ kind: 'field', fieldId: units.fieldId }]] }]);
  } finally {
    await browser.close();
  }
});
