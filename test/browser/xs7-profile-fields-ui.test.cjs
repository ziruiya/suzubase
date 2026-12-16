 'use strict';
// X-S7 browser surface: the administrator definition panel in the
// Directory, the member profile rendering on the People page
// (PRIVATE visible to the owner only, self-edit switch honoured in
// the UI), and the definition surface being absent for non-admins.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { expectRequest, login, provision, request } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5130';

async function loginUi(page, member) {
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(member.email);
  await page.getByLabel('パスワード').fill(member.password);
  await page.getByRole('button', { name: 'ログイン' }).click();
  await page.getByRole('button', { name: /通知/ }).first().waitFor({ timeout: 30000 });
}

test('XS7-UI profile fields: admin panel, owner view/edit, peer privacy, non-admin surface absence', { timeout: 240000 }, async () => {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const memberB = await provision({ tenantId: admin.tenantId });
  const memberC = await provision({ tenantId: admin.tenantId });
  await request('/tenant/users/' + memberB.userId, { method: 'PATCH', token: adminToken, body: { displayName: 'Xs7 Bee' } });
  await request('/tenant/users/' + memberC.userId, { method: 'PATCH', token: adminToken, body: { displayName: 'Xs7 Cee' } });

  const create = (body) => expectRequest(201, '/tenant/profile-fields', { method: 'POST', token: adminToken, body });
  const hobby = await create({ code: 'ui_hobby', name: 'Ui Hobby', type: 'SINGLE_LINE_TEXT' });
  const secret = await create({ code: 'ui_secret', name: 'Ui Secret', type: 'SINGLE_LINE_TEXT', visibility: 'PRIVATE' });
  const locked = await create({ code: 'ui_locked', name: 'Ui Locked', type: 'SINGLE_LINE_TEXT', userEditable: false });
  const put = (fieldId, value) => expectRequest(200, '/users/' + memberB.userId + '/custom-fields/' + fieldId,
    { method: 'PUT', token: adminToken, body: { value } });
  await put(hobby.id, 'camera');
  await put(secret.id, 'my-secret');
  await put(locked.id, 'admin-only');

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    // --- administrator: definition panel lists the fields, creates one
    const contextA = await browser.newContext();
    const pageA = await contextA.newPage();
    await loginUi(pageA, admin);
    await pageA.getByRole('button', { name: 'アカウントメニュー' }).click();
    await pageA.getByRole('button', { name: 'ユーザー・組織' }).click();
    await pageA.getByRole('button', { name: 'プロフィール項目' }).click();
    await pageA.getByText('Ui Hobby (ui_hobby)').waitFor({ timeout: 15000 });
    await pageA.getByText('Ui Secret (ui_secret)').waitFor();
    const panel = pageA.locator('form', { hasText: 'コード' }).first();
    await panel.getByLabel(/コード/).fill('ui_extra');
    await panel.locator('input[name="name"]').fill('Ui Extra');
    await pageA.getByRole('button', { name: '項目を追加' }).click();
    await pageA.getByText('Ui Extra (ui_extra)').waitFor({ timeout: 15000 });
    await contextA.close();

    // --- owner: sees all values, edits the editable PRIVATE field,
    //     the locked field renders read-only
    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();
    await loginUi(pageB, memberB);
    await pageB.getByRole('button', { name: 'メンバー' }).click();
    const fieldsPanel = pageB.locator('div.panel', { hasText: 'カスタムプロフィール項目' });
    const hobbyRow = fieldsPanel.locator('div.inline', { hasText: 'Ui Hobby' });
    await hobbyRow.waitFor({ timeout: 15000 });
    // Editable values render inside inputs, not text nodes.
    assert.equal(await hobbyRow.locator('input').inputValue(), 'camera');
    const secretRow = fieldsPanel.locator('div.inline', { hasText: 'Ui Secret' });
    assert.equal(await secretRow.locator('input').inputValue(), 'my-secret');
    await fieldsPanel.getByText('admin-only').waitFor();
    await secretRow.locator('input').fill('changed-secret');
    await secretRow.getByRole('button', { name: '保存' }).click();
    await pageB.waitForTimeout(800);
    const lockedRow = fieldsPanel.locator('div.inline', { hasText: 'Ui Locked' });
    assert.equal(await lockedRow.locator('input').count(), 0, 'locked field must render without an editor');
    const after = await expectRequest(200, '/users/' + memberB.userId + '/custom-fields', { token: adminToken });
    assert.equal(after.fields.find((entry) => entry.fieldId === secret.id).value, 'changed-secret');
    await contextB.close();

    // --- peer: PUBLIC visible, PRIVATE absent entirely, no Directory
    const contextC = await browser.newContext();
    const pageC = await contextC.newPage();
    await loginUi(pageC, memberC);
    assert.equal(await pageC.getByRole('button', { name: 'ユーザー・組織' }).count(), 0,
      'non-administrator must not see the Directory entry');
    await pageC.getByRole('button', { name: 'メンバー' }).click();
    await pageC.getByRole('button', { name: /Xs7 Bee/ }).click();
    const peerPanel = pageC.locator('div.panel', { hasText: 'カスタムプロフィール項目' });
    await peerPanel.getByText('camera').waitFor({ timeout: 15000 });
    assert.equal(await peerPanel.getByText('Ui Secret').count(), 0, 'PRIVATE field name must not render for a peer');
    assert.equal(await pageC.getByText('changed-secret').count(), 0, 'PRIVATE value must not render for a peer');
    await contextC.close();
  } finally {
    await browser.close();
  }
});
