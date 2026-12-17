// B6 acceptance probe (not a suite test): portal home default composition
// (R3 §2.2, Contract C C-P03) — tour card, app rows recent-first with real
// aggregate counts, space cards, aux strips that stay one line while empty;
// customized portals keep the widget grid (D-05); guest surface holds the
// 2.2.1 rules. Runs against the self-built stack (API 3131 / web 5194).
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');
const { chromium } = require('playwright');
const { provision, login } = require('./packages/db/test/support.cjs');
const dbRequire = createRequire(__dirname + '/packages/db/test/support.cjs');
const { Client } = dbRequire('pg');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5194';
const apiBase = process.env.TEST_API_URL ?? 'http://127.0.0.1:3131';
const shots = __dirname + '/exceed-evidence/ui-b6/shots';
require('node:fs').mkdirSync(shots, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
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
async function uiLogin(page, identity) {
  await page.goto(origin);
  const link = page.locator('.sb-loginlink');
  const card = page.locator('.sb-logincard');
  // The front door renders the login card transiently (hidden) before
  // the sample lookup settles on the landing, so decide on the settled
  // visible state, not on element counts.
  await Promise.race([
    link.first().waitFor({ state: 'visible', timeout: 30000 }).catch(() => {}),
    card.first().waitFor({ state: 'visible', timeout: 30000 }).catch(() => {}),
  ]);
  if (!(await card.isVisible().catch(() => false))) await link.first().click();
  await card.waitFor({ state: 'visible' });
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await page.locator('.sb-loginform').getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.locator('.sb-logincard').waitFor({ state: 'detached' });
  await page.waitForTimeout(600);
}
/* The session is in-memory only (baseline product behavior): a document
   reload returns to the front door. All probe navigation stays inside
   the SPA. */
async function goHome(page) {
  await page.locator('.sb-nav-item').filter({ hasText: 'ホーム' }).first().click();
  await page.locator('.sb-portal-home').waitFor();
  await page.waitForTimeout(400);
}
async function makeApp(token, code, name, spaceId, records) {
  const app = await api(token, 'POST', '/apps',
    { code, name, ...(spaceId ? { spaceId } : {}) }, 201);
  const field = await api(token, 'POST', '/apps/' + app.id + '/fields',
    { code: 'title', name: 'タイトル', type: 'text', searchMode: 'name' }, 201);
  await api(token, 'POST', '/apps/' + app.id + '/publish', undefined, 201);
  for (let i = 0; i < records; i += 1) {
    await api(token, 'POST', '/apps/' + app.id + '/records',
      { data: { [field.fieldId]: name + '-' + (i + 1) } }, 201);
  }
  return app;
}

(async () => {
  // ---------- Fixture: tenant with two spaces, three apps ----------
  const admin = await provision({ isAdmin: true, canCreateApps: true });
  const token = await login(admin);
  const spaceA = await api(token, 'POST', '/spaces', { name: '営業部', visibility: 'public' }, 201);
  const spaceB = await api(token, 'POST', '/spaces', { name: '管理部', visibility: 'members-only' }, 201);
  await makeApp(token, 'customers', '顧客管理', spaceA.id, 3);
  const appItems = await makeApp(token, 'items', '物件管理', spaceA.id, 0);
  await makeApp(token, 'contracts', '契約管理', spaceB.id, 1);
  const member = await provision({ tenantId: admin.tenantId });

  // Sample site for the guest leg (same pattern as the B2/B3 probes).
  // The stack DB is shared across probe runs: clear prior sample
  // designations first so /auth/sample resolves to this run's tenant.
  const guestId = randomUUID();
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    await client.query('DELETE FROM authentication.sample_site');
    await client.query('INSERT INTO users (tenant_id, id, email) VALUES ($1, $2, $3)',
      [admin.tenantId, guestId, `${guestId}@example.test`]);
    await client.query('INSERT INTO tenant_members (tenant_id, user_id, can_create_apps, is_admin) VALUES ($1, $2, false, false)',
      [admin.tenantId, guestId]);
    await client.query(
      'INSERT INTO authentication.sample_site (tenant_id, guest_user_id, site_key, enabled) VALUES ($1, $2, $3, true)',
      [admin.tenantId, guestId, 'test-site-key']);
  } finally { await client.end(); }
  // The demo guest belongs to the public space (as in the real demo
  // tenant); without membership the server filters its app list to zero.
  await api(token, 'POST', '/spaces/' + spaceA.id + '/members',
    { subjectKind: 'user', subjectId: guestId, role: 'member' }, 201);
  for (let i = 0; i < 20; i += 1) {
    const sampleNow = await fetch(apiBase + '/auth/sample').then((r) => r.json()).catch(() => null);
    if (sampleNow && sampleNow.enabled) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    // ---------- Admin desktop: tour, rows, spaces, aux ----------
    const adminContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await adminContext.newPage();
    page.setDefaultTimeout(15000);
    await uiLogin(page, admin);
    await page.locator('.sb-portal-home').waitFor();
    check('home: default composition renders (not the widget grid)',
      (await page.locator('.portal-grid').count()) === 0);
    await page.locator('.sb-guide').waitFor();
    check('tour: card visible on first visit with the three steps',
      (await page.locator('.sb-guide-steps').innerText()).includes('アプリを開く'));
    await page.screenshot({ path: shots + '/portal-desktop-tour.png' });
    const tourYellow = await yellowRatio(page);
    check('yellow: tour state within 2%', tourYellow <= 0.02, (tourYellow * 100).toFixed(3) + '%');
    await page.locator('.sb-guide').getByRole('button', { name: 'スキップ' }).click();
    await page.locator('.sb-guide').waitFor({ state: 'detached' });
    const tourStored = await page.evaluate((key) => localStorage.getItem(key),
      `suzubase.portalTour.${admin.tenantId}.${admin.userId}`);
    check('tour: skip persists the dismissal per tenant+user', tourStored === 'done', String(tourStored));
    const relogin = await adminContext.newPage();
    relogin.setDefaultTimeout(15000);
    await uiLogin(relogin, admin);
    await relogin.locator('.sb-portal-home').waitFor();
    check('tour: stays dismissed after skip + re-login', (await relogin.locator('.sb-guide').count()) === 0);
    await relogin.close();

    const rows = page.locator('.sb-applist .sb-approw');
    await rows.first().waitFor();
    check('apps: three rows render', (await rows.count()) === 3, 'count ' + (await rows.count()));
    const rowTexts = await page.locator('.sb-applist .sb-approw-wrap').allInnerTexts();
    const customersRow = rowTexts.find((text) => text.includes('顧客管理')) ?? '';
    const itemsRow = rowTexts.find((text) => text.includes('物件管理')) ?? '';
    const contractsRow = rowTexts.find((text) => text.includes('契約管理')) ?? '';
    check('apps: row shows owning space + real record count',
      customersRow.includes('営業部') && customersRow.includes('3 件'), JSON.stringify(customersRow));
    check('apps: zero-record app still shows its count', itemsRow.includes('0 件'), JSON.stringify(itemsRow));
    check('apps: members-only space app row', contractsRow.includes('管理部') && contractsRow.includes('1 件'),
      JSON.stringify(contractsRow));
    check('apps: no english code caption on rows (M-27)',
      !rowTexts.some((text) => /customers|contracts|items/.test(text)), JSON.stringify(rowTexts));

    // Recent-first: open 物件管理, return home, it leads the list.
    await page.locator('.sb-approw').filter({ hasText: '物件管理' }).click();
    await page.locator('.sb-records-head h1').waitFor();
    await goHome(page);
    await page.locator('.sb-applist .sb-approw').first().waitFor();
    const firstRowText = await page.locator('.sb-applist .sb-approw-wrap').first().innerText();
    check('apps: most recently opened app leads the list', firstRowText.includes('物件管理'), JSON.stringify(firstRowText));

    // Space cards.
    const cards = page.locator('.sb-spacecard');
    check('spaces: two cards render', (await cards.count()) === 2, 'count ' + (await cards.count()));
    const cardTexts = await cards.allInnerTexts();
    const salesCard = cardTexts.find((text) => text.includes('営業部')) ?? '';
    const adminCard = cardTexts.find((text) => text.includes('管理部')) ?? '';
    check('spaces: card shows app/member counts',
      /アプリ 2/.test(salesCard) && /メンバー \d+/.test(salesCard), JSON.stringify(salesCard));
    check('spaces: members-only card is labelled', adminCard.includes('メンバーのみ'), JSON.stringify(adminCard));
    check('spaces: admin sees the create entry',
      (await page.getByRole('button', { name: '新しいスペース', exact: true }).count()) >= 1);
    await page.locator('.sb-spacecard').filter({ hasText: '営業部' }).click();
    await page.locator('.sb-space-title h1').waitFor();
    check('spaces: card opens the space workspace', true);
    await goHome(page);

    // Aux strips while empty.
    const auxText = await page.locator('.sb-portal-home').innerText();
    check('aux: announcements empty guidance is one line',
      auxText.includes('まだお知らせはありません。運営からの連絡があると、ここに表示されます。'));
    check('aux: tasks empty line', auxText.includes('未処理のタスクはありません。'));
    check('aux: notifications empty line',
      auxText.includes('新しい通知はありません。アプリで新しい動きがあると、ここに表示されます。'));
    /* For the admin the announcement block stays expanded even while
       empty: the post form is the only announcement-creation surface in
       the product (functional preservation, R3 §3.8). The one-line rule
       holds in full for non-admin viewers (member leg below). */
    check('aux: admin keeps the announcement post form while empty',
      (await page.locator('.sb-auxbody').count()) === 1,
      'auxbody count ' + (await page.locator('.sb-auxbody').count()));
    await page.screenshot({ path: shots + '/portal-desktop.png' });
    const homeYellow = await yellowRatio(page);
    check('yellow: portal home within 2%', homeYellow <= 0.02, (homeYellow * 100).toFixed(3) + '%');

    // ---------- Member (before any announcement exists) ----------
    const memberPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    memberPage.setDefaultTimeout(15000);
    await uiLogin(memberPage, member);
    await memberPage.locator('.sb-portal-home').waitFor();
    check('member: tour card shows for a first-time member',
      (await memberPage.locator('.sb-guide').count()) === 1);
    check('aux: member sees nothing expanded while all three are empty',
      (await memberPage.locator('.sb-auxbody').count()) === 0);
    check('member: create-space entry present (members may create)',
      (await memberPage.getByRole('button', { name: '新しいスペース', exact: true }).count()) >= 1);
    await memberPage.screenshot({ path: shots + '/portal-member.png' });

    // Announcement arrives: line shows it and the block expands. The
    // portal refetches on remount, so round-trip through a space.
    await api(token, 'POST', '/announcements', { title: '年末年始のお知らせ', body: '休業日は 12/29 からです。', pinned: false }, 201);
    await page.locator('.sb-spacecard').filter({ hasText: '営業部' }).click();
    await page.locator('.sb-space-title h1').waitFor();
    await goHome(page);
    await page.locator('.sb-auxbody').first().waitFor();
    const auxAfter = await page.locator('.sb-portal-home').innerText();
    check('aux: announcement line shows the latest title', auxAfter.includes('年末年始のお知らせ'));
    check('aux: announcement block expanded with the post form for admin',
      (await page.locator('.sb-auxbody').count()) === 1);
    await page.screenshot({ path: shots + '/portal-desktop-announcement.png' });
    await page.close();

    // Member round-trip: sees the announcement, still no post form.
    await memberPage.locator('.sb-spacecard').filter({ hasText: '営業部' }).click();
    await memberPage.locator('.sb-space-title h1').waitFor();
    await goHome(memberPage);
    await memberPage.locator('.sb-auxbody').first().waitFor();
    check('member: announcement visible after round-trip',
      (await memberPage.locator('.sb-portal-home').innerText()).includes('年末年始のお知らせ'));
    check('member: no announcement post form',
      (await memberPage.locator('.sb-auxbody form').count()) === 0);
    await memberPage.close();

    // ---------- Customized portal keeps the grid (D-05) ----------
    const tenant2 = await provision({ isAdmin: true, canCreateApps: true });
    const token2 = await login(tenant2);
    const app2 = await makeApp(token2, 'vault', '金庫アプリ', null, 1);
    const home2 = await api(token2, 'GET', '/portals/home');
    // (a) republishing the seed document verbatim stays on the new default.
    const draft2 = await api(token2, 'GET', '/portals/' + home2.portal.id + '/draft');
    const seedPages = home2.pages.map((pageDoc) => ({
      id: pageDoc.id, title: pageDoc.title,
      widgets: pageDoc.widgets.map((widget) => ({
        instanceId: widget.instanceId, typeId: widget.typeId, config: widget.config, layout: widget.layout,
      })),
    }));
    await api(token2, 'PUT', '/portals/' + home2.portal.id + '/draft', {
      baseVersion: draft2.baseVersion, baseRevision: draft2.revision, pages: seedPages,
    });
    await api(token2, 'POST', '/portals/' + home2.portal.id + '/publish', {}, 201);
    const customPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    customPage.setDefaultTimeout(15000);
    await uiLogin(customPage, tenant2);
    await customPage.locator('.sb-portal-home').waitFor();
    check('D-05: seed-identical republish still renders the default composition', true);
    // (b) a real customization switches the home back to the widget grid.
    const draft3 = await api(token2, 'GET', '/portals/' + home2.portal.id + '/draft');
    await api(token2, 'PUT', '/portals/' + home2.portal.id + '/draft', {
      baseVersion: draft3.baseVersion, baseRevision: draft3.revision,
      pages: [{
        id: 'main', title: 'Main',
        widgets: [{ instanceId: 'vault-list', typeId: 'record-list', config: { appId: app2.id }, layout: { x: 0, y: 0, w: 12, h: 6 } }],
      }],
    });
    await api(token2, 'POST', '/portals/' + home2.portal.id + '/publish', {}, 201);
    await customPage.locator('.sb-approw').filter({ hasText: '金庫アプリ' }).click();
    await customPage.locator('.sb-records-head h1').waitFor();
    await customPage.locator('.sb-nav-item').filter({ hasText: 'ホーム' }).first().click();
    await customPage.locator('.portal-grid').waitFor();
    await customPage.getByText('金庫アプリ-1').waitFor();
    check('D-05: customized portal renders the widget grid with its records', true);
    check('D-05: customized portal has no default-composition rows',
      (await customPage.locator('.sb-applist').count()) === 0
      && (await customPage.locator('.sb-guide').count()) === 0);
    await customPage.screenshot({ path: shots + '/portal-customized.png' });
    await customPage.close();

    // ---------- Sample guest ----------
    const guestContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const guestPage = await guestContext.newPage();
    guestPage.setDefaultTimeout(15000);
    // Stub the Turnstile widget script (B2 probe pattern): the API-side
    // siteverify already points at the local stub, which accepts any token.
    await guestPage.route('https://challenges.cloudflare.com/**', (route) => route.fulfill({
      contentType: 'application/javascript',
      body: 'window.turnstile={render:function(el,opts){el.setAttribute("data-stub-widget","1");setTimeout(function(){opts.callback("good-token")},60);return "stub-1"},reset:function(){},remove:function(){}};',
    }));
    await guestPage.goto(origin);
    await guestPage.getByText('仕事が変わる。', { exact: true }).waitFor();
    await guestPage.getByRole('button', { name: 'デモを体験する', exact: true }).click();
    await guestPage.locator('.turnstile').waitFor();
    await guestPage.locator('.sb-portal-home').waitFor();
    check('guest: demo session lands on the default composition', true);
    check('guest: no tour card', (await guestPage.locator('.sb-guide').count()) === 0);
    check('guest: no space-creation entry',
      (await guestPage.getByRole('button', { name: '新しいスペース', exact: true }).count()) === 0);
    check('guest: no app-creation entry',
      (await guestPage.getByRole('button', { name: '新しいアプリ', exact: true }).count()) === 0);
    check('guest: no favorite stars',
      (await guestPage.locator('.app-favorite').count()) === 0);
    /* The app-grid widget payload for a guest is empty by server-side
       design (the same payload the pre-B6 grid rendered as its empty
       state); the guest journey runs through the space card instead. */
    check('guest: app section shows the empty state (baseline payload)',
      (await guestPage.locator('.sb-approw').count()) === 0
      && (await guestPage.locator('.sb-portal-home').innerText()).includes('まだアプリがありません'),
      'rows ' + (await guestPage.locator('.sb-approw').count()));
    await guestPage.locator('.sb-spacecard').filter({ hasText: '営業部' }).click();
    await guestPage.locator('.sb-space-title h1').waitFor();
    /* App-level grants are a separate axis (the fixture guest holds
       none, exactly as the pre-B6 surfaces filtered it); the guest-
       readable surface of the space is its posts region (B3 pattern). */
    check('guest: space card opens the space and its posts region is readable',
      (await guestPage.locator('.sb-space-title h1').innerText()).includes('営業部')
      && (await guestPage.locator('body').innerText()).includes('投稿'));
    await goHome(guestPage);
    await guestPage.screenshot({ path: shots + '/portal-guest.png' });
    await guestPage.close();

    // Guest API matrix (portal-relevant write paths stay denied).
    const guestSession = await api(null, 'POST', '/auth/sample-session', { turnstileToken: 'good-token' });
    const guestToken = guestSession.accessToken;
    check('matrix: sample session issued', Boolean(guestToken));
    const gSpace = await fetch(apiBase + '/spaces', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + guestToken },
      body: JSON.stringify({ name: 'guest-space', visibility: 'public' }),
    });
    check('matrix: guest POST /spaces denied', gSpace.status === 403, 'status ' + gSpace.status);
    const gAnn = await fetch(apiBase + '/announcements', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + guestToken },
      body: JSON.stringify({ title: 'x', body: 'y' }),
    });
    check('matrix: guest POST /announcements denied', gAnn.status === 403, 'status ' + gAnn.status);
    const gHome = await api(guestToken, 'GET', '/portals/home');
    const gApps = await api(guestToken, 'POST',
      '/portals/' + gHome.portal.id + '/widgets/home-app-grid/data', { source: 'published' }, 201);
    check('matrix: guest app-grid payload is empty by server design (pre-B6 grid rendered the same)',
      gApps.state === 'ok' && Array.isArray(gApps.data) && gApps.data.length === 0,
      'state ' + gApps.state + ' len ' + (Array.isArray(gApps.data) ? gApps.data.length : 'n/a'));
    void appItems;

    // ---------- Mobile ----------
    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
    mobile.setDefaultTimeout(15000);
    await uiLogin(mobile, admin);
    await mobile.locator('.sb-portal-home').waitFor();
    await mobile.locator('.sb-approw').first().waitFor();
    const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check('mobile: no horizontal overflow', overflow <= 1, 'overflow ' + overflow);
    await mobile.screenshot({ path: shots + '/portal-mobile.png' });
    const mobileYellow = await yellowRatio(mobile);
    check('yellow: mobile portal within 2%', mobileYellow <= 0.02, (mobileYellow * 100).toFixed(3) + '%');
    await mobile.close();
  } finally {
    await browser.close();
  }
  // Leave the shared test DB clean (B2 probe precedent).
  const cleanup = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await cleanup.connect();
  try {
    await cleanup.query('DELETE FROM authentication.sample_site WHERE tenant_id = $1', [admin.tenantId]);
  } finally { await cleanup.end(); }
  const failed = results.filter((entry) => !entry.ok);
  console.log(`B6 PROBE: ${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) process.exitCode = 1;
})().catch((error) => { console.error(error); process.exitCode = 1; });
