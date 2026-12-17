'use strict';
// Batch 2 fix, segment 4 (NB-G03) browser evidence: the test-run view marks
// every formal rule it does not simulate with a visible badge (⚠ 未検証),
// distinct from what it did verify (✓ 検証済み) — per form field, per shadow
// record and per app-level rule. Counter-example: a value the formal create
// refuses (maxLength) is shown as 未検証, never as 検証済み.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { createApp, expectRequest, login, provision, publish, request } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

async function openTestrun(page, identity) {
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.getByRole('button', { name: 'アカウントメニュー' }).waitFor();
  await page.locator('.sb-approw').filter({ hasText: /Orders/ }).click();
  await page.getByRole('button', { name: 'その他', exact: true }).click();
  await page.getByRole('menuitem', { name: '設定', exact: true }).click();
  await page.locator('.form-canvas').waitFor();
  await page.getByRole('button', { name: '試してみる', exact: true }).click();
  await page.getByText('これは試し用です').waitFor();
}

test('B2-NBG03 UI: visible verified / unverified badges on fields, shadow records and app rules', { timeout: 180000 }, async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'b2nbg03-ui');
  const base = '/apps/' + app.id;
  const field = (body) => expectRequest(201, base + '/fields', { token, method: 'POST', body });
  const plain = await field({ code: 'plain', name: 'Plain', type: 'text' });
  const memo = await field({ code: 'memo', name: 'Memo', type: 'text', attributes: { maxLength: 3 } });
  await publish(token, app.id);
  // Ground truth: the formal create refuses the counter-example value.
  const formal = await request(base + '/records', { token, method: 'POST', body: { data: { [memo.fieldId]: 'abcdef' } } });
  assert.equal(formal.status, 400, JSON.stringify(formal.body));

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(15000);
    await openTestrun(page, owner);

    // Field marks: the decidable field is 検証済み, the maxLength field 未検証.
    const plainBadge = page.locator(`[data-testid="testrun-field-coverage"][data-field-id="${plain.fieldId}"]`);
    const memoBadge = page.locator(`[data-testid="testrun-field-coverage"][data-field-id="${memo.fieldId}"]`);
    await plainBadge.waitFor();
    assert.equal(await plainBadge.getAttribute('data-verification'), 'verified');
    assert.equal((await plainBadge.innerText()).trim(), '✓ 検証済み');
    assert.equal(await memoBadge.getAttribute('data-verification'), 'unverified');
    assert.equal((await memoBadge.innerText()).trim(), '⚠ 未検証');
    assert.ok((await memoBadge.getAttribute('title')).includes('文字数の最小・最大'));
    // The mark sits next to the field it describes.
    assert.ok((await page.locator(`[data-testrun-field="${memo.fieldId}"]`).innerText()).includes('Memo'));
    // The two badges are visually distinct (not wording only).
    const colour = (locator) => locator.evaluate((node) => getComputedStyle(node).backgroundColor);
    assert.notEqual(await colour(plainBadge), await colour(memoBadge));

    // App-level rule that is never simulated: access control.
    const appRule = page.locator('[data-app-rule="access-control"] [data-testid="testrun-app-rule"]');
    await appRule.waitFor();
    assert.equal(await appRule.getAttribute('data-verification'), 'unverified');

    // Counter-example record: formally refused value → 未検証, not 検証済み.
    await page.locator(`[data-testrun-field="${memo.fieldId}"] input`).fill('abcdef');
    await page.getByRole('button', { name: '試し用の記録として保存する' }).click();
    await page.getByText(/^abcdef/).first().waitFor();
    // Control record: only a simulated rule applies → 検証済み.
    await page.locator(`[data-testrun-field="${plain.fieldId}"] input`).fill('okvalue');
    await page.getByRole('button', { name: '試し用の記録として保存する' }).click();
    await page.getByText(/^okvalue/).first().waitFor();

    const recordBadge = (text) => page.locator('li', { hasText: text })
      .locator('[data-testid="testrun-record-verification"]');
    assert.equal(await recordBadge('abcdef').getAttribute('data-verification'), 'unverified');
    assert.equal((await recordBadge('abcdef').innerText()).trim(), '⚠ 未検証');
    assert.ok((await page.locator('li', { hasText: 'abcdef' }).innerText()).includes('正式な保存で通るかは未検証'));
    assert.equal(await recordBadge('okvalue').getAttribute('data-verification'), 'verified');
    assert.equal((await recordBadge('okvalue').innerText()).trim(), '✓ 検証済み');
    await page.screenshot({ path: '/tmp/b2fix-nbg03-testrun.png', fullPage: true });
  } finally {
    await browser.close();
  }

  // API read-back agrees with the UI marks; no formal record was written.
  const session = await expectRequest(200, base + '/testrun/session', { token });
  const states = new Map(session.records.map(({ data, verification }) => [Object.values(data).join(''), verification.state]));
  assert.equal(states.get('abcdef'), 'indeterminate');
  assert.equal(states.get('okvalue'), 'simulated');
  const formalAfter = await expectRequest(200, base + '/records', { token });
  assert.equal((formalAfter.items ?? formalAfter).length ?? 0, 0);
});
