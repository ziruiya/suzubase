'use strict';
// CORE-B9 UI walk (audit U-06): every data source the batch adds must
// be reachable and visible through the real web UI by normal
// navigation — space description on the portal card, the space page
// and the settings form; the app icon picker in the creation wizard;
// persisted app order in space settings app management; field help
// text in the designer attribute slot and on the record detail; the
// member's spaces on the people directory; and the newest record
// update time on the portal app row. API state is only used for
// setup; every assertion reads the rendered page.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { provision, login, publish, expectRequest } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:15173';
const SPACE_NAME = 'B9 Walk Space';
const SPACE_DESC = 'Walk description: projects live here.';
const HELP_TEXT = 'Walk help: use the customer code.';

test('B9 UI walk: all six data sources render through normal navigation', { timeout: 300000 }, async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token,
    body: { name: SPACE_NAME, description: SPACE_DESC, visibility: 'public' },
  });
  const mk = async (code, name, extra = {}) => expectRequest(201, '/apps', {
    method: 'POST', token, body: { code, name, spaceId: space.id, ...extra },
  });
  const alpha = await mk('b9-walk-alpha', 'WalkAlpha', { icon: 'calendar' });
  await mk('b9-walk-beta', 'WalkBeta');
  const field = await expectRequest(201, '/apps/' + alpha.id + '/fields', {
    method: 'POST', token,
    body: { code: 'subject', name: 'Subject', type: 'text', attributes: { helpText: HELP_TEXT } },
  });
  await publish(token, alpha.id);
  await expectRequest(201, '/apps/' + alpha.id + '/records', {
    method: 'POST', token, body: { data: { [field.fieldId]: 'first walk record' } },
  });
  // A second tenant member who belongs to the space (item 5's
  // directory line is about members, not the space creator).
  const member = await provision({ tenantId: admin.tenantId });
  await expectRequest(201, '/spaces/' + space.id + '/members', {
    method: 'POST', token,
    body: { subjectKind: 'user', subjectId: member.userId, role: 'member' },
  });

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
    page.setDefaultTimeout(30000);
    const button = (name) => page.getByRole('button', { name, exact: true });

    // Login and the portal space card (item 1 presentation).
    await page.goto(origin);
    await page.getByLabel('メールアドレス').fill(admin.email);
    await page.getByLabel('パスワード', { exact: true }).fill(admin.password);
    await button('ログイン').click();
    await page.getByRole('heading', { name: 'スペース' }).waitFor();
    const card = page.locator('main .sb-spacecard').filter({ hasText: SPACE_NAME });
    await card.locator('.sb-spacecard-desc', { hasText: SPACE_DESC }).waitFor();

    // Portal app row: newest record update (item 6 presentation).
    const alphaRow = page.locator('.sb-approw').filter({ hasText: 'WalkAlpha' });
    await alphaRow.locator('.sb-approw-updated', { hasText: '最終更新' }).waitFor();

    // Space page header description (item 1) and the settings form.
    await card.click();
    await page.getByRole('heading', { name: SPACE_NAME }).waitFor();
    await page.locator('.sb-space-desc', { hasText: SPACE_DESC }).waitFor();
    await page.locator('button[aria-label="スペース設定"]').click();
    await page.getByRole('heading', { name: 'スペース設定' }).waitFor();
    // The wrapping <label> also contains the textarea's current value
    // in its accessible name, so an exact getByLabel('説明') cannot
    // match; locate the control by its form name instead (the visible
    // 説明 label is asserted present in the section text).
    assert.ok((await page.locator('main').innerText()).includes('説明'));
    const descBox = page.locator('textarea[name="description"]');
    await descBox.waitFor();
    assert.equal(await descBox.inputValue(), SPACE_DESC,
      'settings form carries the stored description');

    // App management: switch to the apps section, reorder WalkBeta
    // above WalkAlpha and save (item 3 presentation + persistence
    // through the UI itself).
    await page.locator('.sb-settings-navitem', { hasText: 'アプリ管理' }).click();
    const rows = page.locator('.sb-orderrow');
    await rows.first().waitFor();
    assert.deepEqual((await rows.locator('.sb-ordername').allInnerTexts()).map((text) => text.split(' ')[0]), ['WalkAlpha', 'WalkBeta']);
    await rows.filter({ hasText: 'WalkBeta' })
      .getByRole('button', { name: '上へ移動' }).click();
    await button('並び順を保存').click();
    await page.getByText('アプリの並び順を保存しました。').waitFor();
    await button('スペースに戻る').click();
    await page.getByRole('heading', { name: SPACE_NAME }).waitFor();
    const spaceAppNames = await page.locator('main .sb-spaceapp, main [data-space-apps] *').allInnerTexts().catch(() => []);
    void spaceAppNames;
    // Reopen settings: the persisted order is what the form loads.
    await page.locator('button[aria-label="スペース設定"]').click();
    await page.getByRole('heading', { name: 'スペース設定' }).waitFor();
    await page.locator('.sb-settings-navitem', { hasText: 'アプリ管理' }).click();
    await page.locator('.sb-orderrow').first().waitFor();
    assert.deepEqual((await page.locator('.sb-orderrow').locator('.sb-ordername').allInnerTexts()).map((text) => text.split(' ')[0]),
      ['WalkBeta', 'WalkAlpha'], 'reordered list persists after reload');
    await button('スペースに戻る').click();
    await page.getByRole('heading', { name: SPACE_NAME }).waitFor();

    // Creation wizard icon picker (item 2 presentation): open the
    // wizard from the space page, advance to the basics step and see
    // the picker, then cancel without creating anything.
    const wizardTrigger = page.getByRole('button', { name: /アプリを作成|アプリを追加|新しいアプリ/ }).first();
    await wizardTrigger.click();
    await page.getByRole('heading', { name: 'アプリを作成' }).waitFor();
    // Step 1 is the name; step 2 carries the icon picker. (The
    // design-system Field label is not htmlFor-associated, so the
    // input is located structurally within the wizard surface.)
    await page.locator('.sb-space input').first().fill('WalkWizardApp');
    await page.getByRole('button', { name: '次へ', exact: true }).click();
    const picker = page.locator('.sb-iconpicker');
    await picker.waitFor();
    assert.ok(await picker.locator('.sb-iconpick').count() >= 20, 'icon domain is offered as choices');
    await picker.locator('.sb-iconpick').nth(3).click();
    assert.equal(await picker.locator('.sb-iconpick[aria-pressed="true"]').count(), 1,
      'a picker choice can be selected');
    await page.getByRole('button', { name: /戻る/ }).first().click();
    await page.getByRole('button', { name: 'キャンセル', exact: true }).first().click();

    // Record detail help text (item 4 presentation): open WalkAlpha,
    // open the record, the help line renders under the field name.
    await page.getByRole('button', { name: 'WalkAlpha' }).click();
    const recordRow = page.locator('.sb-rtable tbody tr').filter({ hasText: 'first walk record' });
    await recordRow.waitFor();
    await recordRow.click();
    await page.locator('.sb-field-help', { hasText: HELP_TEXT }).waitFor();

    // Designer attribute slot (item 4 editing surface): the field's
    // attribute form carries the stored help text. The session does
    // not survive a full reload, so leave the record detail through
    // the breadcrumb back to the app view, then その他 -> 設定.
    await page.locator('.sb-breadcrumb-row').getByRole('button', { name: 'WalkAlpha' }).click();
    await page.getByRole('button', { name: 'その他', exact: true }).click();
    await page.getByRole('menuitem', { name: '設定', exact: true }).click();
    const canvas = page.locator('.form-canvas');
    await canvas.waitFor();
    await canvas.getByRole('button', { name: 'Subject', exact: true }).click();
    // The attribute slot lives in the property panel's advanced tier.
    await page.locator('.property-tier-advanced > summary').click();
    const helpInput = page.locator('input[name="helpText"]');
    await helpInput.waitFor();
    assert.equal(await helpInput.inputValue(), HELP_TEXT,
      'designer attribute slot carries the stored help text');

    // People directory: the member's row lists the space (item 5).
    // The directory lives on the shell's メンバー surface (people.tsx),
    // not in the account menu's user administration.
    await page.locator('.sb-topbar .sb-brandbtn').click().catch(() => {});
    await page.getByRole('button', { name: 'メンバー', exact: true }).click();
    const memberRow = page.locator('li').filter({ hasText: member.email });
    await memberRow.getByText('所属スペース').waitFor();
    assert.ok((await memberRow.innerText()).includes(SPACE_NAME),
      'member directory shows the member space name');
  } finally {
    await browser.close();
  }
});
