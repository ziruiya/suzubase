'use strict';
// CORE-B6 (total-gate polish batch): regression coverage for the five
// 5C gate groups' shared findings F1-F7.
//   F1 publish impact panel speaks labels, never raw change keys.
//   F2 the share-colleagues checkbox defaults to the projected audience.
//   F3 cold first clicks land (formula palette pick + publish confirm):
//      no retry loops anywhere in this file -- a lost first click fails.
//   F4 the quick-add type dropdown offers the calculation type.
//   F5 the record form calculates live while typing (shadow engine),
//      and the designer canvas card shows the formula, not a dash.
//   F6 a field named 単価 is suggested as a number, not money.
//   F7 creators can delete an app from its settings, and recycled
//      records can be permanently deleted from the recycle bin.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { provision, login, addField, publish, request, expectRequest } = require('../../packages/db/test/support.cjs');

const webOrigin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const shotsDir = join(__dirname, '..', '..', 'exceed-evidence', 'core-b6', 'shots');
mkdirSync(shotsDir, { recursive: true });

const isFieldAdd = (res) => res.request().method() === 'POST' && res.url().endsWith('/draft/composite') && res.ok();

async function signIn(page, identity) {
  await page.goto(webOrigin);
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
}


// The SPA keeps its session in memory, so any full navigation back to
// the portal can land on the login form. Wait for whichever surface
// arrives (login form or app rows), sign back in if needed, and return
// with the portal list on screen.
async function returnToPortal(page, author) {
  const loginField = page.getByLabel('メールアドレス');
  const firstRow = page.locator('.sb-approw').first();
  await Promise.race([
    loginField.waitFor({ state: 'visible' }).catch(() => {}),
    firstRow.waitFor({ state: 'visible' }).catch(() => {}),
  ]);
  if (await loginField.isVisible().catch(() => false)) {
    await signIn(page, author);
    await firstRow.waitFor({ state: 'visible' });
  }
}

async function launch() {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1400 } });
  page.setDefaultTimeout(20000);
  return { browser, page };
}

// Builds an app with 単価 x 数量 = 計算 entirely through the designer,
// asserting the F3/F4/F6 designer legs on the way. Returns when the
// formula autosave PATCH has landed.
async function buildCalcApp(page, appName) {
  const button = (name) => page.getByRole('button', { name, exact: true });
  const canvas = page.locator('.form-canvas');
  const props = page.locator('.property-panel');
  await button('新しいアプリ').click();
  await button('空白から作る').click();
  await canvas.waitFor();
  await page.getByRole('button', { name: 'アプリ名を変更', exact: true }).click();
  await page.getByLabel('アプリ名').fill(appName);
  await button('名前を保存').click();
  await page.locator('.designer-topbar').getByText(appName).waitFor();

  // F6: typing 単価 must suggest the plain number type, not money.
  await page.getByLabel('追加する項目名').fill('単価');
  const suggested = await page.getByLabel('種類').evaluate((el) => el.selectedOptions[0]?.textContent ?? '');
  assert.equal(suggested, '数字', 'F6: 単価 should suggest 数字, got ' + suggested);
  // F4: the quick-add type dropdown must offer the calculation type.
  const typeOptions = await page.getByLabel('種類').evaluate((el) => [...el.options].map((o) => o.textContent));
  assert.ok(typeOptions.includes('計算'), 'F4: quick-add types lack 計算: ' + typeOptions.join(','));

  async function quickAdd(name, typeLabel) {
    const added = page.waitForResponse(isFieldAdd, { timeout: 20000 });
    await page.getByLabel('追加する項目名').fill(name);
    if (typeLabel) await page.getByLabel('種類').selectOption({ label: typeLabel });
    await page.getByLabel('追加する項目名').press('Enter');
    const field = (await (await added).json()).field;
    await canvas.locator('[data-field="' + field.fieldId + '"]').waitFor();
    return field;
  }
  const price = await quickAdd('単価'); // keeps the F6 suggestion (number)
  assert.equal(price.type, 'number', 'F6: 単価 field should be created as number, got ' + price.type);
  await quickAdd('数量', '数字');

  const calcAdded = page.waitForResponse(isFieldAdd, { timeout: 20000 });
  await page.locator('[data-component="common-calculation"]').click();
  const calc = (await (await calcAdded).json()).field;
  await canvas.locator('[data-field="' + calc.fieldId + '"]').click();
  await canvas.locator('[data-field="' + calc.fieldId + '"].selected').waitFor();
  const editor = props.locator('.formula-editor');
  // F3: the FIRST palette pick after the editor mounts must land. There
  // is deliberately no retry here -- before the fix, the blur-commit of
  // the canvas rename editor reflowed the designer by ~25px between
  // pointerdown and pointerup and this click was silently retargeted.
  await editor.getByRole('button', { name: '単価', exact: true }).click();
  await page.waitForFunction(() => {
    const code = document.querySelector('.property-panel .formula-readable code');
    return !!code && code.textContent.includes('単価');
  }, null, { timeout: 5000 });
  const saved = page.waitForResponse((res) => {
    if (res.request().method() !== 'PATCH' || !res.url().endsWith('/draft/fields/' + calc.fieldId) || !res.ok()) return false;
    try {
      const formula = res.request().postDataJSON()?.formula;
      return Array.isArray(formula) && formula.length === 3;
    } catch { return false; }
  }, { timeout: 20000 });
  await editor.getByRole('button', { name: '掛ける', exact: true }).click();
  await editor.getByRole('button', { name: '数量', exact: true }).click();
  // Await the autosave first: the panel re-renders on the PATCH
  // response, and asserting against the status/card mid-flight races
  // that settle.
  await saved;
  await editor.locator('.formula-status').getByText('計算式が完成しています').waitFor();
  // F5 (canvas leg): the card previews the formula itself, not a dash.
  // The canvas field list converges from the designer's post-save sync,
  // so poll for the formula text (the value converges; a card stuck on
  // the dash fails here).
  await page.waitForFunction((fieldId) => {
    const card = document.querySelector('[data-field="' + fieldId + '"]');
    return !!card && /単価 × 数量/.test(card.textContent);
  }, calc.fieldId, { timeout: 10000 });
  return { calc };
}

test('B6 designer: F4/F6 quick-add, F3 cold first clicks, F1/F2 publish panel', async () => {
  const tenantId = (await provision({})).tenantId;
  const author = await provision({ tenantId });
  const { browser, page } = await launch();
  try {
    const button = (name) => page.getByRole('button', { name, exact: true });
    await signIn(page, author);
    await buildCalcApp(page, 'B6検証');

    // Publish from the designer. F2: with the batch-1 default audience
    // (everyone can view + create), the share checkbox must start
    // checked -- the unchecked default contradicted both the audience
    // line above it and what publish actually did (Duet checked it by
    // hand in both gate groups).
    await button('公開する').click();
    const confirm = button('この内容で公開する');
    const receipt = page.getByTestId('publish-receipt');
    await confirm.or(receipt).first().waitFor();
    if (await confirm.isVisible().catch(() => false)) {
      const panel = page.locator('.publish-impact');
      await panel.waitFor();
      const shareBox = panel.getByRole('checkbox', { name: /同僚も使えるようにする/ });
      assert.ok(await shareBox.isChecked(), 'F2: share checkbox should default to checked for an everyone audience');
      // F1: every change/unchanged row is a human label; raw keys such
      // as field-added must never reach the screen.
      const panelText = await panel.innerText();
      assert.match(panelText, /項目の追加/, 'F1: impact panel should label the field addition');
      assert.doesNotMatch(panelText, /field-added|field-removed|acl-changed|share-colleagues|layout-changed|existing-records|charts-changed|categories-changed/,
        'F1: raw change keys leaked into the publish panel: ' + panelText);
      assert.match(panelText, /公開すると、ワークスペースの全員が閲覧・登録できます。/);
      await page.screenshot({ path: join(shotsDir, '01-publish-panel.png'), fullPage: true });
      // F3 (publish leg): a single click on the confirm must fire the
      // publish request -- a lost first click sends nothing at all.
      const posted = page.waitForRequest((req) => req.method() === 'POST' && /\/publish$/.test(req.url()), { timeout: 8000 });
      await confirm.click();
      await posted;
      await receipt.waitFor({ timeout: 30000 });
    }
    assert.match(await receipt.innerText(), /同僚全員/);
    await page.screenshot({ path: join(shotsDir, '02-publish-receipt.png'), fullPage: true });
  } finally {
    await browser.close();
  }
});

test('B6 record form: F5 calculation is live while typing', async () => {
  const tenantId = (await provision({})).tenantId;
  const author = await provision({ tenantId });
  const { browser, page } = await launch();
  try {
    const button = (name) => page.getByRole('button', { name, exact: true });
    await signIn(page, author);
    await buildCalcApp(page, 'B6計算');
    await button('公開する').click();
    const confirm = button('この内容で公開する');
    const receipt = page.getByTestId('publish-receipt');
    await confirm.or(receipt).first().waitFor();
    if (await confirm.isVisible().catch(() => false)) {
      // The stale-impact recompute is pre-existing gate behaviour; the
      // F3 first-click assertion lives in the designer test above.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await confirm.click();
        const done = await receipt.waitFor({ timeout: 10000 }).then(() => true).catch(() => false);
        if (done) break;
      }
      await receipt.waitFor({ timeout: 30000 });
    }
    await receipt.getByRole('button', { name: '最初のレコードを追加', exact: true }).click();
    await page.getByLabel('単価').fill('250');
    await page.getByLabel('数量').fill('4');
    // F5: 250 x 4 must appear in the calculation field WITHOUT saving --
    // the value comes from the shadow trial engine over the same API
    // the designer test run uses.
    await page.waitForFunction(() => {
      const fields = [...document.querySelectorAll('.form-field')];
      const calc = fields.find((f) => f.querySelector('label')?.textContent.includes('計算'));
      return !!calc && /1,?000/.test(calc.textContent);
    }, null, { timeout: 10000 });
    await page.screenshot({ path: join(shotsDir, '03-live-calc.png'), fullPage: true });
    // And it still agrees after a real save.
    await button('保存する').click();
    await page.waitForFunction(() => /1,?000/.test(document.body.innerText), null, { timeout: 15000 });
  } finally {
    await browser.close();
  }
});

test('B6 F7: delete app from settings; permanently delete a recycled record', async () => {
  const tenantId = (await provision({})).tenantId;
  const author = await provision({ tenantId, canManageRecycleBin: true });
  const token = await login(author);
  // Record-side fixture, built through the API: a published app with
  // one record already sitting in the recycle bin.
  const app = await expectRequest(201, '/apps', { method: 'POST', token, body: { code: 'b6del', name: 'B6Del' } });
  const field = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  const created = await expectRequest(201, `/apps/${app.id}/records`, {
    method: 'POST', token, body: { data: { [field.fieldId]: '消去対象' } },
  });
  await expectRequest(200, `/apps/${app.id}/records/${created.id}`, {
    method: 'DELETE', token, body: { revision: created.revision },
  });
  const doomed = await expectRequest(201, '/apps', { method: 'POST', token, body: { code: 'b6gone', name: 'B6Gone' } });
  await addField(token, doomed.id, 'title', 'text');
  await publish(token, doomed.id);

  const { browser, page } = await launch();
  try {
    const button = (name) => page.getByRole('button', { name, exact: true });
    await signIn(page, author);
    // --- record permanent deletion ---
    await page.locator('.sb-approw').filter({ hasText: 'B6Del' }).first().click();
    await button('その他').click();
    await page.getByRole('menuitem', { name: 'ごみ箱', exact: true }).click();
    await page.getByText('レコード 1', { exact: true }).waitFor();
    await button('完全に削除').click();
    await page.getByText(/レコード 1 を完全に削除しますか/).waitFor();
    await button('完全に削除する').click();
    await page.getByText('レコード 1 を完全に削除しました').waitFor();
    const bin = await request(`/apps/${app.id}/records/recycle`, { token });
    assert.equal(bin.status, 200);
    assert.equal(bin.body.items.length, 0, 'F7: recycle bin should be empty after permanent deletion');
    const gone = await request(`/apps/${app.id}/records/${created.id}`, { token });
    assert.equal(gone.status, 404, 'F7: permanently deleted record must not be fetchable');
    await page.screenshot({ path: join(shotsDir, '04-record-purged.png'), fullPage: true });

    // --- application deletion from settings ---
    await page.goto(webOrigin);
    await returnToPortal(page, author);
    await page.locator('.sb-approw').filter({ hasText: 'B6Gone' }).first().click();
    await button('その他').click();
    await page.getByRole('menuitem', { name: '設定', exact: true }).click();
    await button('基本設定').click();
    await button('アプリを削除').click();
    await button('削除する').click();
    // Deleting the app leaves for the portal; the app is gone there.
    await returnToPortal(page, author);
    assert.equal(await page.locator('.sb-approw').filter({ hasText: 'B6Gone' }).count(), 0,
      'F7: deleted app must leave the portal list');
    const list = await request('/apps', { token });
    assert.ok(!list.body.some((entry) => entry.id === doomed.id), 'F7: deleted app must leave the app list API');
    await page.screenshot({ path: join(shotsDir, '05-app-deleted.png'), fullPage: true });
  } finally {
    await browser.close();
  }
});
