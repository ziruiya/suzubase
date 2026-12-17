'use strict';
// J1 browser smoke (brief 8 C6 + designer chain): the designer panel
// creates a variant, and after publish a matched member gets the
// variant form at a tablet viewport -- large choice cards, the count
// stepper and the signature pad all write through the real record
// form. A non-matched member keeps the standard form.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const {
  configureRuntime, createApp, expectRequest, login, provision, publish,
} = require('../../packages/db/test/support.cjs');

configureRuntime();
const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5192';

async function loginUi(page, identity) {
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.getByRole('button', { name: 'アカウントメニュー' }).waitFor();
}

async function openApp(page) {
  await page.locator('.sb-approw').filter({ hasText: /Orders/ }).click();
}

test('J1 browser: designer variant drives the tablet record form (C6)', { timeout: 300000 }, async () => {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const memberA = await provision({ tenantId: admin.tenantId });
  const tokenA = await login(memberA);
  const memberB = await provision({ tenantId: admin.tenantId });
  await login(memberB);
  const app = await createApp(adminToken, 'j1browser');
  const base = '/apps/' + app.id;
  const add = async (body) => expectRequest(201, base + '/fields', { method: 'POST', token: adminToken, body });
  const title = await add({ code: 'title', name: 'Title', type: 'text', required: true });
  const amount = await add({ code: 'amount', name: 'Amount', type: 'number' });
  const choice = await add({
    code: 'choice', name: 'Choice', type: 'radio',
    options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }],
  });
  const docs = await add({ code: 'docs', name: 'Docs', type: 'attachment' });
  const assignee = await add({ code: 'assignee', name: 'Assignee', type: 'user' });
  const all = [title, amount, choice, docs, assignee];
  const subjects = [memberA, memberB].map((member) => ({ kind: 'user', id: member.userId }));
  // The admin keeps field visibility (selector-options is scoped to
  // the caller's visible fields, so the designer needs the grant to
  // offer subject choices).
  const adminSubject = { kind: 'user', id: admin.userId };
  await expectRequest(200, base + '/draft/acl', {
    method: 'PUT', token: adminToken,
    body: {
      app: [
        ...subjects.flatMap((subject) => ['view', 'create', 'edit'].map((action) => ({ action, subject }))),
        { action: 'view', subject: adminSubject },
      ],
      record: subjects.flatMap((subject) => ['view', 'edit'].map((action) => ({ action, subject, conditions: [] }))),
      field: [
        ...subjects.flatMap((subject) => all.flatMap((field) => ['view', 'edit']
          .map((action) => ({ fieldId: field.fieldId, action, subject })))),
        ...all.flatMap((field) => ['view', 'edit']
          .map((action) => ({ fieldId: field.fieldId, action, subject: adminSubject }))),
      ],
    },
  });
  await publish(adminToken, app.id);

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    // --- designer: gate deferred shows the gate-off notice (C7 UI) ---
    const adminContext = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
    const adminPage = await adminContext.newPage();
    adminPage.setDefaultTimeout(15000);
    await loginUi(adminPage, admin);
    await openApp(adminPage);
    await adminPage.getByRole('button', { name: 'その他', exact: true }).click();
    await adminPage.getByRole('menuitem', { name: '設定', exact: true }).click();
    await adminPage.locator('.form-canvas').waitFor();
    await adminPage.getByRole('button', { name: '場面別フォーム' }).click();
    await adminPage.getByText('この機能はテナントで有効化されていません').waitFor();

    // --- enable the gate, build the variant in the panel ---
    await expectRequest(200, '/tenant/feature-gates/j1-form-variants', {
      method: 'PUT', token: adminToken, body: { state: 'available' },
    });
    await adminContext.close();
    const adminContext2 = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
    const adminPage2 = await adminContext2.newPage();
    adminPage2.setDefaultTimeout(15000);
    await loginUi(adminPage2, admin);
    await openApp(adminPage2);
    await adminPage2.getByRole('button', { name: 'その他', exact: true }).click();
    await adminPage2.getByRole('menuitem', { name: '設定', exact: true }).click();
    await adminPage2.locator('.form-canvas').waitFor();
    await adminPage2.getByRole('button', { name: '場面別フォーム' }).click();
    const panel = adminPage2.locator('.variant-panel');
    await panel.getByLabel('フォーム名').fill('現場フォーム');
    for (const fieldName of ['Amount', 'Choice', 'Docs']) {
      await panel.getByRole('checkbox', { name: fieldName }).check();
    }
    await panel.getByLabel('Amount 入力部品').selectOption('count');
    await panel.getByLabel('Amount 刻み幅').fill('5');
    await panel.getByLabel('Choice 入力部品').selectOption('large-choice');
    await panel.getByLabel('Docs 入力部品').selectOption('signature');
    await panel.getByLabel('user', { exact: true }).locator('option').first().waitFor({ state: 'attached', timeout: 30000 });
    await panel.getByLabel('user', { exact: true }).selectOption({ label: memberA.email });
    await panel.getByRole('button', { name: 'フォームを保存' }).click();
    await panel.getByText('場面別フォームを保存しました').waitFor();
    await adminContext2.close();

    await publish(adminToken, app.id);

    // --- member A on a tablet: the variant form end to end (C6) ---
    const tablet = await browser.newContext({ viewport: { width: 768, height: 1024 } });
    const page = await tablet.newPage();
    page.setDefaultTimeout(15000);
    await loginUi(page, memberA);
    await openApp(page);
    await page.getByRole('button', { name: 'レコードを追加' }).click();
    await page.locator('.variant-banner').getByText('現場フォーム').waitFor();
    // Outside fields are absent from the variant form.
    assert.equal(await page.locator('[id="field-' + assignee.fieldId + '"]').count(), 0);
    await page.locator('[id="field-' + title.fieldId + '"]').fill('現場点検');
    const beta = page.locator('.choice-card', { hasText: 'Beta' });
    await beta.click();
    assert.equal(await beta.getAttribute('aria-pressed'), 'true');
    const stepperInput = page.locator('.count-stepper input');
    await page.getByRole('button', { name: '増やす' }).click();
    await page.getByRole('button', { name: '増やす' }).click();
    assert.equal(await stepperInput.inputValue(), '10');
    await page.getByRole('button', { name: '減らす' }).click();
    assert.equal(await stepperInput.inputValue(), '5');
    await page.getByRole('button', { name: '増やす' }).click();
    assert.equal(await stepperInput.inputValue(), '10');
    const canvas = page.locator('.signature-pad canvas');
    const box = await canvas.boundingBox();
    assert.ok(box);
    await page.mouse.move(box.x + 20, box.y + 30);
    await page.mouse.down();
    await page.mouse.move(box.x + 120, box.y + 80, { steps: 10 });
    await page.mouse.move(box.x + 220, box.y + 40, { steps: 10 });
    await page.mouse.up();
    await page.getByRole('button', { name: '署名を保存' }).click();
    await page.getByText('添付ファイル 1').waitFor();
    await page.getByRole('button', { name: '保存する', exact: true }).click();
    await page.getByRole('button', { name: '編集' }).waitFor();

    // The record landed with the variant-written values.
    const records = await expectRequest(200, base + '/records?limit=10', { token: tokenA });
    const created = records.items.find((record) => record.data[title.fieldId] === '現場点検');
    assert.ok(created, 'record created through the variant form');
    assert.equal(created.data[amount.fieldId], '10');
    assert.equal(created.data[choice.fieldId], 'b');
    assert.equal(JSON.parse(created.data[docs.fieldId]).length, 1);
    await tablet.close();

    // --- member B: standard form, no variant chrome ---
    const plain = await browser.newContext({ viewport: { width: 768, height: 1024 } });
    const pageB = await plain.newPage();
    pageB.setDefaultTimeout(15000);
    await loginUi(pageB, memberB);
    await openApp(pageB);
    await pageB.getByRole('button', { name: 'レコードを追加' }).click();
    await pageB.locator('[id="field-' + title.fieldId + '"]').waitFor();
    assert.equal(await pageB.locator('.variant-banner').count(), 0);
    assert.equal(await pageB.locator('input[type="radio"]').count(), 2);
    await plain.close();
  } finally {
    await browser.close();
  }
});
