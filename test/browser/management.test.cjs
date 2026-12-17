const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { managementFixture } = require('../../packages/db/test/management-fixture.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

test('Gate 1 browser directory, layout drag and undo, saved views, rich text, and record restore', async (t) => {
  const { owner, token, app, fields } = process.env.GATE1_MANAGEMENT_FIXTURE
    ? JSON.parse(await readFile(process.env.GATE1_MANAGEMENT_FIXTURE, 'utf8')) : await managementFixture();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1800 } });
    page.setDefaultTimeout(7000);
    const button = (name) => page.getByRole('button', { name, exact: true });
    await page.goto(origin);
    await page.getByLabel('メールアドレス').fill(owner.email);
    await page.getByLabel('パスワード', { exact: true }).fill(owner.password);
    await button('ログイン').click();

    await button('アカウントメニュー').click();
    await button('ユーザー・組織').click();
    await button('組織').click();
    await page.getByLabel('新しい組織').fill('Tokyo');
    await button('組織を作成').click();
    await page.locator('summary').getByText('Tokyo', { exact: true }).waitFor();
    await button('グループ').click();
    await page.getByLabel('新しいグループ').fill('Sales');
    await button('グループを作成').click();
    await page.locator('summary').getByText('Sales', { exact: true }).click();
    await page.getByLabel('グループ名').fill('Sales Japan');
    await button('グループを保存').click();
    await page.locator('summary').getByText('Sales Japan', { exact: true }).waitFor();
    await button('アプリ一覧に戻る').click();
    await page.locator('.sb-approw').filter({ hasText: /Orders/ }).click();

    await button('その他').click();
  await page.getByRole('menuitem', { name: '設定', exact: true }).click();
    const canvas = page.locator('.form-canvas');
    const rows = canvas.locator('.canvas-row');
    const card = (name) => canvas.getByRole('button', { name, exact: true });
    const amountRow = rows.filter({ has: page.getByRole('button', { name: 'Amount', exact: true }) });
    const source = card('Title');
    const target = canvas.locator('[data-drop="after:' + fields.amount.fieldId + '"]');
    await source.scrollIntoViewIfNeeded();
    await target.scrollIntoViewIfNeeded();
    const from = await source.boundingBox();
    const to = await target.boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 16 });
    await page.mouse.up();
    const joined = amountRow.getByRole('button', { name: 'Title', exact: true });
    let settleSeq = 0;
    const waitLayoutSettled = async () => {
      const key = '__mgmtSettle' + (settleSeq += 1);
      await page.waitForFunction((k) => {
        const el = document.querySelector('.form-canvas [data-layout-status]');
        if (!el) return false;
        if (el.getAttribute('data-layout-status') !== 'saved') { window[k] = true; return false; }
        return window[k] === true;
      }, key);
    };
    await joined.waitFor();
    await waitLayoutSettled();
    await button('元に戻す').click();
    await joined.waitFor({ state: 'hidden' });
    await waitLayoutSettled();
    await button('やり直す').click();
    await joined.waitFor();
    await waitLayoutSettled();
    await button('スマートフォンでプレビュー').click();
    await canvas.locator('.layout-preview.phone').waitFor();
    await button('パソコンでプレビュー').click();
    await canvas.locator('.layout-preview:not(.phone)').waitFor();
    await canvas.locator('[data-layout-status="saved"]').waitFor();
    const draft = await page.request.get(origin + '/api/apps/' + app.id + '/draft', { headers: { Authorization: 'Bearer ' + token } });
    assert.ok((await draft.json()).formLayout.some(({ cells }) => cells.some(({ fieldId }) => fieldId === fields.title.fieldId)));

    await button('ビュー').click();
    await button('従来のビュー設定').click();
    await page.getByLabel('一覧の名前').fill('Amounts over zero');
    await button('条件を追加').click();
    await page.getByLabel('項目', { exact: true }).selectOption(fields.amount.fieldId);
    await page.getByLabel('条件').selectOption('ne');
    await page.getByLabel('値', { exact: true }).fill('0');
    await page.getByLabel('並べ替える項目').selectOption(fields.amount.fieldId);
    await page.getByLabel('集計する項目を選ぶ').check();
    await page.getByRole('group', { name: '集計行' }).getByLabel('Amount', { exact: true }).check();
    await page.getByLabel('列を追加').selectOption(fields.title.fieldId);
    await page.getByLabel('列の幅', { exact: true }).fill('220');
    await button('一覧を下書きに保存').click();
    await button('最初に表示する').click();
    await page.getByText('最初に表示するビューを下書きに保存しました。').waitFor();
    await button('確認して公開').click();
    await page.getByText('事前チェックが完了し、アプリの設定を公開しました。').waitFor();
    await button('レコード一覧に戻る').click();

    await button('その他').click();
    await page.getByRole('menuitem', { name: 'ごみ箱', exact: true }).click();
    await button('レコード 2 を復元').click();
    await button('レコード 2 の復元を確認').click();
    await page.getByText('レコード 2 を復元しました。').waitFor();
    await button('レコード一覧に戻る').click();
    await page.locator('.sb-rtable tbody tr').filter({ hasText: 'Deleted' }).waitFor();
    await button('その他').click();
    await page.getByRole('menuitem', { name: '一括編集', exact: true }).click();
    const batch = page.getByRole('region', { name: '一括編集' });
    await batch.getByLabel('レコード 2', { exact: true }).check();
    await batch.getByLabel('編集する項目').selectOption(fields.title.fieldId);
    await batch.getByLabel('Titleの新しい値').fill('Restored customer');
    await button('選択したレコードを更新').click();
    await batch.getByText('レコード 2 · 保存しました', { exact: true }).waitFor();
    await button('一括編集を閉じる').click();

    await page.locator('.sb-rtable tbody tr').filter({ hasText: 'Active' }).locator('td', { hasText: /^Active$/ }).click();
    await button('編集').click();
    const rich = page.getByRole('textbox', { name: 'Notes' });
    await page.getByLabel('Region', { exact: true }).selectOption({ label: 'Tokyo' });
    await page.getByLabel('Team', { exact: true }).selectOption({ label: 'Sales Japan' });
    await rich.fill('Formatted note');
    await rich.press('ControlOrMeta+a');
    await button('太字').click();
    await button('保存する').click();
    const formatted = page.locator('.rich-text-value b, .rich-text-value strong');
    await formatted.waitFor();
    assert.equal(await formatted.innerText(), 'Formatted note');
    await page.locator('.record-values').getByText('Tokyo', { exact: true }).waitFor();
    await page.locator('.record-values').getByText('Sales Japan', { exact: true }).waitFor();
    // Post-B1 the record-detail surface has no .app-card (cards live on
    // the portal home only). The step now uses the shell breadcrumb app
    // segment — the B1 back-to-list affordance — landing on the same app
    // list view the pre-B1 app-card click reached. (The sidebar recent-app
    // item cannot serve here: already inside that app, Root current is
    // unchanged and Records keeps its internal detail screen.) Locator
    // migration only — the step and its assertions are unchanged.
    await page.locator('.sb-breadcrumb-row').getByRole('button', { name: 'Orders', exact: true }).click();
    await button('その他').click();
  await page.getByRole('menuitem', { name: '設定', exact: true }).click();
    await button('権限').click();
    await button('アプリの権限ルールを追加').click();
    const applicationRules = page.getByRole('group', { name: 'アプリの権限' });
    await applicationRules.getByLabel('対象', { exact: true }).selectOption(owner.userId);
    await button('レコードの権限ルールを追加').click();
    const recordRules = page.getByRole('group', { name: 'レコードの権限' });
    await recordRules.getByLabel('対象', { exact: true }).selectOption(owner.userId);
    await recordRules.getByRole('button', { name: '条件を追加', exact: true }).click();
    await recordRules.getByLabel('項目', { exact: true }).selectOption(fields.amount.fieldId);
    await recordRules.getByLabel('値', { exact: true }).fill('20');
    await button('項目の権限ルールを追加').click();
    const fieldRules = page.getByRole('group', { name: '項目の権限' });
    await fieldRules.getByLabel('フィールド').selectOption(fields.title.fieldId);
    await fieldRules.getByLabel('対象', { exact: true }).selectOption(owner.userId);
    await button('権限を下書きに保存').click();
    await page.getByText('権限を下書きに保存しました。').waitFor();
    await button('確認して公開').click();
    await page.getByText('事前チェックが完了し、アプリの設定を公開しました。').waitFor();
    // The permissions compare form carries the same 確認するユーザー label
    // as the preview form; scope both selects to the preview form (the
    // form the following steps already target) so the locators resolve
    // uniquely. Assertions unchanged.
    const preview = page.locator('form').filter({ has: button('権限を確認する') });
    await preview.getByLabel('確認するユーザー').selectOption(owner.userId);
    await preview.getByLabel('確認範囲').selectOption('conditions');
    await preview.getByRole('button', { name: '条件を追加', exact: true }).click();
    await preview.getByLabel('項目', { exact: true }).selectOption(fields.amount.fieldId);
    await preview.getByLabel('値', { exact: true }).fill('20');
    await button('権限を確認する').click();
    await page.getByText('1 件のレコードが条件に一致しました。', { exact: true }).waitFor();
    t.diagnostic('Directory, pointer drag and undo, desktop and mobile previews, saved views, restore, rich text, all ACL layers and conditional preview passed.');
  } finally {
    await browser.close();
  }
});
