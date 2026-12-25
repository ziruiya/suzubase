'use strict';
// CORE-B8 small fix 4 (W6 field notes): a system notification opened
// from its push deep link (/#notice=<id>) now (a) marks the
// notification read -- the note recorded clicks never setting
// read_at -- and (b) is focused inside the notification center
// instead of the id being dropped on the floor. The API-side list
// behavior for SYSTEM rows (they DO appear, as 'System') is covered
// by gate2-notifications and m01-notifications; this browser test
// proves the landing behavior end to end.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { createRequire } = require('node:module');
const { Client } = createRequire(require.resolve('../../packages/db/package.json'))('pg');
const { provision } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5174';

async function sql(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

test('B8 notice deep link: SYSTEM notification is focused in the center and marked read', { timeout: 120000 }, async () => {
  const owner = await provision({ isAdmin: true });
  const [row] = await sql(
    `INSERT INTO notifications (tenant_id, user_id, app_id, rule_key, source_type, title, body, email_state,
       source_event_id, dedup_key, event_type)
     VALUES ($1, $2, NULL, 'system:b8-probe', 'SYSTEM', 'B8 deep link probe', 'Probe body', 'skipped',
       gen_random_uuid(), 'b8-probe:' || gen_random_uuid(), 'B8_PROBE') RETURNING id`,
    [owner.tenantId, owner.userId]);
  const noticeId = row.id;

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(origin + '/#notice=' + noticeId);
    await page.getByLabel('メールアドレス').fill(owner.email);
    await page.getByLabel('パスワード').fill(owner.password);
    await page.getByRole('button', { name: 'ログイン' }).click();

    const focused = page.locator('li.sb-notice-focus');
    await focused.waitFor({ state: 'visible', timeout: 30000 });
    assert.ok((await focused.innerText()).includes('B8 deep link probe'),
      'the deep-linked notification is the focused row');

    // The click-through marks the notification read (poll: the POST is
    // best-effort and lands just after the center opens).
    const deadline = Date.now() + 30000;
    let readAt = null;
    while (Date.now() < deadline) {
      const [state] = await sql('SELECT read_at FROM notifications WHERE id = $1', [noticeId]);
      readAt = state?.read_at;
      if (readAt) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.ok(readAt, 'read_at is set after landing from the deep link');
  } finally {
    await browser.close();
  }
});
