'use strict';
// CORE-B8 B8-F2: PasswordResetConfirm's "back to login" link reused
// the onDone callback, so merely leaving the confirm surface (without
// resetting anything) landed on the login view carrying the prDone
// success notice ("パスワードを変更しました"). onBack and onDone are
// now split (and both clear the landing token so the login view is
// actually reached): back shows NO success notice; a completed reset
// shows it. The token row is inserted directly (sha256 hash only,
// exactly the stored shape) to keep the test independent of mail.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash, randomBytes } = require('node:crypto');
const { chromium } = require('playwright');
const { createRequire } = require('node:module');
const { Client } = createRequire(require.resolve('../../packages/db/package.json'))('pg');
const { provision } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5174';
const DONE_TEXT = 'パスワードを変更しました';

async function sql(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

async function insertToken(member) {
  const token = 'sbr1_' + randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token, 'ascii').digest('hex');
  await sql(
    `INSERT INTO password_reset_tokens (tenant_id, user_id, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + interval '30 minutes')`,
    [member.tenantId, member.userId, hash]);
  return token;
}

test('B8-F2: leaving the reset confirm shows no success notice; completing it does', { timeout: 120000 }, async () => {
  const member = await provision({ isAdmin: true });
  const token = await insertToken(member);

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    // 1) Land on the confirm surface, then leave via "back to login"
    //    without resetting: the login view must appear and must NOT
    //    claim the password was changed.
    await page.goto(origin + '/#reset-password=' + token);
    await page.getByLabel('新しいパスワード', { exact: true }).waitFor({ state: 'visible', timeout: 30000 });
    await page.getByRole('button', { name: 'ログインに戻る' }).click();
    await page.getByLabel('メールアドレス').waitFor({ state: 'visible', timeout: 30000 });
    assert.ok(!(await page.locator('body').innerText()).includes(DONE_TEXT),
      'no success notice after leaving the confirm surface without a reset');
    const [pending] = await sql(
      'SELECT status FROM password_reset_tokens WHERE tenant_id = $1 AND user_id = $2',
      [member.tenantId, member.userId]);
    assert.equal(pending.status, 'pending', 'the token was not consumed by navigating away');

    // 2) Land again (a fresh page: re-navigating to the same path
    //    with only a new fragment is a same-document navigation and
    //    would not re-read the hash) and actually complete the reset:
    //    the login view now DOES carry the success notice.
    const page2 = await context.newPage();
    await page2.goto(origin + '/#reset-password=' + token);
    await page2.getByLabel('新しいパスワード', { exact: true }).fill('Reset!Passw0rd9');
    await page2.getByLabel('新しいパスワード（確認）').fill('Reset!Passw0rd9');
    await page2.getByRole('button', { name: 'パスワードを設定' }).click();
    await page2.getByLabel('メールアドレス').waitFor({ state: 'visible', timeout: 30000 });
    assert.ok((await page2.locator('body').innerText()).includes(DONE_TEXT),
      'success notice shown after a completed reset');
    const [used] = await sql(
      'SELECT status FROM password_reset_tokens WHERE tenant_id = $1 AND user_id = $2',
      [member.tenantId, member.userId]);
    assert.equal(used.status, 'used', 'the token was consumed by the completed reset');
  } finally {
    await browser.close();
  }
});
