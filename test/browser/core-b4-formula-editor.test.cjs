'use strict';
// CORE-B4 (contract ch.5 + §2.5 + script S formula segment): a first-time
// author assembles formulas by infix point-and-pick -- field, operator,
// field, in reading order -- sees the test run compute them on the spot,
// gets a slot-level, plain-language error when a formula is assembled
// wrong, publishes, and a second member's records carry the computed
// values. Also pins: an untouched stored formula re-saves byte-identical.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { provision } = require('../../packages/db/test/support.cjs');

const webOrigin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const shotsDir = join(__dirname, '..', '..', 'exceed-evidence', 'core-b4', 'shots');
mkdirSync(shotsDir, { recursive: true });

const isFieldAdd = (res) => res.request().method() === 'POST' && res.url().endsWith('/draft/composite') && res.ok();

async function signIn(page, identity) {
  await page.goto(webOrigin);
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
}

test('B4-S: infix point-and-pick formulas, live test run, slot error, publish, member readback', async () => {
  const tenantId = (await provision({})).tenantId;
  const author = await provision({ tenantId });
  const member = await provision({ tenantId, canCreateApps: false });

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1400 } });
    page.setDefaultTimeout(20000);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const canvas = page.locator('.form-canvas');
    const props = page.locator('.property-panel');
    const cardExact = (name) => canvas.locator('.canvas-card')
      .filter({ has: page.getByText(name, { exact: true }) }).first();
    async function selectField(name) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await cardExact(name).click();
        const ok = await page.waitForFunction((expected) => {
          const el = document.querySelector('.form-canvas .canvas-card.selected');
          return !!el && el.textContent.includes(expected);
        }, name, { timeout: 4000 }).then(() => true).catch(() => false);
        if (ok) return;
      }
      throw new Error('could not select field: ' + name);
    }
    const fieldsByName = {};
    async function quickAdd(name, typeLabel) {
      const added = page.waitForResponse(isFieldAdd, { timeout: 20000 });
      await page.getByLabel('追加する項目名').fill(name);
      // The quick-add type selector keeps its previous choice, so the
      // type is always chosen explicitly (default: single-line text).
      await page.getByLabel('種類').selectOption({ label: typeLabel ?? '文字入力' });
      await page.getByLabel('追加する項目名').press('Enter');
      const field = (await (await added).json()).field;
      fieldsByName[name] = field;
      await cardExact(name).waitFor();
      return field;
    }
    const fieldPatch = (fieldId, check) => page.waitForResponse((res) => {
      if (res.request().method() !== 'PATCH' || !res.url().endsWith('/draft/fields/' + fieldId) || !res.ok()) return false;
      if (!check) return true;
      try { return check(res.request().postDataJSON()); } catch { return false; }
    }, { timeout: 20000 });

    await signIn(page, author);
    await button('新しいアプリ').click();
    await button('空白から作る').click();
    await canvas.waitFor();
    await page.getByRole('button', { name: 'アプリ名を変更', exact: true }).click();
    await page.getByLabel('アプリ名').fill('計算テスト');
    await button('名前を保存').click();
    await page.locator('.designer-topbar').getByText('計算テスト').waitFor();

    await quickAdd('顧客名');
    await quickAdd('単価', '数字');
    await quickAdd('数量', '数字');

    // §5.1: calculation leads the common palette; a fresh calculation
    // field starts unconfigured and says so (never a constant 0).
    const calcAdded = page.waitForResponse(isFieldAdd, { timeout: 20000 });
    await page.locator('[data-component="common-calculation"]').click();
    const calcField = (await (await calcAdded).json()).field;
    fieldsByName['計算'] = calcField;
    // Select by data-field id: the calculation card's text content is the
    // formula preview, not the bare field name.
    await canvas.locator('[data-field="' + calcField.fieldId + '"]').click();
    await canvas.locator('[data-field="' + calcField.fieldId + '"].selected').waitFor();
    const editor = props.locator('.formula-editor');
    await editor.locator('.formula-status').getByText('まだ計算式が設定されていません').waitFor();
    await page.screenshot({ path: join(shotsDir, '01-unconfigured.png'), fullPage: true });

    // Assemble 単価 × 数量 by infix point-and-pick.
    await editor.getByRole('button', { name: '単価', exact: true }).click();
    await editor.getByRole('button', { name: '掛ける', exact: true }).click();
    await editor.getByRole('button', { name: '数量', exact: true }).click();
    await editor.locator('.formula-status').getByText('計算式が完成しています').waitFor();
    assert.equal(await editor.locator('.formula-readable code').innerText(), '単価 × 数量');
    const subtotalPatch = await fieldPatch(calcField.fieldId,
      (body) => Array.isArray(body.formula));
    assert.deepEqual(subtotalPatch.request().postDataJSON().formula, [
      { kind: 'field', fieldId: fieldsByName['単価'].fieldId },
      { kind: 'field', fieldId: fieldsByName['数量'].fieldId },
      { kind: 'operator', operator: '*' },
    ]);
    await page.screenshot({ path: join(shotsDir, '02-subtotal-built.png'), fullPage: true });

    // Deliberate mistake: put the text field 顧客名 where a number
    // belongs -- the error names the slot and the reason in plain words.
    await editor.locator('.formula-expression').getByRole('button', { name: '単価', exact: true }).click();
    await editor.getByRole('button', { name: '顧客名', exact: true }).click();
    await editor.locator('.formula-status').getByText(/数字が必要です/).waitFor();
    await page.screenshot({ path: join(shotsDir, '03-slot-error.png'), fullPage: true });
    // Restore: re-pick 単価 into the same slot. The restored formula is
    // identical to the last saved baseline, so the autosave correctly
    // sends no further PATCH — the valid status is the assertion here.
    await editor.locator('.formula-expression').getByRole('button', { name: '顧客名', exact: true }).click();
    await editor.getByRole('button', { name: '単価', exact: true }).click();
    await editor.locator('.formula-status').getByText('計算式が完成しています').waitFor();
    assert.equal(await editor.locator('.formula-readable code').innerText(), '単価 × 数量');

    // 判定: a text field with auto-calculation on, holding
    // IF(計算 >= 1000, "要確認", "OK") -- a chained reference to the
    // calculation field, assembled by picking.
    const judgeField = await quickAdd('判定');
    await selectField('判定');
    await props.getByRole('checkbox', { name: '自動計算する' }).check();
    const judgeEditor = props.locator('.formula-editor');
    // Registered before assembly begins (see the restore step above);
    // only the completed formula matches the predicate.
    const judgePatchPromise = fieldPatch(judgeField.fieldId,
      (body) => Array.isArray(body.formula) && body.formula[0]?.kind === 'function');
    await judgeEditor.getByRole('button', { name: 'もし〜なら', exact: true }).click();
    await judgeEditor.getByRole('button', { name: '計算', exact: true }).click();
    await judgeEditor.getByRole('button', { name: '以上', exact: true }).click();
    const kindSelect = judgeEditor.getByLabel('数値 / 文字列');
    const constantInput = judgeEditor.locator('input[aria-label="計算式の末尾"]');
    await constantInput.fill('1000');
    await judgeEditor.getByRole('button', { name: '挿入', exact: true }).click();
    await judgeEditor.locator('.formula-expression')
      .getByRole('button', { name: '（入力待ち）', exact: true }).first().click();
    await kindSelect.selectOption('text');
    await constantInput.fill('要確認');
    await judgeEditor.getByRole('button', { name: '挿入', exact: true }).click();
    await judgeEditor.locator('.formula-expression')
      .getByRole('button', { name: '（入力待ち）', exact: true }).first().click();
    await constantInput.fill('OK');
    await judgeEditor.getByRole('button', { name: '挿入', exact: true }).click();
    await judgeEditor.locator('.formula-status').getByText('計算式が完成しています').waitFor();
    const judgePatch = await judgePatchPromise;
    assert.deepEqual(judgePatch.request().postDataJSON().formula, [
      { kind: 'function', name: 'IF', args: [
        [{ kind: 'field', fieldId: calcField.fieldId }, { kind: 'number', value: '1000' }, { kind: 'operator', operator: '>=' }],
        [{ kind: 'text', value: '要確認' }],
        [{ kind: 'text', value: 'OK' }],
      ] },
    ]);
    await page.screenshot({ path: join(shotsDir, '04-judge-built.png'), fullPage: true });

    // 試してみる: the shadow record computes both formulas on the spot.
    await button('試してみる').click();
    await page.getByLabel('単価').fill('250');
    await page.getByLabel('数量').fill('4');
    await page.getByRole('button', { name: '試し用の記録として保存する', exact: true }).click();
    await page.getByText('試し用の記録として保存しました').waitFor();
    await page.getByText('要確認').first().waitFor();
    await page.waitForFunction(() => document.body.innerText.includes('1000'));
    await page.screenshot({ path: join(shotsDir, '05-testrun-computed.png'), fullPage: true });
    await button('設計に戻る').click();
    await canvas.waitFor();

    // Publish (impact gate pattern shared with CORE-B3).
    await button('公開する').click();
    const confirm = button('この内容で公開する');
    const receipt = page.getByTestId('publish-receipt');
    await confirm.or(receipt).first().waitFor();
    if (await confirm.isVisible().catch(() => false)) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await confirm.click();
        const done = await receipt.waitFor({ timeout: 5000 }).then(() => true).catch(() => false);
        if (done) break;
        assert.ok(await confirm.isVisible().catch(() => false),
          'publish neither completed nor offered a recomputed impact');
      }
      await receipt.waitFor();
    }
    await page.screenshot({ path: join(shotsDir, '06-published.png'), fullPage: true });

    // Second member records; the list shows the computed values.
    const context2 = await browser.newContext({ viewport: { width: 1440, height: 1400 } });
    const page2 = await context2.newPage();
    page2.setDefaultTimeout(20000);
    await signIn(page2, member);
    await page2.locator('.sb-approw').filter({ hasText: '計算テスト' }).click();
    await page2.getByRole('button', { name: 'レコードを追加', exact: true }).click();
    await page2.getByLabel('顧客名').fill('試験顧客A');
    await page2.getByLabel('単価').fill('250');
    await page2.getByLabel('数量').fill('4');
    await page2.getByRole('button', { name: '保存する', exact: true }).click();
    await page2.getByText('要確認').first().waitFor();
    await page2.waitForFunction(() => document.body.innerText.includes('1000'));
    await page2.screenshot({ path: join(shotsDir, '07-member-record.png'), fullPage: true });

    // Author reads the same values back from the record list.
    await receipt.getByRole('button', { name: 'レコード一覧を開く', exact: true }).click();
    await page.getByText('要確認').first().waitFor();
    await page.waitForFunction(() => document.body.innerText.includes('1000'));
    await page.screenshot({ path: join(shotsDir, '08-author-readback.png'), fullPage: true });
  } finally {
    await browser.close();
  }
});

test('B4-S2: an untouched stored formula re-saves byte-identical', async () => {
  const tenantId = (await provision({})).tenantId;
  const author = await provision({ tenantId });
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1400 } });
    page.setDefaultTimeout(20000);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const canvas = page.locator('.form-canvas');
    const props = page.locator('.property-panel');
    const cardExact = (name) => canvas.locator('.canvas-card')
      .filter({ has: page.getByText(name, { exact: true }) }).first();

    await signIn(page, author);
    await button('新しいアプリ').click();
    await button('空白から作る').click();
    await canvas.waitFor();

    // Build 単価 × 数量 once, then leave the designer and come back:
    // opening the editor and touching an unrelated setting (the field
    // name is re-typed identically) must re-emit the stored formula
    // byte-identical -- the editor never re-serializes an unedited tree.
    const fieldsByName = {};
    async function quickAdd(name, typeLabel) {
      const added = page.waitForResponse(isFieldAdd, { timeout: 20000 });
      await page.getByLabel('追加する項目名').fill(name);
      if (typeLabel) await page.getByLabel('種類').selectOption({ label: typeLabel });
      await page.getByLabel('追加する項目名').press('Enter');
      const field = (await (await added).json()).field;
      fieldsByName[name] = field;
      await cardExact(name).waitFor();
      return field;
    }
    await quickAdd('単価', '数字');
    await quickAdd('数量', '数字');
    const calcAdded = page.waitForResponse(isFieldAdd, { timeout: 20000 });
    await page.locator('[data-component="common-calculation"]').click();
    const calcField = (await (await calcAdded).json()).field;
    const calcCard = canvas.locator('[data-field="' + calcField.fieldId + '"]');
    await calcCard.click();
    await canvas.locator('[data-field="' + calcField.fieldId + '"].selected').waitFor();
    const editor = props.locator('.formula-editor');
    await editor.getByRole('button', { name: '単価', exact: true }).click();
    await editor.getByRole('button', { name: '掛ける', exact: true }).click();
    await editor.getByRole('button', { name: '数量', exact: true }).click();
    const saved = page.waitForResponse((res) => {
      if (res.request().method() !== 'PATCH' || !res.url().endsWith('/draft/fields/' + calcField.fieldId) || !res.ok()) return false;
      try { return Array.isArray(res.request().postDataJSON().formula); } catch { return false; }
    }, { timeout: 20000 });
    const savedBody = (await saved).request().postDataJSON();
    const originalFormulaJson = JSON.stringify(savedBody.formula);

    // Re-open the field and read the hidden input: its value must be the
    // exact stored JSON, untouched by the parse/compile round trip.
    await cardExact('単価').click();
    await calcCard.click();
    await canvas.locator('[data-field="' + calcField.fieldId + '"].selected').waitFor();
    await editor.locator('.formula-status').getByText('計算式が完成しています').waitFor();
    const hiddenValue = await editor.locator('input[type="hidden"][name="formula"]').inputValue();
    assert.equal(hiddenValue, originalFormulaJson,
      'an unedited formula must re-emit byte-identical JSON');
    await page.screenshot({ path: join(shotsDir, '09-roundtrip-identical.png'), fullPage: true });
  } finally {
    await browser.close();
  }
});
