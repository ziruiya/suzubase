const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { createApp, expectRequest, login, provision, publish } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

async function openDesigner(page, owner) {
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(owner.email);
  await page.getByLabel('パスワード', { exact: true }).fill(owner.password);
  await button('ログイン').click();
  await page.locator('.sb-approw').filter({ hasText: 'Orders' }).click();
  await button('その他').click();
  await page.getByRole('menuitem', { name: '設定', exact: true }).click();
  const designer = page.locator('.form-designer');
  await designer.waitFor();
  return designer;
}

async function draftFields(token, appId) {
  const draft = await expectRequest(200, '/apps/' + appId + '/draft', { token });
  return draft.fields;
}

async function waitDraftSaved(page) {
  await page.locator('[data-testid="draft-save-status"][data-status="saved"]').waitFor({ timeout: 15000 });
}

// The property panel autosaves on a poller, so the status pill can read
// "saved" before the change is even sent; poll the draft itself instead.
async function waitDraftFields(token, appId, predicate, label) {
  const deadline = Date.now() + 20000;
  let fields = [];
  while (Date.now() < deadline) {
    fields = await draftFields(token, appId);
    if (predicate(fields)) return fields;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('draft did not reach expected state: ' + label + ' — last fields: ' + JSON.stringify(fields.map((f) => f.name)));
}

test('QA-1 quick add: IME composition Enter never adds, empty name and double Enter are safe, suggestion picks the type, undo removes the field', async () => {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token, 'quickadd-ime');
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1400 } });
    page.setDefaultTimeout(15000);
    const designer = await openDesigner(page, owner);
    const quickName = designer.getByLabel('追加する項目名');
    const quickType = designer.getByLabel('種類', { exact: true });
    await quickName.waitFor();

    // Empty name: Enter must not add anything and must say why.
    await quickName.click();
    await page.keyboard.press('Enter');
    await designer.getByText('項目名を入力してください').waitFor();
    assert.equal((await draftFields(token, app.id)).length, 0, 'empty name added a field');

    // IME: text is still being composed; the Enter that confirms the
    // composed characters must NOT add the field.
    await quickName.evaluate((el) => {
      el.focus();
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, '予約日時');
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(600);
    assert.equal((await draftFields(token, app.id)).length, 0, 'IME composition Enter added a field');
    // The type suggestion is visible in the bar before anything is submitted.
    assert.equal(await quickType.inputValue(), 'input-datetime', 'suggested type was not shown in the bar');

    // Composition finished: a real Enter now adds exactly one datetime field.
    await quickName.evaluate((el) => el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
    await page.keyboard.press('Enter');
    await designer.locator('.form-canvas [data-field]', { hasText: '予約日時' }).waitFor();
    let fields = await draftFields(token, app.id);
    assert.equal(fields.length, 1);
    assert.equal(fields[0].name, '予約日時');
    assert.equal(fields[0].type, 'datetime');

    // Double Enter: the second press (name already submitted / input being
    // cleared) must not create a duplicate field.
    await quickName.fill('顧客名');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await designer.locator('.form-canvas [data-field]', { hasText: '顧客名' }).waitFor();
    await page.waitForTimeout(800);
    fields = await draftFields(token, app.id);
    assert.equal(fields.filter((f) => f.name === '顧客名').length, 1, 'double Enter duplicated the field');
    assert.equal(fields.length, 2);

    // Undo: the just-added field can be taken back from the notice.
    await quickName.fill('備考');
    await page.keyboard.press('Enter');
    await designer.locator('.form-canvas [data-field]', { hasText: '備考' }).waitFor();
    const notice = designer.locator('.quick-add-notice');
    await notice.getByText('「備考」を追加しました').waitFor();
    await notice.getByRole('button', { name: '取り消す', exact: true }).click();
    await page.waitForTimeout(800);
    fields = await draftFields(token, app.id);
    assert.equal(fields.some((f) => f.name === '備考'), false, 'undo did not remove the field');
    assert.equal(fields.length, 2);
  } finally {
    await browser.close();
  }
});

test('QA-2 bulk options append: pasted lines become options, duplicates and empty lines are explained, single-item editing stays', async () => {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token, 'quickadd-append');
  const root = '/apps/' + app.id;
  await expectRequest(201, root + '/fields', {
    method: 'POST', token,
    body: { name: '区分', code: 'kubun', type: 'select', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
  });
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1400 } });
    page.setDefaultTimeout(15000);
    const designer = await openDesigner(page, owner);
    await designer.locator('.form-canvas [data-field]', { hasText: '区分' }).click();
    const props = designer.locator('.property-panel');
    await props.getByRole('button', { name: '選択肢をまとめて編集', exact: true }).click();
    // Default mode is append; paste has a duplicate line and an empty line.
    await props.getByLabel('選択肢（1行に1つ）').fill('C\nD\nC\n\n');
    await props.getByText('重複する行は1つにまとめました：C').waitFor();
    await props.getByText('追加される選択肢：C、D').waitFor();
    await props.getByRole('button', { name: 'この内容を反映', exact: true }).click();
    const fields = await waitDraftFields(token, app.id, (list) =>
      list.find((f) => f.name === '区分')?.options?.length === 4, 'append persisted');
    const select = fields.find((f) => f.name === '区分');
    assert.deepEqual(select.options.map((o) => o.label), ['A', 'B', 'C', 'D']);
    assert.equal(select.options.find((o) => o.label === 'A').value, 'a', 'existing option value changed');
    // Single-item editing is still there.
    assert.ok(await props.locator('.option-row input').count() >= 4, 'single-item option rows missing');
  } finally {
    await browser.close();
  }
});

test('QA-3 bulk options replace: removals are listed and confirmed before applying, and a published record keeps its old value', async () => {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token, 'quickadd-replace');
  const root = '/apps/' + app.id;
  const select = await expectRequest(201, root + '/fields', {
    method: 'POST', token,
    body: {
      name: '状態', code: 'state', type: 'select',
      options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }],
    },
  });
  await publish(token, app.id);
  const record = await expectRequest(201, root + '/records', {
    method: 'POST', token, body: { data: { [select.fieldId]: 'b' } },
  });

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1400 } });
    page.setDefaultTimeout(15000);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const designer = await openDesigner(page, owner);
    await designer.locator('.form-canvas [data-field]', { hasText: '状態' }).click();
    const props = designer.locator('.property-panel');
    await props.getByRole('button', { name: '選択肢をまとめて編集', exact: true }).click();
    await props.getByLabel('編集の方法').selectOption('replace');
    await props.getByLabel('選択肢（1行に1つ）').fill('A\nD');
    // Nothing is silent: B and C are named as leaving the selectable set,
    // the record note is shown, and applying needs an explicit confirmation.
    await props.getByText('使えなくなる選択肢：B、C').waitFor();
    await props.getByText('使えなくなった選択肢も、既存レコードに入っている値はそのまま残ります').waitFor();
    const apply = props.getByRole('button', { name: 'この内容で置き換える', exact: true });
    assert.equal(await apply.isDisabled(), true, 'replace applied without confirmation');
    await props.getByLabel('一覧から外れる選択肢を確認しました').check();
    await apply.click();

    const fields = await waitDraftFields(token, app.id, (list) =>
      list.find((f) => f.name === '状態')?.options?.some((o) => o.label === 'D'), 'replace persisted');
    const state = fields.find((f) => f.name === '状態');
    assert.deepEqual(state.options.filter((o) => !o.disabled).map((o) => o.label), ['A', 'D']);
    assert.deepEqual(state.options.filter((o) => o.disabled).map((o) => o.label), ['B', 'C'],
      'options that left the set must be deactivated, not erased');

    // Publish through the UI (track C two-step flow when a panel appears).
    await button('公開する').click();
    const panel = page.locator('.publish-impact');
    await Promise.race([
      panel.waitFor({ timeout: 6000 }).catch(() => {}),
      page.getByText('変更を公開しました。').waitFor({ timeout: 6000 }).catch(() => {}),
    ]);
    if (await panel.count()) {
      for (const box of await panel.locator('.impact-unknowns input[type="checkbox"]').all()) await box.check();
      await button('この内容で公開する').click();
    }
    await page.getByText('変更を公開しました。').waitFor({ timeout: 15000 });

    // The counterexample: the record written against the old option set
    // still holds its original value after the replace is published.
    const found = await expectRequest(200, root + '/records/' + record.id, { token });
    assert.equal(found.data[select.fieldId], 'b', 'record value was rewritten by the option replace');
  } finally {
    await browser.close();
  }
});
