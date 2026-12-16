// B2 acceptance probe (not a suite test): exercises the new public front
// door against a stack WITH the sample site configured — landing, both
// login variants, the login help surface, the deferred-Turnstile demo
// entry, layout-shift and yellow-area measurements, responsive overflow
// checks. Cleans up the sample designation at the end so the shared test
// database returns to the plain-login state the suites expect.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');
const { chromium } = require('playwright');
const { provision } = require('./packages/db/test/support.cjs');
const dbRequire = createRequire(__dirname + '/packages/db/test/support.cjs');
const { Client } = dbRequire('pg');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5194';
const shots = __dirname + '/exceed-evidence/ui-b2/shots';
require('node:fs').mkdirSync(shots, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) process.exitCode = 1;
}

async function yellowRatio(page) {
  // Pixel count of brand yellow #EFCA42 (distance <= 26) over the shot,
  // the same method as the visual-c selfcheck.
  const shot = await page.screenshot();
  const dataUrl = 'data:image/png;base64,' + shot.toString('base64');
  return page.evaluate(async (url) => {
    const img = new Image();
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = url; });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let hits = 0;
    const total = canvas.width * canvas.height;
    for (let i = 0; i < data.length; i += 4) {
      const dr = data[i] - 0xEF, dg = data[i + 1] - 0xCA, db = data[i + 2] - 0x42;
      if (Math.sqrt(dr * dr + dg * dg + db * db) <= 26) hits += 1;
    }
    return hits / total;
  }, dataUrl);
}

async function noHOverflow(page) {
  return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
}

(async () => {
  const admin = await provision({ isAdmin: true, canCreateApps: true });
  const guestId = randomUUID();
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    await client.query('INSERT INTO users (tenant_id, id, email) VALUES ($1, $2, $3)',
      [admin.tenantId, guestId, `${guestId}@example.test`]);
    await client.query('INSERT INTO tenant_members (tenant_id, user_id) VALUES ($1, $2)',
      [admin.tenantId, guestId]);
    await client.query(
      'INSERT INTO authentication.sample_site (tenant_id, guest_user_id, site_key, enabled) VALUES ($1, $2, $3, true)',
      [admin.tenantId, guestId, 'test-site-key']);
  } finally { await client.end(); }

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(10000);
    // Stub the Turnstile widget script: the API-side siteverify already
    // points at the local stub (success for any token).
    await page.route('https://challenges.cloudflare.com/**', (route) => route.fulfill({
      contentType: 'application/javascript',
      body: 'window.turnstile={render:function(el,opts){el.setAttribute("data-stub-widget","1");setTimeout(function(){opts.callback("good-token")},60);return "stub-1"},reset:function(){},remove:function(){}};',
    }));

    // --- Landing (desktop) ---
    await page.goto(origin);
    await page.getByText('仕事が変わる。', { exact: true }).waitFor();
    check('landing: hero tagline visible', true);
    check('landing: no sample watermark', (await page.locator('.sample-watermark').count()) === 0);
    check('landing: turnstile not rendered before click', (await page.locator('.turnstile').count()) === 0);
    for (const line of ['架空の不動産会社', 'テキスト項目は読み取り専用', '毎日04:00']) {
      check(`landing: demo line "${line}"`, (await page.getByText(line, { exact: false }).count()) >= 1);
    }
    const consultYBefore = await page.locator('#consult').evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
    await page.screenshot({ path: shots + '/landing-desktop.png' });
    const y1 = await yellowRatio(page);
    check('landing: yellow <= 12%', y1 <= 0.12, (y1 * 100).toFixed(3) + '%');
    check('landing: no horizontal overflow @1440', await noHOverflow(page));

    // --- Deferred verification: reveal + layout stability + guest entry ---
    await page.getByRole('button', { name: 'デモを体験する', exact: true }).click();
    await page.locator('.turnstile').waitFor();
    check('demo: turnstile appears after click, inside reserved slot', true);
    const consultYAfter = await page.locator('#consult').evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
    check('demo: no layout shift when widget loads', Math.abs(consultYAfter - consultYBefore) <= 3,
      `consult Y ${consultYBefore} -> ${consultYAfter}`);
    // Token arrives from the stub widget -> sample session -> portal.
    await page.getByRole('button', { name: 'アカウントメニュー' }).waitFor();
    check('demo: guest session entered the shell', true);
    await page.screenshot({ path: shots + '/demo-guest-portal.png' });
    // Guest session: in-session watermark is B7 scope; here we only log out again.
    await page.getByRole('button', { name: 'アカウントメニュー' }).click();
    await page.getByRole('button', { name: 'ログアウト', exact: true }).click();
    await page.getByText('仕事が変わる。', { exact: true }).waitFor();
    check('demo: logout returns to landing', true);

    // --- Login, formal variant ---
    await page.locator('.sb-loginlink').click();
    await page.locator('.sb-logincard').waitFor();
    check('login: formal badge', (await page.getByText('正式環境', { exact: true }).count()) === 1);
    check('login: purpose line', (await page.getByText('ご利用のワークスペースにログインします。', { exact: true }).count()) === 1);
    check('login: no watermark', (await page.locator('.sample-watermark').count()) === 0);
    check('login: help links present',
      (await page.getByRole('link', { name: 'パスワードをお忘れの方', exact: true }).count()) === 1
      && (await page.getByRole('link', { name: 'ログインでお困りの方', exact: true }).count()) === 1);
    await page.screenshot({ path: shots + '/login-desktop.png' });
    const y2 = await yellowRatio(page);
    check('login: yellow <= 2%', y2 <= 0.02, (y2 * 100).toFixed(3) + '%');

    // --- Help surface (P-04) ---
    await page.getByRole('link', { name: 'パスワードをお忘れの方', exact: true }).click();
    await page.getByText('ワークスペースの管理者にリセットを依頼してください', { exact: false }).waitFor();
    check('help: admin-reset guidance shown (no fictitious send form)',
      (await page.locator('input').count()) === 0);
    await page.screenshot({ path: shots + '/login-help.png' });
    await page.getByRole('button', { name: 'ログインに戻る', exact: true }).click();
    await page.locator('.sb-logincard').waitFor();
    check('help: back returns to login', true);

    // --- Back link to landing, then demo-variant login ---
    await page.locator('.sb-backlink').click();
    await page.getByText('仕事が変わる。', { exact: true }).waitFor();
    await page.getByRole('link', { name: 'デモ用ワークスペースの管理者ログイン', exact: true }).click();
    await page.locator('.sb-logincard').waitFor();
    check('login(demo): warning badge', (await page.locator('.sb-envbadge-warn').count()) === 1
      && (await page.getByText('公開デモ', { exact: true }).count()) >= 1);
    check('login(demo): demo purpose line',
      (await page.getByText('公開デモ用ワークスペースにログインします。', { exact: false }).count()) === 1);
    await page.screenshot({ path: shots + '/login-demo-desktop.png' });

    // --- Formal login actually signs in ---
    await page.locator('.sb-backlink').click();
    await page.getByText('仕事が変わる。', { exact: true }).waitFor();
    await page.locator('.sb-hero-cta').getByRole('button', { name: 'ログイン', exact: false }).click();
    await page.locator('.sb-logincard').waitFor();
    await page.getByLabel('メールアドレス').fill(admin.email);
    await page.getByLabel('パスワード', { exact: true }).fill(admin.password);
    await page.locator('.sb-loginform').getByRole('button', { name: 'ログイン', exact: true }).click();
    await page.getByRole('button', { name: 'アカウントメニュー' }).waitFor();
    check('login: formal sign-in reaches the shell', true);
    await page.getByRole('button', { name: 'アカウントメニュー' }).click();
    await page.getByRole('button', { name: 'ログアウト', exact: true }).click();
    // Logout from a formal session returns to the login surface (the
    // pre-B2 adminLogin behaviour); the back link returns to the landing.
    await page.locator('.sb-logincard').waitFor();
    check('login: logout returns to the login surface', true);
    await page.locator('.sb-backlink').click();
    await page.getByText('仕事が変わる。', { exact: true }).waitFor();

    // --- Mobile + responsive widths ---
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await page.getByText('仕事が変わる。', { exact: true }).waitFor();
    await page.screenshot({ path: shots + '/landing-mobile.png' });
    const y3 = await yellowRatio(page);
    check('landing mobile: yellow <= 12%', y3 <= 0.12, (y3 * 100).toFixed(3) + '%');
    check('landing mobile: no horizontal overflow @390', await noHOverflow(page));
    await page.locator('.sb-loginlink').click();
    await page.locator('.sb-logincard').waitFor();
    const cardTop = await page.locator('.sb-logincard').evaluate((el) => el.getBoundingClientRect().top);
    check('login mobile: card starts near the top (no 1/3 blank)', cardTop < 220, `card top ${Math.round(cardTop)}px`);
    await page.screenshot({ path: shots + '/login-mobile.png' });
    for (const width of [320, 430, 768, 1024, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(origin);
      await page.getByText('仕事が変わる。', { exact: true }).waitFor();
      check(`landing: no horizontal overflow @${width}`, await noHOverflow(page));
    }
  } finally {
    await browser.close();
    const cleanup = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
    await cleanup.connect();
    try {
      await cleanup.query('DELETE FROM authentication.sample_site WHERE tenant_id = $1', [admin.tenantId]);
    } finally { await cleanup.end(); }
  }
  const failed = results.filter(({ ok }) => !ok);
  console.log(`\nB2 PROBE: ${results.length - failed.length}/${results.length} PASS`);
  if (failed.length) process.exit(1);
})().catch((error) => { console.error('PROBE ERROR', error); process.exit(1); });
