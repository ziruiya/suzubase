'use strict';
// CORE-B3 (contract 2.4 + script S designer segment): a first-time author
// builds the estimate form in the designer itself -- quick-add and drag
// only, no API field creation -- arranges it side by side / across rows /
// by width, duplicates a field, publishes, and a second member records
// into it with zero extra setup. Also pins the batch's smaller contract
// points: in-place app rename at the canvas top, the read-only system
// values shelf (S15), truthful move-button labels (S6), and real label
// association in the trial run (the name is the input's <label>).
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { provision } = require('../../packages/db/test/support.cjs');

const webOrigin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const shotsDir = join(__dirname, '..', '..', 'exceed-evidence', 'core-b3', 'shots');
mkdirSync(shotsDir, { recursive: true });

async function signIn(page, identity) {
  await page.goto(webOrigin);
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
}

async function dragToPoint(page, source, x, y, whileDragging = async () => {}) {
  await source.scrollIntoViewIfNeeded();
  const from = await source.boundingBox();
  assert.ok(from, 'drag source has a box');
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, y, { steps: 20 });
  await whileDragging();
  await page.mouse.up();
}

test('B3-S: newcomer builds, arranges, publishes; second member records; trial-run labels bind', async () => {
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
    const card = (name) => canvas.locator('.canvas-card').filter({ hasText: name }).first();
    const cardExact = (name) => canvas.locator('.canvas-card')
      .filter({ has: page.getByText(name, { exact: true }) }).first();
    // A click can be swallowed when a panel save re-renders the canvas
    // mid-click; selection-dependent steps go through this helper, which
    // clicks until the card itself reports selected.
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

    await signIn(page, author);

    // S1/S2: portal -> create -> blank -> canvas, no name/code form first.
    await button('新しいアプリ').click();
    await button('空白から作る').click();
    await canvas.waitFor();
    await page.screenshot({ path: join(shotsDir, '01-blank-canvas.png'), fullPage: true });

    // S2: rename in place at the canvas top.
    await page.getByRole('button', { name: 'アプリ名を変更', exact: true }).click();
    await page.getByLabel('アプリ名').fill('簡易見積');
    await button('名前を保存').click();
    await page.locator('.designer-topbar').getByText('簡易見積').waitFor();

    // S15: the five system values are listed as automatic, not as parts.
    const shelf = page.locator('.system-fields');
    await shelf.waitFor();
    for (const label of ['レコード番号', '作成者', '作成日時', '更新者', '更新日時']) {
      await shelf.getByText(label, { exact: true }).waitFor();
    }
    assert.equal(await shelf.locator('button, [draggable="true"]').count(), 0,
      'system values are read-only rows, never draggable parts');

    // Build the five script-S designer fields through quick-add only.
    const quickName = page.getByLabel('追加する項目名');
    const quickType = page.getByLabel('種類');
    async function quickAdd(name, typeLabel, optionsText) {
      await quickName.fill(name);
      if (typeLabel) await quickType.selectOption({ label: typeLabel });
      if (optionsText) {
        await page.getByLabel('選択肢（1行に1つ）').fill(optionsText);
        await button('選択肢を確定').click();
      } else {
        await quickName.press('Enter');
      }
      await card(name).waitFor();
    }
    await quickAdd('顧客名');
    await quickAdd('単価');
    await quickAdd('数量');
    await quickAdd('状態', '選択肢', '未対応\n対応中\n完了');
    await quickAdd('見積日', '日付');
    await page.screenshot({ path: join(shotsDir, '02-fields-added.png'), fullPage: true });

    // 顧客名 is required: one click on the card, settings are already there.
    await selectField('顧客名');
    await page.locator('.property-panel').getByLabel('入力を必須にする').check();

    // S5: duplicate 単価 from its settings, then remove the copy again.
    await selectField('単価');
    await page.locator('.property-panel').getByRole('button', { name: '項目を複製', exact: true }).click();
    // The copy opens in inline rename (same as a palette add), so its name
    // first lives in the rename input's value, not in card text: commit it
    // with Enter, then the card label shows as text.
    await page.waitForFunction(() => [...document.querySelectorAll('.form-canvas .canvas-card input')]
      .some((node) => node.value === '単価のコピー'));
    await page.keyboard.press('Enter');
    await card('単価のコピー').waitFor();
    await selectField('単価のコピー');
    await page.locator('.property-panel').getByRole('button', { name: 'この項目を削除', exact: true }).click();
    await page.locator('.property-panel').getByRole('button', { name: '削除を確定する', exact: true }).click();
    await page.waitForFunction(() =>
      ![...document.querySelectorAll('.form-canvas .canvas-card')]
        .some((node) => node.textContent.includes('単価のコピー')));

    // S6 drag: 数量 lands beside 単価 in the same row (right-half drop).
    const priceBox = await cardExact('単価').boundingBox();
    assert.ok(priceBox);
    await dragToPoint(page, cardExact('数量'), priceBox.x + priceBox.width * 0.78, priceBox.y + priceBox.height / 2,
      async () => { await canvas.locator('[data-layout-status="dragging"]').waitFor(); });
    await page.waitForFunction(() => [...document.querySelectorAll('.form-canvas .layout-row')]
      .some((row) => row.textContent.includes('単価') && row.textContent.includes('数量')));
    await page.screenshot({ path: join(shotsDir, '03-side-by-side.png'), fullPage: true });

    // S6 buttons: 後へ移動 swaps the in-row order without any dragging.
    const rowOrder = () => page.evaluate(() => {
      const row = [...document.querySelectorAll('.form-canvas .layout-row')]
        .find((entry) => entry.textContent.includes('単価') && entry.textContent.includes('数量'));
      return [...row.querySelectorAll('.canvas-card')].map((node) => node.textContent.includes('単価') ? '単価' : '数量');
    });
    assert.deepEqual(await rowOrder(), ['単価', '数量']);
    await selectField('単価');
    await page.locator('.canvas-actions').getByRole('button', { name: '後へ移動', exact: true }).click();
    await page.waitForFunction(() => {
      const row = [...document.querySelectorAll('.form-canvas .layout-row')]
        .find((entry) => entry.textContent.includes('単価') && entry.textContent.includes('数量'));
      const order = [...row.querySelectorAll('.canvas-card')]
        .map((node) => node.textContent.includes('単価') ? '単価' : '数量');
      return order.join(',') === '数量,単価';
    });

    // S6 buttons: 状態 moves down into 見積日's row via 次の行へ移動.
    await selectField('状態');
    await page.locator('.canvas-actions').getByRole('button', { name: '次の行へ移動', exact: true }).click();
    await page.waitForFunction(() => [...document.querySelectorAll('.form-canvas .layout-row')]
      .some((row) => row.textContent.includes('状態') && row.textContent.includes('見積日')));

    // S6 width: keyboard steps the slider one grid unit at a time (12 -> 9).
    await selectField('顧客名');
    const slider = page.locator('.canvas-cell:has(.canvas-card.selected) .canvas-resize');
    await slider.focus();
    assert.equal(await slider.getAttribute('aria-valuenow'), '12');
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => document.querySelector('.canvas-cell:has(.canvas-card.selected) .canvas-resize')
      ?.getAttribute('aria-valuenow') === '9');
    await page.screenshot({ path: join(shotsDir, '04-arranged.png'), fullPage: true });

    // Publish: impact gate (with the known stale-impact recompute), then
    // the receipt must say the whole workspace can use the app.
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
    assert.match(await receipt.innerText(), /同僚全員/);
    await page.screenshot({ path: join(shotsDir, '05-receipt.png'), fullPage: true });

    // Second member: finds the app, records the script-S first record.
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
    await page2.screenshot({ path: join(shotsDir, '06-member-record.png'), fullPage: true });

    // Author reads the same record back: the receipt's own route into the
    // record list (a portal reload would restore the designer screen
    // instead of landing on the app grid).
    await receipt.getByRole('button', { name: 'レコード一覧を開く', exact: true }).click();
    await page.getByText('試験顧客A').first().waitFor();

    // Trial run: the field name is the input's own label (clicking it
    // focuses the input), and a trial record saves as trial data.
    await page.getByRole('button', { name: 'その他', exact: true }).click();
    await page.getByRole('menuitem', { name: '設定', exact: true }).click();
    await canvas.waitFor();
    await button('試してみる').click();
    const trialName = page.getByLabel('顧客名');
    await trialName.waitFor();
    const trialNameId = await trialName.evaluate((node) => node.id);
    assert.match(trialNameId, /^field-/);
    await page.locator('label[for="' + trialNameId + '"]').click();
    assert.equal(await trialName.evaluate((node) => document.activeElement === node), true,
      'clicking the trial-run field name focuses its input (real label association)');
    await trialName.fill('試し太郎');
    await page.getByRole('button', { name: '試し用の記録として保存する', exact: true }).click();
    await page.getByText('試し用の記録として保存しました').waitFor();
    await page.screenshot({ path: join(shotsDir, '07-testrun.png'), fullPage: true });
  } finally {
    await browser.close();
  }
});
