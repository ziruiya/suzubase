'use strict';
// J2 browser smoke: the anonymous public page submits into the
// quarantine inbox, and the app settings tab shows the submission and
// imports it as a record. The Turnstile script is intercepted with a
// stub widget (the API side verifies against the browser-phase
// siteverify stub on 18777, which accepts any token).
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { createRequire } = require('node:module');
const { Client } = createRequire(require.resolve('../../packages/db/package.json'))('pg');
const {
  addField, createApp, expectRequest, login, provision, publish,
} = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5192';

const turnstileStub = `
window.turnstile = (() => {
  const widgets = new Map(); let seq = 0;
  return {
    render(el, opts) { const id = 'w' + (++seq); widgets.set(id, opts);
      setTimeout(() => opts.callback('good-token'), 0); return id; },
    reset(id) { const opts = widgets.get(id);
      if (opts) setTimeout(() => opts.callback('good-token'), 0); },
    remove(id) { widgets.delete(id); },
  };
})();
`;

async function loginUi(page, identity) {
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.getByRole('button', { name: 'アカウントメニュー' }).waitFor();
}

async function submissionStatus(tenantId) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query(
      'SELECT status, imported_record_id FROM public_form_submissions WHERE tenant_id = $1', [tenantId]);
    return rows;
  } finally { await client.end(); }
}

test('J2 browser: anonymous submit lands in the inbox; reviewer imports it', { timeout: 180000 }, async () => {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const app = await createApp(adminToken, 'j2browser');
  const title = await expectRequest(201, `/apps/${app.id}/fields`, {
    method: 'POST', token: adminToken,
    body: { code: 'title', name: 'title', type: 'text', required: true },
  });
  const contact = await addField(adminToken, app.id, 'contact', 'email');
  await publish(adminToken, app.id);
  await expectRequest(200, '/tenant/feature-gates/j2-public-forms', {
    method: 'PUT', token: adminToken, body: { state: 'available' },
  });
  await expectRequest(200, '/tenant/public-forms/settings', {
    method: 'PUT', token: adminToken, body: { enabled: true, allowedAppIds: [app.id] },
  });
  const layout = [title, contact].map((field) => ({
    id: crypto.randomUUID(), cells: [{ fieldId: field.fieldId, width: 12 }],
  }));
  const form = await expectRequest(201, `/apps/${app.id}/public-forms`, {
    method: 'POST', token: adminToken,
    body: {
      name: 'Browser form', title: 'Browser contact', description: 'Say hello',
      completionMessage: 'Thanks!', layout, enabled: true,
      startsAt: null, endsAt: null, maxSubmissions: null,
    },
  });

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    // --- anonymous submitter ---
    const anonContext = await browser.newContext();
    const page = await anonContext.newPage();
    await page.route('https://challenges.cloudflare.com/turnstile/v0/api.js*',
      (route) => route.fulfill({ contentType: 'application/javascript', body: turnstileStub }));
    await page.goto(origin + '/public/forms/' + form.publicToken);
    await page.getByRole('heading', { name: 'Browser contact' }).waitFor();
    const inputs = page.locator('main form input');
    await inputs.nth(0).fill('Browser case');
    await inputs.nth(1).fill('browser@example.jp');
    await page.getByRole('button', { name: '送信', exact: true }).click();
    await page.getByText('Thanks!', { exact: true }).waitFor();
    let rows = await submissionStatus(admin.tenantId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'pending');
    await anonContext.close();

    // --- reviewer in the app settings tab ---
    const adminContext = await browser.newContext();
    const adminPage = await adminContext.newPage();
    await loginUi(adminPage, admin);
    await adminPage.locator('.sb-approw').filter({ hasText: 'Orders' }).click();
    await adminPage.getByRole('button', { name: 'その他', exact: true }).click();
    await adminPage.getByRole('menuitem', { name: '設定', exact: true }).click();
    await adminPage.getByRole('button', { name: '外部公開フォーム', exact: true }).click();
    await adminPage.getByText('隔離受信箱', { exact: true }).waitFor();
    await adminPage.getByRole('button', { name: 'Browser form', exact: true }).click();
    await adminPage.getByText('Browser case', { exact: false }).first().waitFor();
    await adminPage.getByRole('button', { name: 'レコードとして取り込む', exact: true }).click();
    await adminPage.getByText(/レコードを作成しました/).waitFor();
    rows = await submissionStatus(admin.tenantId);
    assert.equal(rows[0].status, 'imported');
    assert.ok(rows[0].imported_record_id);
    await adminContext.close();
  } finally {
    await browser.close();
  }
});
