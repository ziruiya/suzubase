'use strict';
// J4 browser smoke: the mail sharing surface is reachable from the
// shell header once the gate opens; a seeded thread opens, its body
// renders, and a status change made in the UI persists through the
// API. Data is seeded through the API + direct rows (no mailbox is
// involved at the browser layer; pull itself is covered by the db
// suite with IMAP/SMTP stubs).
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { createRequire } = require('node:module');
const { Client } = createRequire(require.resolve('../../packages/db/package.json'))('pg');
const {
  expectRequest, login, provision, request,
} = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5195';

async function loginUi(page, identity) {
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.getByRole('button', { name: 'アカウントメニュー' }).waitFor();
}

async function sql(query, params = []) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query(query, params);
    return rows;
  } finally { await client.end(); }
}

test('J4 browser: mail surface opens, thread processes, compose is offered', { timeout: 180000 }, async () => {
  const admin = await provision({ isAdmin: true, canCreateApps: true });
  const adminToken = await login(admin);
  // Gate closed: the header has no mail entry.
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  const page = await browser.newPage();
  try {
    await loginUi(page, admin);
    assert.equal(await page.getByRole('button', { name: 'メール共有' }).count(), 0);
    await expectRequest(200, '/tenant/feature-gates/j4-mail-sharing', {
      method: 'PUT', token: adminToken, body: { state: 'available' },
    });
    const application = await expectRequest(201, '/mail/applications', {
      method: 'POST', token: adminToken,
      body: { name: 'ブラウザ共有箱', description: '', customStatuses: [], htmlAllowed: true, attachmentsAllowed: true, keepAttachments: true },
    });
    const [folder] = await sql(
      "SELECT id FROM mail_folders WHERE tenant_id = $1 AND application_id = $2 AND system_key = 'inbox'",
      [admin.tenantId, application.id]);
    const [account] = await sql(
      `INSERT INTO mail_accounts (tenant_id, application_id, address, imap_host, imap_port,
        imap_auth_user, smtp_host, smtp_port, smtp_auth_user, imap_credential_cipher, created_by)
       VALUES ($1, $2, 'support@example.test', '127.0.0.1', 993, 'support@example.test',
        '127.0.0.1', 587, 'support@example.test', 'gcm1.stub', $3) RETURNING id`,
      [admin.tenantId, application.id, admin.userId]);
    const [thread] = await sql(
      `INSERT INTO mail_threads (tenant_id, application_id, account_id, folder_id, subject,
        subject_normalized, status, message_count, first_at, last_at)
       VALUES ($1, $2, $3, $4, 'ブラウザ件名', 'ブラウザ件名', 'unprocessed', 1, now(), now()) RETURNING id`,
      [admin.tenantId, application.id, account.id, folder.id]);
    await sql(
      `INSERT INTO mail_messages (tenant_id, thread_id, account_id, direction, message_id,
        from_addr, to_addrs, subject, body_text, received_at)
       VALUES ($1, $2, $3, 'in', '<browser@test>', '{"address":"alice@example.test"}',
        '[{"address":"support@example.test"}]', 'ブラウザ件名', 'ブラウザ本文です', now())`,
      [admin.tenantId, thread.id, account.id]);

    // Sessions do not survive a reload in this app: log in again,
    // and the shell now offers the mail surface.
    await page.reload();
    await loginUi(page, admin);
    await page.getByRole('button', { name: 'メール共有' }).click();
    await page.getByText('ブラウザ件名').first().waitFor();
    await page.getByRole('button', { name: /ブラウザ件名/ }).first().click();
    await page.getByText('ブラウザ本文です').waitFor();
    // Process the thread from the UI: status -> completed, then save.
    const statusSelect = page.getByLabel('ステータス');
    await statusSelect.selectOption('completed');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByText('保存しました').waitFor();
    const after = await request(`/mail/applications/${application.id}/threads/${thread.id}`, { token: adminToken });
    assert.equal(after.status, 200);
    assert.equal(after.body.status, 'completed');
    // Compose is offered to the administrator (level 15 includes send).
    await page.getByRole('button', { name: '新規作成' }).click();
    await page.getByLabel('宛先').waitFor();
    await page.getByLabel('件名').fill('ブラウザ送信');
    // Back returns to the shell.
    await page.getByRole('button', { name: '戻る' }).click();
    await page.getByRole('button', { name: 'メール共有' }).waitFor();
  } finally {
    await browser.close();
  }
});
