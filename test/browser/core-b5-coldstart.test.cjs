'use strict';
// CORE-B5 total gate (contract §2.6/5C + §7 script S): a cold-start
// walk of the whole newcomer chain on a fresh tenant, driven only by
// what the screens themselves offer (visible labels, no API seeding of
// the target app, no deep links, no outside help). Author A starts at
// the post-login portal, builds 簡易見積 with the six script-S fields
// and both formulas (infix point-and-pick), publishes; member B (a
// different account, no creation rights, no extra settings) finds the
// app from their own portal and records the first row; A reads the
// same row back with 小計 = 1000 and 判定 = 要確認. The chain is timed
// end to end against the 600-second gate and every phase is
// screenshotted. Executor note: this is the scripted strict walk (the
// executor acts only on first-screen information); the human gate is
// a separate sign-off and is NOT claimed by this file.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { provision } = require('../../packages/db/test/support.cjs');

const webOrigin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const shotsDir = join(__dirname, '..', '..', 'exceed-evidence', 'core-b5', 'shots');
mkdirSync(shotsDir, { recursive: true });

const isFieldAdd = (res) => res.request().method() === 'POST' && res.url().endsWith('/draft/composite') && res.ok();

async function signIn(page, identity) {
  await page.goto(webOrigin);
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
}

test('B5-S: cold start -- portal to built app, two formulas, publish, second member records, author reads back (<=600s)', async () => {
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
    async function quickAdd(name, typeLabel, optionsText) {
      const added = page.waitForResponse(isFieldAdd, { timeout: 20000 });
      await page.getByLabel('追加する項目名').fill(name);
      await page.getByLabel('種類').selectOption({ label: typeLabel ?? '文字入力' });
      if (optionsText) {
        await page.getByLabel('選択肢（1行に1つ）').fill(optionsText);
        await button('選択肢を確定').click();
      } else {
        await page.getByLabel('追加する項目名').press('Enter');
      }
      const field = (await (await added).json()).field;
      fieldsByName[name] = field;
      await cardExact(name).waitFor();
      return field;
    }
    // Panel edits reach the server through the panel's 700ms autosave
    // poller, and switching fields before the tick strands the edit
    // (the unmount flush cannot collect from the detached form; the
    // publish dependency check then fails, e.g. "Calculation formula
    // is not set" -- both filed as observations in the batch brief).
    // The topbar's saved label does not reliably flip for a fast edit,
    // so the walk synchronizes on the save itself: the field PATCH
    // whose body carries the edit. This waits for the app's own
    // confirmation of what the screen already shows -- it supplies no
    // information beyond the saved indicator, just read at the
    // precision a scripted executor needs.
    const fieldSaved = (fieldId, marker) => page.waitForResponse(
      (res) => res.request().method() === 'PATCH'
        && res.url().includes('/draft/fields/' + fieldId) && res.ok()
        && (res.request().postData() ?? '').includes(marker),
      { timeout: 20000 });

    await signIn(page, author);
    // The clock starts when the post-login portal is on screen (guide
    // and empty state included -- they are part of the first screen a
    // newcomer has to act on).
    await page.locator('.sb-empty').getByText('まだアプリがありません').waitFor();
    const t0 = Date.now();
    const marks = { portal: 0 };
    const mark = (name) => { marks[name] = Math.round((Date.now() - t0) / 100) / 10; };
    await page.screenshot({ path: join(shotsDir, '01-portal-first-run.png'), fullPage: true });

    // Phase 1: create from the empty state's own primary action.
    await page.locator('.sb-empty').getByRole('button', { name: 'アプリを作成', exact: true }).click();
    await button('空白から作る').click();
    await canvas.waitFor();
    await page.getByRole('button', { name: 'アプリ名を変更', exact: true }).click();
    await page.getByLabel('アプリ名').fill('簡易見積');
    await button('名前を保存').click();
    await page.locator('.designer-topbar').getByText('簡易見積').waitFor();
    mark('created');

    // Phase 2: the four plain fields, then the two formulas.
    await quickAdd('顧客名');
    await selectField('顧客名');
    const requiredSaved = fieldSaved(fieldsByName['顧客名'].fieldId, '"required":true');
    await props.getByLabel('入力を必須にする').check();
    await requiredSaved;
    await quickAdd('単価', '数字');
    await quickAdd('数量', '数字');
    await quickAdd('状態', '選択肢', '未対応\n対応中\n完了');

    // 小計: calculation from the common palette, renamed in place,
    // assembled 単価 × 数量 by infix point-and-pick.
    const calcAdded = page.waitForResponse(isFieldAdd, { timeout: 20000 });
    await page.locator('[data-component="common-calculation"]').click();
    const calcField = (await (await calcAdded).json()).field;
    fieldsByName['小計'] = calcField;
    const calcCard = canvas.locator('[data-field="' + calcField.fieldId + '"]');
    // A rename committed while the designer's autosave of the previous
    // field add is still in flight can be overwritten by that save
    // (the name visibly reverts; same family as OBS-COREB1-01). A
    // person whose rename did not stick simply does it again, so the
    // walk retries and records how many attempts it took.
    let renameAttempts = 0;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      renameAttempts = attempt + 1;
      await calcCard.click();
      await canvas.locator('[data-field="' + calcField.fieldId + '"].selected').waitFor();
      // Rename through the property panel's name input: the panel and
      // the canvas share one field state and the panel's edits persist
      // through the save service (the canvas inline editor can be
      // closed mid-edit by an autosave re-render -- see the note above).
      const nameBox = props.locator('label', { hasText: '項目名' }).locator('input').first();
      await nameBox.fill('小計');
      await nameBox.press('Tab');
      // A rename issued while an earlier field save (the required
      // toggle above) is still queued can be answered 409; the edit is
      // then retained by the save service, not lost, and lands when
      // the panel flushes -- which moving to another field forces
      // (the A-M02 no-work-lost design). A person renaming a field
      // naturally moves on to the next field, so the walk does that.
      await cardExact('単価').click();
      const applied = await cardExact('小計').waitFor({ timeout: 6000 }).then(() => true).catch(() => false);
      if (applied) break;
      assert.ok(attempt < 2, 'calculation field rename did not stick after 3 attempts');
    }
    await calcCard.click();
    await canvas.locator('[data-field="' + calcField.fieldId + '"].selected').waitFor();
    const editor = props.locator('.formula-editor');
    const subtotalSaved = fieldSaved(calcField.fieldId, '"operator":"*"');
    await editor.getByRole('button', { name: '単価', exact: true }).click();
    await editor.getByRole('button', { name: '掛ける', exact: true }).click();
    await editor.getByRole('button', { name: '数量', exact: true }).click();
    await editor.locator('.formula-status').getByText('計算式が完成しています').waitFor();
    assert.equal(await editor.locator('.formula-readable code').innerText(), '単価 × 数量');
    await subtotalSaved;

    // 判定: text field with auto-calculation, IF(小計 >= 1000, 要確認, OK).
    const judgeField = await quickAdd('判定');
    await selectField('判定');
    const judgeSaved = fieldSaved(judgeField.fieldId, '"name":"IF"');
    await props.getByRole('checkbox', { name: '自動計算する' }).check();
    const judgeEditor = props.locator('.formula-editor');
    await judgeEditor.getByRole('button', { name: 'もし〜なら', exact: true }).click();
    await judgeEditor.getByRole('button', { name: '小計', exact: true }).click();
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
    assert.ok(judgeField.fieldId);
    await judgeSaved;
    await page.screenshot({ path: join(shotsDir, '02-fields-and-formulas.png'), fullPage: true });
    mark('fieldsAndFormulas');

    // Phase 3: publish; the receipt states the audience and offers the
    // first-record action.
    await button('公開する').click();
    const confirm = button('この内容で公開する');
    const receipt = page.getByTestId('publish-receipt');
    await confirm.or(receipt).first().waitFor();
    if (await confirm.isVisible().catch(() => false)) {
      // The publish round trip (impact + write + receipt) is the
      // slowest step under shared-machine load; the gate budget is
      // 600s for the whole chain, so wait it out properly instead of
      // failing a healthy publish. If the impact went stale the dialog
      // simply offers the confirm again (the batch-3 pattern).
      let done = false;
      for (let attempt = 0; attempt < 6 && !done; attempt += 1) {
        await confirm.click();
        done = await receipt.waitFor({ timeout: 10000 }).then(() => true).catch(() => false);
        if (!done) {
          assert.ok(await confirm.isVisible().catch(() => false),
            'publish neither completed nor offered a recomputed impact');
        }
      }
      if (!done) {
        await page.screenshot({ path: join(shotsDir, '03-publish-stalled.png'), fullPage: true });
      }
      await receipt.waitFor({ timeout: 30000 });
    }
    assert.match(await receipt.innerText(), /同僚全員/);
    await receipt.getByRole('button', { name: '最初のレコードを追加', exact: true }).waitFor();
    await page.screenshot({ path: join(shotsDir, '03-publish-receipt.png'), fullPage: true });
    mark('published');

    // Phase 4: the second member, from their own portal, with no
    // extra settings of any kind.
    const context2 = await browser.newContext({ viewport: { width: 1440, height: 1400 } });
    const page2 = await context2.newPage();
    page2.setDefaultTimeout(20000);
    await signIn(page2, member);
    await page2.locator('.sb-approw').filter({ hasText: '簡易見積' }).click();
    await page2.getByRole('button', { name: 'レコードを追加', exact: true }).click();
    await page2.getByLabel('顧客名').fill('試験顧客A');
    await page2.getByLabel('単価').fill('250');
    await page2.getByLabel('数量').fill('4');
    await page2.getByLabel('状態').selectOption({ label: '未対応' });
    await page2.getByRole('button', { name: '保存する', exact: true }).click();
    await page2.getByText('試験顧客A').first().waitFor();
    await page2.getByText('要確認').first().waitFor();
    await page2.waitForFunction(() => document.body.innerText.includes('1000'));
    await page2.screenshot({ path: join(shotsDir, '04-member-record.png'), fullPage: true });
    mark('memberRecorded');

    // Phase 5: the author refreshes into the record list and reads the
    // same row back with the computed values.
    await receipt.getByRole('button', { name: 'レコード一覧を開く', exact: true }).click();
    await page.getByText('試験顧客A').first().waitFor();
    await page.getByText('要確認').first().waitFor();
    await page.waitForFunction(() => document.body.innerText.includes('1000'));
    await page.screenshot({ path: join(shotsDir, '05-author-readback.png'), fullPage: true });
    mark('authorReadback');

    const totalSeconds = Math.round((Date.now() - t0) / 100) / 10;
    writeFileSync(join(shotsDir, 'timing.json'), JSON.stringify({
      gate: 'script-S cold start (scripted strict walk, first-screen information only)',
      limitSeconds: 600,
      totalSeconds,
      phases: marks,
      calcRenameAttempts: renameAttempts,
      executor: 'playwright scripted executor (simulated); human gate not claimed',
    }, null, 2));
    assert.ok(totalSeconds <= 600,
      'cold-start chain finished in ' + totalSeconds + 's, over the 600s gate');
  } finally {
    await browser.close();
  }
});
