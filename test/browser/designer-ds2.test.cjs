const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { createApp, expectRequest, login, provision, publish } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

const expectedCategoriesJa = [
  ['common', 'よく使う', ['文字入力', '文章', '数字', '日付', '選択肢', 'チェック', 'ファイル', '担当者']],
  ['input', '入力', ['時刻', '日時', '電話番号', 'メール', 'リンク', 'お金', '住所', '組織・部署', '書式メモ']],
  ['selection', '選択', ['選択肢（単一）', '選択肢（ボタン）', 'チェックボックス', '複数選択リスト', 'グループ選択']],
  ['integration', '連携', ['他アプリ参照', '関連レコード', '計算']],
  ['layout', 'レイアウト', ['グループ', 'ラベル', '区切り線', '空白']],
  ['system', 'システム', ['自動採番', '明細表']],
];

const expectedCategoriesZh = [
  ['common', '常用', ['单行文本', '多行文本', '数字', '日期', '下拉选择', '勾选框', '附件', '负责人']],
  ['input', '输入', ['时间', '日期时间', '电话号码', '邮箱', '链接', '金额', '地址', '组织・部门', '富文本']],
  ['selection', '选择', ['下拉单选', '单选按钮', '复选框', '多选列表', '用户组选择']],
  ['integration', '关联', ['引用其他应用', '关联记录', '自动计算']],
  ['layout', '布局', ['分组框', '文字说明', '分隔线', '留白']],
  ['system', '系统', ['自动编号', '明细表']],
];

async function drag(page, source, target) {
  await source.scrollIntoViewIfNeeded();
  await target.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await source.scrollIntoViewIfNeeded();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const from = await source.boundingBox();
  const to = await target.boundingBox();
  assert.ok(from && to);
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 20 });
  const settled = await target.boundingBox();
  if (settled) {
    await page.mouse.move(settled.x + settled.width / 2, settled.y + settled.height / 2, { steps: 5 });
  }
  await target.and(page.locator('.is-over')).waitFor();
  await page.mouse.up();
}

async function auditDesignerSurface(page, allowedAsciiWords = []) {
  const snapshot = await page.locator('.form-designer').evaluate((root) => {
    const texts = [root.innerText];
    for (const el of root.querySelectorAll('[aria-label], [placeholder], [title]')) {
      for (const attr of ['aria-label', 'placeholder', 'title']) {
        const val = el.getAttribute(attr);
        if (val) texts.push(val);
      }
    }
    return texts.join('\n');
  });
  const banned = [/\bfield\s*code\b/i, /\bschema\b/i, /\bdraft\b/i, /\bpreflight\b/i, /\battr\b/i, /\bfieldId\b/i];
  for (const pattern of banned) {
    assert.equal(pattern.test(snapshot), false, `Banned developer term matched ${pattern} in:\n${snapshot}`);
  }
  const stripped = snapshot
    .split(/\s+/)
    .filter((token) => /[A-Za-z]{2,}/.test(token))
    .map((token) => token.replace(/[^A-Za-z0-9_-]/g, ''))
    .filter((word) => word.length >= 2 && !allowedAsciiWords.includes(word));
  // Allow single-icon glyph 'Aa' and autoNumber prefix preview 'NO-'.
  const unexpectedAscii = stripped.filter((word) => !['Aa', 'NO', 'NO-'].includes(word));
  assert.deepEqual(unexpectedAscii, [], `Unexpected English/ASCII residue on designer surface: ${JSON.stringify(unexpectedAscii)}`);
  return snapshot;
}

test('DS-2 renders 6-category 31-item palette, supports click & drag adding, 3-tier properties, and bilingual zero-developer-term UI', async () => {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token, 'designer-ds2');
  const root = '/apps/' + app.id;
  const titleField = await expectRequest(201, root + '/fields', {
    method: 'POST', token, body: { name: '案件名', code: 'deal_name', type: 'text' },
  });
  await publish(token, app.id);
  await expectRequest(201, root + '/records', {
    method: 'POST', token, body: { data: { [titleField.fieldId]: '初期案件' } },
  });

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1400 } });
    page.setDefaultTimeout(8000);
    const button = (name) => page.getByRole('button', { name, exact: true });

    await page.goto(origin);
    await page.getByLabel('メールアドレス').fill(owner.email);
    await page.getByLabel('パスワード', { exact: true }).fill(owner.password);
    await button('ログイン').click();
    await page.locator('.app-card').filter({ hasText: /Orders/ }).click();
    await button('設定').click();

    const designer = page.locator('.form-designer');
    const panel = designer.locator('.component-panel');
    const canvas = designer.locator('.form-canvas');
    const props = designer.locator('.property-panel');

    // Unselected state shows app info and パーツの選び方
    await props.getByText('Orders', { exact: true }).waitFor();
    await props.getByRole('heading', { name: 'パーツの選び方' }).waitFor();
    await auditDesignerSurface(page, ['Orders']);

    // Verify default expanded state (common open, others collapsed) and all 6 categories / 31 items in Japanese
    assert.equal(await panel.locator('[data-category="common"] .category-toggle').getAttribute('aria-expanded'), 'true');
    for (const [key, catLabel, items] of expectedCategoriesJa) {
      const cat = panel.locator(`[data-category="${key}"]`);
      const toggle = cat.locator('.category-toggle');
      await toggle.waitFor();
      assert.ok((await toggle.innerText()).includes(catLabel));
      if (key !== 'common') {
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        await toggle.click();
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      }
      for (const itemName of items) {
        await cat.locator('.palette-item').filter({ has: page.locator('.palette-name', { hasText: itemName }) }).first().waitFor();
      }
    }
    assert.equal(await panel.locator('.palette-item').count(), 31);

    // Search filters by name and usage description in Japanese
    const searchInput = panel.getByPlaceholder('パーツを検索…');
    await searchInput.fill('金額');
    await panel.locator('.palette-item', { hasText: 'お金' }).waitFor();
    assert.equal(await panel.locator('.palette-item').count(), 1);
    await searchInput.fill('');

    // Click-add: お金 (money preset), 住所 (address preset), 区切り線 (layout) and 自動採番 (system)
    const inputCategory = panel.locator('[data-category="input"]');
    if (await inputCategory.locator('.category-toggle').getAttribute('aria-expanded') === 'false') {
      await inputCategory.locator('.category-toggle').click();
    }
    const postMoney = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/fields') && res.ok());
    await panel.locator('[data-component="input-money"]').click();
    const moneyField = await (await postMoney).json();
    assert.equal(moneyField.type, 'number');
    assert.equal(moneyField.attributes?.unit?.symbol, '¥');
    assert.equal(moneyField.attributes?.thousandsSeparator, true);
    assert.equal(moneyField.attributes?.decimalPlaces, 0);
    await canvas.locator(`[data-field="${moneyField.fieldId}"].selected.canvas-flash`).waitFor();

    const postAddress = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/fields') && res.ok());
    await panel.locator('[data-component="input-address"]').click();
    const addressField = await (await postAddress).json();
    assert.equal(addressField.type, 'text');
    assert.equal(addressField.attributes?.maxLength, 500);
    await canvas.locator(`[data-field="${addressField.fieldId}"].selected`).waitFor();
    await props.getByLabel('項目名', { exact: true }).fill('請求先住所');
    await props.getByLabel('一覧に表示する', { exact: true }).uncheck();
    const patchAddress = page.waitForResponse((res) => res.request().method() === 'PATCH' && res.url().endsWith('/draft/fields/' + addressField.fieldId) && res.ok());
    // TRACK-S: field settings autosave — no manual save button; the PATCH above is the autosave.
    assert.equal((await patchAddress).request().postDataJSON().name, '請求先住所');

    // Click-add layout separator and system autoNumber
    const layoutCat = panel.locator('[data-category="layout"]');
    if (await layoutCat.locator('.category-toggle').getAttribute('aria-expanded') === 'false') {
      await layoutCat.locator('.category-toggle').click();
    }
    const postSep = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/fields') && res.ok());
    await panel.locator('[data-component="layout-separator"]').click();
    const sepField = await (await postSep).json();
    assert.equal(sepField.type, 'layout');
    assert.equal(sepField.layoutElement?.kind, 'separator');
    await canvas.locator(`[data-field="${sepField.fieldId}"].selected`).waitFor();

    const sysCat = panel.locator('[data-category="system"]');
    if (await sysCat.locator('.category-toggle').getAttribute('aria-expanded') === 'false') {
      await sysCat.locator('.category-toggle').click();
    }
    const postAuto = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/fields') && res.ok());
    await panel.locator('[data-component="system-autoNumber"]').click();
    const autoField = await (await postAuto).json();
    assert.equal(autoField.type, 'autoNumber');
    await canvas.locator(`[data-field="${autoField.fieldId}"].selected`).waitFor();

    // Drag-add from component panel onto canvas (after:titleField) and layout-label onto gap:end
    const afterTitle = canvas.locator(`[data-drop="after:${titleField.fieldId}"]`);
    const postDrag = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/fields') && res.ok());
    const putDragLayout = page.waitForResponse((res) => res.request().method() === 'PUT' && res.url().endsWith('/draft/layout') && res.ok());
    await drag(page, panel.locator('[data-component="common-select"]'), afterTitle);
    const selectField = await (await postDrag).json();
    const draggedLayout = await (await putDragLayout).json();
    assert.equal(selectField.type, 'select');
    assert.ok(draggedLayout.formLayout.some((row) =>
      row.cells.some((c) => c.fieldId === titleField.fieldId) && row.cells.some((c) => c.fieldId === selectField.fieldId)));
    await canvas.locator(`[data-field="${selectField.fieldId}"].selected`).waitFor();

    const postLabelDrag = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/fields') && res.ok());
    await drag(page, panel.locator('[data-component="layout-label"]'), canvas.locator('[data-drop="gap:end"]'));
    const labelField = await (await postLabelDrag).json();
    assert.equal(labelField.type, 'layout');
    assert.equal(labelField.layoutElement?.kind, 'label');
    await canvas.locator(`[data-field="${labelField.fieldId}"].selected`).waitFor();
    await canvas.locator(`[data-field="${selectField.fieldId}"]`).click();

    // 3-tier property panel checks on selectField:
    // Tier 1 (Basic) open, Tier 2 (Advanced) collapsed by default, management number read-only inside Tier 2
    await props.getByRole('heading', { name: '基本設定' }).waitFor();
    const advancedDetails = props.locator('details.property-tier-advanced');
    assert.equal(await advancedDetails.getAttribute('open'), null);
    await advancedDetails.locator('summary').click();
    assert.notEqual(await advancedDetails.getAttribute('open'), null);
    const mgmtInput = advancedDetails.getByLabel('管理番号（自動）');
    assert.equal(await mgmtInput.isDisabled(), true);
    assert.equal(await mgmtInput.inputValue(), selectField.code);

    // Toggle 必須 and switch presentation from select -> radio, then save
    await props.getByLabel('入力を必須にする').check();
    await props.getByLabel('表示形式').selectOption('radio');
    const patchSelect = page.waitForResponse((res) => res.request().method() === 'PATCH' && res.url().endsWith('/draft/fields/' + selectField.fieldId) && res.ok());
    // TRACK-S: field settings autosave — no manual save button; the PATCH above is the autosave.
    const patchedBody = (await patchSelect).request().postDataJSON();
    assert.equal(patchedBody.required, true);
    assert.equal(patchedBody.type, 'radio');
    await canvas.locator(`[data-field="${selectField.fieldId}"]`).getByText('*').waitFor();

    // Verify LEN plain-language description in FormulaEditor (Japanese)
    const postCalc = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/fields') && res.ok());
    const intCat = panel.locator('[data-category="integration"]');
    if (await intCat.locator('.category-toggle').getAttribute('aria-expanded') === 'false') {
      await intCat.locator('.category-toggle').click();
    }
    await panel.locator('[data-component="integration-calculation"]').click();
    const calcField = await (await postCalc).json();
    await props.locator('.formula-editor').getByText('文字が何文字あるかを数える').waitFor();
    await auditDesignerSurface(page, ['Orders']);

    // Tier 3 Delete confirmation with record count warning (1 record exists)
    await props.getByRole('button', { name: 'この項目を削除', exact: true }).click();
    await props.getByText(/現在の登録件数：1件/).waitFor();
    const delCalc = page.waitForResponse((res) => res.request().method() === 'DELETE' && res.url().endsWith('/draft/fields/' + calcField.fieldId) && res.ok());
    await props.getByRole('button', { name: '削除を確定する', exact: true }).click();
    await delCalc;

    // Switch language to Chinese ('zh') and verify instant full translation across all 6 categories / 31 items, property panel & formula editor
    await designer.getByLabel('言語').selectOption('zh');
    await props.getByRole('heading', { name: '如何选择组件' }).waitFor();
    for (const [key, catLabel, items] of expectedCategoriesZh) {
      const cat = panel.locator(`[data-category="${key}"]`);
      const toggle = cat.locator('.category-toggle');
      assert.ok((await toggle.innerText()).includes(catLabel));
      if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
      for (const itemName of items) {
        await cat.locator('.palette-item').filter({ has: page.locator('.palette-name', { hasText: itemName }) }).first().waitFor();
      }
    }
    // Search in Chinese
    await panel.getByPlaceholder('搜索组件…').fill('货币');
    await panel.locator('.palette-item', { hasText: '金额' }).waitFor();
    await panel.getByPlaceholder('搜索组件…').fill('');

    // Click-add 明细表 (system) in Chinese & check Chinese property tiers + LEN description
    const postTable = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/fields') && res.ok());
    await panel.locator('[data-component="system-table"]').click();
    const tableField = await (await postTable).json();
    await canvas.locator(`[data-field="${tableField.fieldId}"].selected`).waitFor();
    await props.getByRole('heading', { name: '基本设置' }).waitFor();
    await props.locator('details.property-tier-advanced summary').click();
    await props.getByLabel('管理编号（自动）').waitFor();
    await auditDesignerSurface(page, ['Orders']);

    // Select a calculation field or add one to inspect Chinese formula editor
    const postCalcZh = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/fields') && res.ok());
    await panel.locator('[data-component="integration-calculation"]').click();
    const calcFieldZh = await (await postCalcZh).json();
    await canvas.locator(`[data-field="${calcFieldZh.fieldId}"].selected`).waitFor();
    await props.locator('.formula-editor').getByText('数一数文字一共有几个字').waitFor();
    await auditDesignerSurface(page, ['Orders']);
  } finally {
    await browser.close();
  }
});

const allComponentsSpec = [
  ['common', 'common-text', 'text'],
  ['common', 'common-multiline', 'multiline'],
  ['common', 'common-number', 'number'],
  ['common', 'common-date', 'date'],
  ['common', 'common-select', 'select'],
  ['common', 'common-check', 'checkbox'],
  ['common', 'common-attachment', 'attachment'],
  ['common', 'common-user', 'user'],
  ['input', 'input-time', 'time'],
  ['input', 'input-datetime', 'datetime'],
  ['input', 'input-phone', 'phone'],
  ['input', 'input-email', 'email'],
  ['input', 'input-url', 'url'],
  ['input', 'input-money', 'number'],
  ['input', 'input-address', 'text'],
  ['input', 'input-organization', 'organization'],
  ['input', 'input-richText', 'richText'],
  ['selection', 'selection-select', 'select'],
  ['selection', 'selection-radio', 'radio'],
  ['selection', 'selection-checkbox', 'checkbox'],
  ['selection', 'selection-multiselect', 'multiselect'],
  ['selection', 'selection-group', 'group'],
  ['integration', 'integration-calculation', 'calculation'],
  ['layout', 'layout-group', 'layout', 'group'],
  ['layout', 'layout-label', 'layout', 'label'],
  ['layout', 'layout-separator', 'layout', 'separator'],
  ['layout', 'layout-blank', 'layout', 'blank'],
  ['system', 'system-autoNumber', 'autoNumber'],
  ['system', 'system-table', 'table'],
];

test('DS-2 verifies dual-path (click and drag) adding for all 31 components including lookup/related/group and captures bilingual DOM snapshots', async (t) => {
  const owner = await provision();
  const token = await login(owner);
  const targetApp = await expectRequest(201, '/apps', {
    method: 'POST', token, body: { code: 'customers-ds2', name: '顧客名簿' },
  });
  await expectRequest(201, `/apps/${targetApp.id}/fields`, {
    method: 'POST', token, body: { name: '顧客コード', code: 'customer_code', type: 'text', uniqueValue: true },
  });
  await expectRequest(201, `/apps/${targetApp.id}/fields`, {
    method: 'POST', token, body: { name: '顧客名', code: 'customer_name', type: 'text' },
  });
  await publish(token, targetApp.id);

  const app = await createApp(token, 'designer-ds2-all30');
  const root = '/apps/' + app.id;
  const keyField = await expectRequest(201, root + '/fields', {
    method: 'POST', token, body: { name: '取引先コード', code: 'cust_key', type: 'text' },
  });
  const copyTargetField = await expectRequest(201, root + '/fields', {
    method: 'POST', token, body: { name: '取引先名', code: 'cust_name', type: 'text' },
  });
  const calcField = await expectRequest(201, root + '/fields', {
    method: 'POST', token, body: { name: '計算テスト', code: 'calc_test', type: 'calculation', formula: [{ kind: 'number', value: '1' }] },
  });
  await publish(token, app.id);

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1400 } });
    page.setDefaultTimeout(10000);
    const button = (name) => page.getByRole('button', { name, exact: true });

    await page.goto(origin);
    await page.getByLabel('メールアドレス').fill(owner.email);
    await page.getByLabel('パスワード', { exact: true }).fill(owner.password);
    await button('ログイン').click();
    await page.locator('.app-card').filter({ hasText: /Orders/ }).click();
    await button('設定').click();

    const designer = page.locator('.form-designer');
    const panel = designer.locator('.component-panel');
    const canvas = designer.locator('.form-canvas');
    const props = designer.locator('.property-panel');

    // Capture Japanese DOM snapshots for entry/unselected, basic+advanced properties, and formula editor
    const jaEntrySnap = await auditDesignerSurface(page, ['Orders']);
    await canvas.locator(`[data-field="${keyField.fieldId}"]`).click();
    await props.locator('details.property-tier-advanced summary').click();
    const jaPropsSnap = await props.innerText();
    await auditDesignerSurface(page, ['Orders']);
    await canvas.locator(`[data-field="${calcField.fieldId}"]`).click();
    const jaFormulaSnap = await props.locator('.formula-editor').innerText();
    await auditDesignerSurface(page, ['Orders']);

    // Expand all 6 categories
    for (const [key] of expectedCategoriesJa) {
      const toggle = panel.locator(`[data-category="${key}"] .category-toggle`);
      if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    }

    // 1) Verify click-add and drag-add for all 29 direct-add components
    for (const [cat, compId, expectedType, expectedLayoutKind] of allComponentsSpec) {
      const paletteBtn = panel.locator(`[data-component="${compId}"]`);
      await paletteBtn.scrollIntoViewIfNeeded();

      // Click-add path
      const [postClickRes] = await Promise.all([
        page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/fields') && res.ok()),
        page.waitForResponse((res) => res.request().method() === 'PUT' && res.url().endsWith('/draft/layout') && res.ok()),
        paletteBtn.click(),
      ]);
      const clickedField = await postClickRes.json();
      assert.equal(clickedField.type, expectedType, `Click-add type mismatch for ${cat}/${compId}`);
      if (expectedLayoutKind) assert.equal(clickedField.layoutElement?.kind, expectedLayoutKind);
      await canvas.locator(`[data-field="${clickedField.fieldId}"].selected.canvas-flash`).waitFor();

      // Drag-add path onto gap:end
      const [postDragRes] = await Promise.all([
        page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/fields') && res.ok()),
        page.waitForResponse((res) => res.request().method() === 'PUT' && res.url().endsWith('/draft/layout') && res.ok()),
        drag(page, paletteBtn, canvas.locator('[data-drop="gap:end"]')),
      ]);
      const draggedField = await postDragRes.json();
      assert.equal(draggedField.type, expectedType, `Drag-add type mismatch for ${cat}/${compId}`);
      if (expectedLayoutKind) assert.equal(draggedField.layoutElement?.kind, expectedLayoutKind);
      await canvas.locator(`[data-field="${draggedField.fieldId}"].selected`).waitFor();
    }

    // 2) Verify click-add and drag-add for lookup and related (configuration-required)
    // Note: copyTargetField can only be targeted by one lookup field on publish, so test click-add for lookup with copyTargetField,
    // and drag-add for lookup by verifying pending configurator + second target field or discard after configuration check.
    // Create an extra copy target text field via palette first so both click & drag lookup complete cleanly!
    const postCopyTarget2 = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/fields') && res.ok());
    await panel.locator('[data-component="common-text"]').click();
    const copyTargetField2 = await (await postCopyTarget2).json();

    const configureAndSubmitLookup = async (nameSuffix, targetCopyId) => {
      await canvas.locator('[data-field="__pending__"]').waitFor();
      await props.getByLabel('項目名', { exact: true }).fill(`顧客参照${nameSuffix}`);
      await props.getByLabel('参照元のアプリ').selectOption(targetApp.id);
      await props.getByLabel('照合に使う相手側の項目（重複禁止）').selectOption({ label: '顧客コード' });
      await props.getByLabel('このアプリ側の照合項目').selectOption(keyField.fieldId);
      await props.getByLabel('コピー元の項目').selectOption({ label: '顧客名' });
      await props.getByLabel('このアプリの保存先項目').selectOption(targetCopyId);
      const postLookup = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/fields') && res.ok());
      const putLookup = page.waitForResponse((res) => res.request().method() === 'PUT' && res.url().endsWith('/draft/layout') && res.ok());
      await props.getByRole('button', { name: '設定を完了して追加', exact: true }).click();
      const created = await (await postLookup).json();
      await putLookup;
      assert.equal(created.type, 'lookup');
      await canvas.locator(`[data-field="${created.fieldId}"].selected`).waitFor();
      return created;
    };

    await panel.locator('[data-component="integration-lookup"]').click();
    await configureAndSubmitLookup('1', copyTargetField.fieldId);

    await drag(page, panel.locator('[data-component="integration-lookup"]'), canvas.locator('[data-drop="gap:end"]'));
    await configureAndSubmitLookup('2', copyTargetField2.fieldId);

    const configureAndSubmitRelated = async (nameSuffix) => {
      await canvas.locator('[data-field="__pending__"]').waitFor();
      await props.getByLabel('項目名', { exact: true }).fill(`関連顧客${nameSuffix}`);
      await props.getByLabel('このアプリの照合項目').selectOption(keyField.fieldId);
      await props.getByLabel('関連づけるアプリ').selectOption(targetApp.id);
      await props.getByLabel('相手アプリの照合項目').selectOption({ label: '顧客コード' });
      const postRelated = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/fields') && res.ok());
      const putRelated = page.waitForResponse((res) => res.request().method() === 'PUT' && res.url().endsWith('/draft/layout') && res.ok());
      await props.getByRole('button', { name: '設定を完了して追加', exact: true }).click();
      const created = await (await postRelated).json();
      await putRelated;
      assert.equal(created.type, 'related');
      await canvas.locator(`[data-field="${created.fieldId}"].selected`).waitFor();
      return created;
    };

    await panel.locator('[data-component="integration-related"]').click();
    await configureAndSubmitRelated('1');

    await drag(page, panel.locator('[data-component="integration-related"]'), canvas.locator('[data-drop="gap:end"]'));
    await configureAndSubmitRelated('2');

    // 3) Switch to Chinese and capture DOM snapshots for entry, properties, formula editor
    await designer.getByLabel('言語').selectOption('zh');
    await canvas.click({ position: { x: 4, y: 4 } });
    await props.getByRole('heading', { name: '如何选择组件' }).waitFor();
    const zhEntrySnap = await auditDesignerSurface(page, ['Orders']);
    await canvas.locator(`[data-field="${keyField.fieldId}"]`).click();
    await props.locator('details.property-tier-advanced summary').click();
    const zhPropsSnap = await props.innerText();
    await auditDesignerSurface(page, ['Orders']);
    await canvas.locator(`[data-field="${calcField.fieldId}"]`).click();
    const zhFormulaSnap = await props.locator('.formula-editor').innerText();
    await auditDesignerSurface(page, ['Orders']);

    t.diagnostic(JSON.stringify({
      jaTopbarAndEntry: jaEntrySnap.split('\n').slice(0, 12),
      jaProps: jaPropsSnap.split('\n').slice(0, 18),
      jaFormula: jaFormulaSnap.split('\n').filter((l) => l.includes('文字') || l.includes('数')).slice(0, 8),
      zhTopbarAndEntry: zhEntrySnap.split('\n').slice(0, 12),
      zhProps: zhPropsSnap.split('\n').slice(0, 18),
      zhFormula: zhFormulaSnap.split('\n').filter((l) => l.includes('文字') || l.includes('数')).slice(0, 8),
    }));
  } finally {
    await browser.close();
  }
});
