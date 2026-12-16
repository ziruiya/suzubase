'use strict';
// B2-G X-W6 browser evidence: the push subscription switch in the
// notification preferences panel (default off, explicit opt-in),
// end-to-end subscribe/unsubscribe against the real API, and the
// /#notice= deep link landing on the notification center.
// The browser's PushManager is stubbed with a REAL subscription shape
// (real P-256 key pair + auth secret, fake push-service endpoint): a
// headless test browser has no live push service to subscribe against,
// so the browser half proves the UI + API contract; the delivery half
// (fan-out, encryption, VAPID) is proven in
// packages/db/test/b2g-seg3-web-push.test.cjs. Final verification on a
// real device is a separate gate (see the review package).
const assert = require('node:assert/strict');
const { createECDH, randomBytes, randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { createRequire } = require('node:module');
const { Client } = createRequire(require.resolve('../../packages/db/package.json'))('pg');
const { provision } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:15173';
const endpoint = 'https://push.example.test/sub/browser-probe';

async function subscriptionCount(tenantId) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query(
      'SELECT count(*)::int AS n FROM push_subscriptions WHERE tenant_id = $1 AND endpoint = $2', [tenantId, endpoint]);
    return rows[0].n;
  } finally { await client.end(); }
}

test('B2G-W6 push switch: explicit opt-in subscribes, opt-out removes, deep link opens the center', { timeout: 120000 }, async () => {
  const owner = await provision({ isAdmin: true });
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const keys = {
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  };
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const context = await browser.newContext();
    await context.grantPermissions(['notifications'], { origin });
    const page = await context.newPage();
    await page.addInitScript(({ endpoint: ep, keys: k }) => {
      const state = { subscribed: false };
      const subscription = {
        endpoint: ep,
        toJSON: () => ({ endpoint: ep, expirationTime: null, keys: k }),
        unsubscribe: async () => { state.subscribed = false; return true; },
      };
      const registration = {
        pushManager: {
          subscribe: async () => { state.subscribed = true; return subscription; },
          getSubscription: async () => (state.subscribed ? subscription : null),
        },
        showNotification: () => Promise.resolve(),
      };
      Object.defineProperty(navigator, 'serviceWorker', {
        value: {
          register: async () => registration,
          getRegistration: async () => registration,
          ready: Promise.resolve(registration),
        },
      });
    }, { endpoint, keys });

    await page.goto(origin);
    await page.getByLabel('メールアドレス').fill(owner.email);
    await page.getByLabel('パスワード').fill(owner.password);
    await page.getByRole('button', { name: 'ログイン' }).click();
    await page.getByRole('button', { name: 'アカウントメニュー' }).waitFor();

    // Open the notification center. A cold dev-server first paint can
    // swallow the first click (handler not yet attached), so retry the
    // click while the center is not visible — never toggle it shut.
    const center = page.locator('section[aria-label="通知"]');
    for (let attempt = 0; attempt < 4 && !(await center.isVisible().catch(() => false)); attempt++) {
      await page.getByRole('button', { name: /通知/ }).first().click();
      await page.waitForTimeout(2500);
    }
    await center.waitFor();
    // Default OFF: the enable action is offered, nothing is subscribed.
    // The bell can land on the portal summary widget (no preferences);
    // if the push fieldset is not there, open the full center instead.
    const enable = center.getByRole('button', { name: 'プッシュ通知を有効にする' });
    try {
      await enable.waitFor({ timeout: 15000 });
    } catch {
      await page.getByRole('button', { name: '通知センターを開く' }).click();
      await enable.waitFor({ timeout: 15000 });
    }
    assert.equal(await subscriptionCount(owner.tenantId), 0);

    await enable.click();
    await center.getByRole('button', { name: 'プッシュ通知を無効にする' }).waitFor();
    assert.equal(await subscriptionCount(owner.tenantId), 1, 'the subscription reached the server');

    await center.getByRole('button', { name: 'プッシュ通知を無効にする' }).click();
    await center.getByRole('button', { name: 'プッシュ通知を有効にする' }).waitFor();
    assert.equal(await subscriptionCount(owner.tenantId), 0, 'opt-out removes the server subscription');

    // Deep link: a fresh page at /#notice=<id> lands on the center
    // once the session exists.
    const page2 = await context.newPage();
    await page2.addInitScript(() => {
      Object.defineProperty(navigator, 'serviceWorker', {
        value: { register: async () => { throw new Error('no sw in deep-link probe'); }, getRegistration: async () => undefined },
      });
    });
    // The web session lives in page memory (no storage/cookie restore),
    // so the deep-link page signs in with the hash already in place:
    // the center must open by itself once the session exists.
    await page2.goto(origin + '/#notice=' + randomUUID());
    await page2.getByLabel('メールアドレス').fill(owner.email);
    await page2.getByLabel('パスワード').fill(owner.password);
    await page2.getByRole('button', { name: 'ログイン' }).click();
    await page2.locator('section[aria-label="通知"]').waitFor({ timeout: 20000 });
  } finally {
    await browser.close();
  }
});
