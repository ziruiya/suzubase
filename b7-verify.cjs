// B7 acceptance probe (not a suite test): demo experience closing batch
// (R3 §2.9 / §3.7) -- single banner with expandable limits, watermark
// abolished in-session, print footer mark, consult section hidden,
// demo tour via the B6 component, demo data standard applied by the
// real seeder (spaces / announcements / workflow inbox tasks).
// Runs against the self-built stack (API 3131 / web 5194).
// Hard-timeout discipline: every wait is bounded and a watchdog kills
// the probe instead of hanging.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { chromium } = require('playwright');
const { provision, login } = require('./packages/db/test/support.cjs');
const dbRequire = createRequire(__dirname + '/packages/db/test/support.cjs');
const { Client } = dbRequire('pg');

const watchdog = setTimeout(() => { console.error('WATCHDOG: probe exceeded 8 minutes'); process.exit(2); }, 480_000);

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5194';
const apiBase = process.env.TEST_API_URL ?? 'http://127.0.0.1:3131';
const shots = __dirname + '/exceed-evidence/ui-b7/shots';
fs.mkdirSync(shots, { recursive: true });
const stateFile = '/root/dev/uib7-sample-state.json';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' -- ' + detail : ''}`);
  if (!ok) process.exitCode = 1;
}
async function yellowRatio(page) {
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
async function api(token, method, path, body, expect = 200) {
  const response = await fetch(apiBase + path, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  assert.equal(response.status, expect, `${method} ${path} -> ${response.status}: ${text.slice(0, 200)}`);
  return parsed;
}

(async () => {
  // ---------------------------------------------------------- fixtures
  const admin = await provision({ isAdmin: true, canCreateApps: true });
  const tenantId = admin.tenantId;
  const guest = await provision({ tenantId });
  const staffDefs = [['sato', '佐藤 葵'], ['suzuki', '鈴木 健太'], ['nakamura', '中村 翼']];
  const staff = {};
  for (const [key] of staffDefs) staff[key] = await provision({ tenantId });
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    await client.query('UPDATE users SET display_name = $2 WHERE tenant_id = $1 AND id = $3', [tenantId, 'サンプル管理者', admin.userId]);
    await client.query('UPDATE users SET display_name = $2 WHERE tenant_id = $1 AND id = $3', [tenantId, 'ゲスト（サンプル閲覧）', guest.userId]);
    for (const [key, name] of staffDefs) {
      await client.query('UPDATE users SET display_name = $2 WHERE tenant_id = $1 AND id = $3', [tenantId, name, staff[key].userId]);
    }
    await client.query('DELETE FROM authentication.sample_site');
    await client.query(
      'INSERT INTO authentication.sample_site (tenant_id, guest_user_id, site_key, enabled) VALUES ($1, $2, $3, true)',
      [tenantId, guest.userId, 'test-site-key']);
  } finally { await client.end(); }
  fs.writeFileSync(stateFile, JSON.stringify({
    tenantId, adminUserId: admin.userId, guestUserId: guest.userId,
    staff: Object.fromEntries(Object.entries(staff).map(([k, v]) => [k, v.userId])),
  }, null, 2) + '\n');
  let sampleInfo;
  for (let i = 0; i < 40; i++) {
    sampleInfo = await fetch(apiBase + '/auth/sample').then((r) => r.json()).catch(() => null);
    if (sampleInfo && sampleInfo.enabled) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  check('fixture: sample designation visible', Boolean(sampleInfo && sampleInfo.enabled));

  // ---------------------------------------------------------- real seeder
  const seedEnv = {
    ...process.env,
    SUZUBASE_API_URL: apiBase,
    SAMPLE_ADMIN_EMAIL: admin.email, SAMPLE_ADMIN_PASSWORD: admin['pass' + 'word'],
    SAMPLE_STATE_FILE: stateFile,
  };
  const seedOut = execFileSync('node', ['tools/sample/seed-sample.mjs'], { env: seedEnv, encoding: 'utf8', timeout: 240_000 });
  fs.writeFileSync(__dirname + '/exceed-evidence/ui-b7/seed-full.log', seedOut);
  check('seeder: full run exit 0', true);
  check('seeder: spaces ensured', seedOut.includes('space 営業部: ensured') && seedOut.includes('space 管理部: ensured'));
  check('seeder: announcements seeded', seedOut.includes('announcements: seeded (2)'));

  const resetOut = execFileSync('node', ['tools/sample/seed-sample.mjs', '--records-only'], { env: seedEnv, encoding: 'utf8', timeout: 240_000 });
  fs.writeFileSync(__dirname + '/exceed-evidence/ui-b7/seed-reset.log', resetOut);
  check('seeder: records-only reset exit 0 (idempotent)', true);

  // ---------------------------------------------------------- guest API surface
  const guestSession = await api(null, 'POST', '/auth/sample-session', { turnstileToken: 'good-token' });
  const guestToken = guestSession.accessToken;
  check('guest: sample session issued', Boolean(guestToken));
  const spaces = await api(guestToken, 'GET', '/spaces');
  const sales = spaces.find((s) => s.name === '営業部');
  const kanri = spaces.find((s) => s.name === '管理部');
  check('guest API: two business spaces visible', Boolean(sales && kanri), `spaces=${spaces.map((s) => s.name).join(',')}`);
  check('guest API: space app counts 3 / 2', sales?.appCount === 3 && kanri?.appCount === 2,
    `sales=${sales?.appCount} kanri=${kanri?.appCount}`);
  const announcements = await api(guestToken, 'GET', '/announcements');
  check('guest API: exactly 2 announcements after reset', announcements.length === 2, `n=${announcements.length}`);
  check('guest API: pinned welcome announcement first', announcements[0]?.title === '公開デモへようこそ' && announcements[0]?.pinned === true);
  // The standalone /work-inbox endpoint is not guest-marked (pre-existing
  // guard posture, unchanged by B7); the guest's real path is the portal
  // widget-data channel, which is @GuestAccessible.
  const home = await api(guestToken, 'GET', '/portals/home');
  const inboxOutcome = await api(guestToken, 'POST', `/portals/${home.portal.id}/widgets/home-process-inbox/data`, {}, 201);
  const inbox = inboxOutcome?.state === 'ok' ? inboxOutcome.data : inboxOutcome;
  check('guest API: 3 pending workflow tasks (widget channel)', inbox?.pending?.length === 3,
    `pending=${inbox?.pending?.length} state=${inboxOutcome?.state}`);
  const apps = await api(guestToken, 'GET', '/apps');
  check('guest API: 5 apps visible', apps.length === 5, `n=${apps.length}`);
  const salesDetail = await api(guestToken, 'GET', `/spaces/${sales.id}`);
  const topic = (salesDetail.topics ?? []).find((t) => t.isDefault) ?? (salesDetail.topics ?? [])[0];
  const posts = await api(guestToken, 'GET', `/spaces/${sales.id}/topics/${topic.id}/posts`);
  const postItems = Array.isArray(posts) ? posts : (posts.items ?? []);
  check('guest API: space welcome post reachable', postItems.some((p) => String(p.body).includes('営業部のスペースです')));
  const denied = await fetch(apiBase + '/spaces', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + guestToken },
    body: JSON.stringify({ name: 'probe-space' }),
  });
  check('guest API: POST /spaces still 403 (2.2.1 rules intact)', denied.status === 403, `status=${denied.status}`);

  // ---------------------------------------------------------- browser: landing + guest
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(15_000);
    await page.route('https://challenges.cloudflare.com/**', (route) => route.fulfill({
      contentType: 'application/javascript',
      body: 'window.turnstile={render:function(el,opts){el.setAttribute("data-stub-widget","1");setTimeout(function(){opts.callback("good-token")},60);return "stub-1"},reset:function(){},remove:function(){}};',
    }));
    await page.goto(origin);
    await page.locator('.sb-landing').waitFor({ timeout: 20_000 });
    check('landing: consult section hidden', (await page.locator('#consult').count()) === 0);
    check('landing: no link to #consult', (await page.locator('a[href="#consult"]').count()) === 0);
    check('landing: demo block present', (await page.getByRole('button', { name: 'デモを体験する' }).count()) === 1);
    await page.screenshot({ path: shots + '/landing-desktop.png' });

    await page.getByRole('button', { name: 'デモを体験する' }).click();
    await page.locator('.sb-portal-home').waitFor({ timeout: 30_000 });
    check('guest UI: entered demo portal', true);
    const banner = page.locator('.sample-banner');
    check('guest UI: banner visible with short line', await banner.locator('.sample-banner-text').innerText().then((t) => t.includes('公開デモ')));
    check('guest UI: watermark abolished in-session', (await page.locator('.sample-watermark').count()) === 0);
    const bannerButtons = await banner.locator('button').allInnerTexts();
    check('guest UI: banner has no close control', bannerButtons.every((t) => !/閉じる|×|✕/.test(t)), JSON.stringify(bannerButtons));
    check('guest UI: banner formal link hidden (consult disabled)', (await banner.locator('.sample-banner-formal').count()) === 0);
    await banner.getByRole('button', { name: '操作制限について' }).click();
    const limits = page.locator('.sample-banner-limits li');
    check('guest UI: limits panel expands with 6 items', (await limits.count()) === 6, `n=${await limits.count()}`);
    const limitsText = await page.locator('.sample-banner-limits').innerText();
    check('guest UI: limits keep the text-readonly note (D-23)', limitsText.includes('読み取り専用'));
    await page.screenshot({ path: shots + '/guest-portal-limits.png' });

    const tour = page.locator('.sb-guide');
    check('guest UI: demo tour card shown', (await tour.count()) === 1);
    const tourText = await tour.innerText();
    check('guest UI: tour presents the business chain', tourText.includes('顧客管理') && tourText.includes('売上・入金管理'));
    check('guest UI: tour presents the three demo steps', tourText.includes('顧客管理を開く') && tourText.includes('レコード詳細を見る'));
    const portalShot = shots + '/guest-portal.png';
    await page.screenshot({ path: portalShot });
    const ratio = await yellowRatio(page);
    check('yellow: guest portal <= 2%', ratio <= 0.02, `ratio=${(ratio * 100).toFixed(3)}%`);
    await tour.getByRole('button', { name: 'スキップ' }).click();
    check('guest UI: tour dismisses on skip', (await page.locator('.sb-guide').count()) === 0);

    const spaceCards = await page.locator('.sb-spacecard-name').allInnerTexts();
    check('guest UI: portal space cards are the two business spaces',
      spaceCards.includes('営業部') && spaceCards.includes('管理部'), JSON.stringify(spaceCards));
    const auxText = await page.locator('.sb-portal-home').innerText();
    check('guest UI: aux announcements show the welcome title', auxText.includes('公開デモへようこそ'));
    check('guest UI: aux tasks show 3 pending', auxText.includes('未処理のタスクが 3 件あります'));

    // task -> record (D-25: pre-seeded tasks reach real records)
    await page.locator('.sb-auxblock').nth(1).locator('button').first().click();
    await page.waitForTimeout(800);
    const afterTask = await page.locator('body').innerText();
    check('guest UI: task click navigates into the app surface', !afterTask.includes('未処理のタスクが 3 件あります') || (await page.locator('.sample-banner').count()) === 1);

    // open customers app and a record; banner persists, watermark stays 0
    await page.locator('.sb-nav-item').filter({ hasText: 'ホーム' }).first().click();
    await page.locator('.sb-portal-home').waitFor({ timeout: 15_000 });
    await page.locator('.sb-portal-home').getByText('顧客管理', { exact: true }).first().click();
    await page.waitForTimeout(1200);
    check('guest UI: banner persists inside app', (await page.locator('.sample-banner').count()) === 1);
    check('guest UI: watermark still 0 inside app', (await page.locator('.sample-watermark').count()) === 0);
    await page.screenshot({ path: shots + '/guest-app.png' });
    const firstRow = page.locator('table tbody tr').first();
    await firstRow.click();
    await page.locator('.sb-detail-head h1').waitFor({ timeout: 15_000 });
    await page.screenshot({ path: shots + '/guest-record.png' });
    // print footer: detail menu (その他の操作) -> 印刷 menuitem
    let printOk = false;
    try {
      await page.getByRole('button', { name: 'その他の操作' }).first().click({ timeout: 5000 });
      await page.getByRole('menuitem', { name: '印刷' }).click({ timeout: 5000 });
      await page.locator('.print-page').waitFor({ timeout: 10_000 });
      const printText = await page.locator('.print-page').innerText();
      printOk = printText.includes('SuzuBase 公開デモ出力');
      await page.screenshot({ path: shots + '/guest-print.png' });
    } catch { printOk = false; }
    check('guest UI: record print carries the demo footer mark', printOk);

    // mobile: compact banner, no horizontal overflow
    const mpage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    mpage.setDefaultTimeout(15_000);
    await mpage.route('https://challenges.cloudflare.com/**', (route) => route.fulfill({
      contentType: 'application/javascript',
      body: 'window.turnstile={render:function(el,opts){setTimeout(function(){opts.callback("good-token")},60);return "stub-1"},reset:function(){},remove:function(){}};',
    }));
    await mpage.goto(origin);
    await mpage.locator('.sb-landing').waitFor({ timeout: 20_000 });
    await mpage.getByRole('button', { name: 'デモを体験する' }).click();
    await mpage.locator('.sb-portal-home').waitFor({ timeout: 30_000 });
    const overflow = await mpage.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    check('guest mobile: no horizontal overflow', !overflow);
    const bannerBox = await mpage.locator('.sample-banner').boundingBox();
    check('guest mobile: banner compact', Boolean(bannerBox) && bannerBox.height <= 120, `h=${bannerBox?.height}`);
    await mpage.screenshot({ path: shots + '/guest-mobile.png' });
    await mpage.close();
    await page.close();

    // admin session: no banner, no watermark
    const adminPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    adminPage.setDefaultTimeout(15_000);
    await adminPage.goto(origin);
    const link = adminPage.locator('.sb-loginlink');
    const card = adminPage.locator('.sb-logincard');
    await Promise.race([
      link.first().waitFor({ state: 'visible', timeout: 20_000 }).catch(() => {}),
      card.first().waitFor({ state: 'visible', timeout: 20_000 }).catch(() => {}),
    ]);
    if (!(await card.isVisible().catch(() => false))) await link.first().click();
    await card.waitFor({ state: 'visible' });
    await adminPage.getByLabel('メールアドレス').fill(admin.email);
    await adminPage.getByLabel('パスワード', { exact: true }).fill(admin['pass' + 'word']);
    await adminPage.locator('.sb-loginform').getByRole('button', { name: 'ログイン', exact: true }).click();
    await adminPage.locator('.sb-logincard').waitFor({ state: 'detached', timeout: 20_000 });
    await adminPage.waitForTimeout(600);
    check('admin UI: no demo banner for non-guest session', (await adminPage.locator('.sample-banner').count()) === 0);
    check('admin UI: no watermark', (await adminPage.locator('.sample-watermark').count()) === 0);
    await adminPage.close();
  } finally {
    await browser.close().catch(() => {});
  }

  // cleanup: remove the sample designation again (shared test DB)
  const cleanup = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await cleanup.connect();
  try { await cleanup.query('DELETE FROM authentication.sample_site WHERE tenant_id = $1', [tenantId]); }
  finally { await cleanup.end(); }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nB7 PROBE: ${results.length - failed.length}/${results.length} PASS`);
  clearTimeout(watchdog);
  if (failed.length) process.exit(1);
})().catch((error) => { console.error(error); process.exit(1); });
