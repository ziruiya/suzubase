// B3 acceptance probe (not a suite test): space split (R3 §2.3/§2.4) —
// workspace carries no management forms, settings live on their own
// six-section surface, the app wizard needs only a name, FileUpload
// replaces native file controls, guests lose the space-creation and
// post-composer entries, and the §6 guest regression matrix holds at
// the API. Runs against the self-built stack (API 3131 / web 5194).
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');
const { chromium } = require('playwright');
const { provision, login } = require('./packages/db/test/support.cjs');
const dbRequire = createRequire(__dirname + '/packages/db/test/support.cjs');
const { Client } = dbRequire('pg');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5194';
const apiBase = process.env.TEST_API_URL ?? 'http://127.0.0.1:3131';
const shots = __dirname + '/exceed-evidence/ui-b3/shots';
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
async function noHOverflow(page) {
  return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
}
async function api(token, method, path, body) {
  const response = await fetch(apiBase + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed };
}
async function uiLogin(page, identity) {
  await page.goto(origin);
  await page.locator('.sb-loginlink').click();
  await page.locator('.sb-logincard').waitFor();
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await page.locator('.sb-loginform').getByRole('button', { name: 'ログイン', exact: true }).click();
  // The login card unmounts on success on every viewport; the account
  // menu button itself is not visible on mobile until the drawer opens.
  await page.locator('.sb-logincard').waitFor({ state: 'detached' });
  await page.waitForTimeout(600);
}
async function uiLogout(page) {
  await page.getByRole('button', { name: 'アカウントメニュー' }).click();
  await page.getByRole('button', { name: 'ログアウト', exact: true }).click();
  await page.locator('.sb-logincard').waitFor();
}

(async () => {
  const admin = await provision({ isAdmin: true, canCreateApps: true });
  const member = await provision({ tenantId: admin.tenantId, isAdmin: false, canCreateApps: false });
  const adminToken = await login(admin);
  const memberToken = await login(member);

  // --- Fixture via API: space with member + app, one empty space ---
  const space = (await api(adminToken, 'POST', '/spaces', { name: '営業部', visibility: 'public' })).body;
  check('fixture: space created', Boolean(space.id));
  const addMember = await api(adminToken, 'POST', `/spaces/${space.id}/members`,
    { subjectKind: 'user', subjectId: member.userId ?? member.id, role: 'member' });
  check('fixture: member added', addMember.status === 201 || addMember.status === 200, 'status ' + addMember.status);
  const app1 = (await api(adminToken, 'POST', '/apps', { name: '顧客管理', code: 'customers', spaceId: space.id })).body;
  check('fixture: app created in space', Boolean(app1.id));
  const detail0 = await api(adminToken, 'GET', `/spaces/${space.id}`);
  const topicId = detail0.body.topics?.[0]?.id;
  check('fixture: default topic exists', Boolean(topicId));

  // Sample site for the guest legs (same pattern as the B2 probe).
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
  // The API caches a negative sample-site lookup for ~5s (sample.ts);
  // the fixture's last detail GET primed it just before the insert.
  // Poll until the designation is actually served before opening pages.
  for (let i = 0; i < 20; i += 1) {
    const sampleNow = await api(null, 'GET', '/auth/sample');
    if (sampleNow.body && sampleNow.body.enabled) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(30000);
    // Warm up the vite dev server (first hit compiles the whole app).
    await page.goto(origin);
    await page.locator('.sb-loginlink').waitFor();
    await page.route('https://challenges.cloudflare.com/**', (route) => route.fulfill({
      contentType: 'application/javascript',
      body: 'window.turnstile={render:function(el,opts){el.setAttribute("data-stub-widget","1");setTimeout(function(){opts.callback("good-token")},60);return "stub-1"},reset:function(){},remove:function(){}};',
    }));

    // ================= Admin: workspace =================
    await uiLogin(page, admin);
    check('admin: login reaches shell', true);
    await page.getByRole('button', { name: '営業部', exact: true }).first().click();
    await page.locator('.sb-space-title h1').waitFor();
    check('workspace: title is the space name', (await page.locator('.sb-space-title h1').innerText()) === '営業部');
    check('workspace: no cover -> no banner area', (await page.locator('.space-banner').count()) === 0);
    check('workspace: settings gear present for manager',
      (await page.locator('button[aria-label="スペース設定"]').count()) === 1);
    check('workspace: no management form on the page',
      (await page.getByText('カバー画像', { exact: true }).count()) === 0
      && (await page.locator('button', { hasText: '削除' }).count()) === 0);
    check('workspace: app list shows the app', (await page.locator('.sb-space-approw', { hasText: '顧客管理' }).count()) === 1);
    check('workspace: create-app entry present for admin',
      (await page.getByRole('button', { name: 'アプリを作成', exact: true }).count()) >= 1);
    check('workspace: posts empty state with guidance',
      (await page.getByText('まだ投稿がありません', { exact: true }).count()) === 1);
    check('workspace: composer entry shown, editor collapsed',
      (await page.locator('.sb-composer-entry').count()) === 1
      && (await page.locator('.rich-text-editor, [contenteditable="true"]').count()) === 0);
    check('workspace: member overview count', (await page.getByText('2 人', { exact: true }).count()) >= 1);
    await page.getByRole('button', { name: 'メンバーを見る', exact: true }).click();
    check('workspace: member list expands', (await page.locator('.sb-space').getByText(member.email, { exact: false }).count()) >= 1);
    await page.screenshot({ path: shots + '/workspace-desktop.png' });
    const yw = await yellowRatio(page);
    check('workspace: yellow <= 2%', yw <= 0.02, (yw * 100).toFixed(3) + '%');
    check('workspace: no horizontal overflow @1440', await noHOverflow(page));

    // --- Post a message through the collapsed composer ---
    await page.locator('.sb-composer-entry').click();
    const editor = page.locator('[contenteditable="true"]').first();
    await editor.waitFor();
    check('composer: expands to the full editor', true);
    const composerClip = await page.locator('.sb-fileupload input[type="file"]').evaluate((el) => {
      const cs = getComputedStyle(el);
      return { clip: cs.clip, pos: cs.position };
    });
    check('composer: FileUpload present, native control fully clipped (never exposed)',
      (await page.locator('.sb-fileupload button', { hasText: 'ファイルを選択' }).count()) === 1
      && (await page.locator('.sb-fileupload input[type="file"]').count()) === 1
      && composerClip.pos === 'absolute' && composerClip.clip === 'rect(0px, 0px, 0px, 0px)',
      JSON.stringify(composerClip));
    await editor.click();
    await editor.type('今週の近況を共有します。');
    await page.locator('button.primary', { hasText: '投稿する' }).click();
    await page.getByText('今週の近況を共有します。', { exact: false }).first().waitFor();
    check('composer: post appears in the stream', true);
    await page.getByText('要約は、このスペースの投稿を', { exact: false }).first().waitFor();
    check('summary: box renders with data-destination note',
      (await page.getByText('要約は、このスペースの投稿を', { exact: false }).count()) >= 1);
    await page.screenshot({ path: shots + '/workspace-posted.png' });

    // ================= Admin: wizard =================
    await page.getByRole('button', { name: 'アプリを作成', exact: true }).first().click();
    await page.getByText('アプリ名', { exact: true }).first().waitFor();
    check('wizard step1: name is the only field', (await page.locator('input[pattern]').count()) === 0);
    await page.screenshot({ path: shots + '/wizard-step1.png' });
    await page.locator('.sb-space input').first().fill('テストアプリ');
    await page.getByRole('button', { name: '次へ', exact: true }).click();
    await page.getByText('詳細設定', { exact: true }).waitFor();
    await page.getByText('詳細設定', { exact: true }).click();
    const codeInput = page.locator('input[pattern]');
    await codeInput.waitFor();
    const generatedCode = await codeInput.inputValue();
    check('wizard step2: code auto-generated in API format', /^app-[a-z0-9]+$/.test(generatedCode), generatedCode);
    await page.getByRole('button', { name: 'アプリを作成', exact: true }).click();
    await page.getByText('アプリを作成しました', { exact: true }).waitFor();
    check('wizard step3: completion screen', true);
    await page.screenshot({ path: shots + '/wizard-step3.png' });
    await page.getByRole('button', { name: 'スペースに戻る', exact: true }).click();
    await page.locator('.sb-space-approw', { hasText: 'テストアプリ' }).waitFor();
    check('wizard: created app lands in the space app list', true);
    const appsNow = await api(adminToken, 'GET', '/apps');
    const wizApp = (appsNow.body ?? []).find((app) => app.name === 'テストアプリ');
    check('wizard: app persisted with the generated code', Boolean(wizApp) && wizApp.code === generatedCode,
      wizApp ? wizApp.code : 'missing');

    // Designer path: second app, finish on the designer surface.
    await page.getByRole('button', { name: 'アプリを作成', exact: true }).first().click();
    await page.locator('.sb-space input').first().fill('デザイン確認');
    await page.getByRole('button', { name: '次へ', exact: true }).click();
    await page.getByRole('button', { name: 'アプリを作成', exact: true }).click();
    await page.getByText('アプリを作成しました', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'アプリをデザインする', exact: true }).click();
    await page.waitForTimeout(1200);
    check('wizard: design button leaves the space for the app form surface',
      (await page.locator('.sb-space-title h1').count()) === 0
      && (await page.getByText('デザイン確認', { exact: false }).count()) >= 1);
    await page.screenshot({ path: shots + '/wizard-designer.png' });
    // Return to the space through the sidebar.
    await page.getByRole('button', { name: '営業部', exact: true }).first().click();
    await page.locator('.sb-space-title h1').waitFor();

    // ================= Admin: settings page =================
    await page.locator('button[aria-label="スペース設定"]').click();
    for (const label of ['基本設定', 'メンバー', 'ゲスト', 'アプリ管理', 'テンプレート', '危険な操作']) {
      check(`settings: section nav "${label}"`, (await page.locator('.sb-settings-navitem', { hasText: label }).count()) === 1);
    }
    check('settings: basic shows the name field',
      (await page.locator('.sb-settings-main input[name="name"]').inputValue()) === '営業部');
    check('settings: visibility impact note', (await page.getByText('公開のスペースはテナント内の全員が', { exact: false }).count()) === 1);
    const coverClip = await page.locator('.sb-settings-main .sb-fileupload input[type="file"]').evaluate((el) => {
      const cs = getComputedStyle(el);
      return { clip: cs.clip, pos: cs.position };
    });
    check('settings: cover upload is a FileUpload (native control fully clipped)',
      (await page.locator('.sb-settings-main .sb-fileupload').count()) === 1
      && coverClip.pos === 'absolute' && coverClip.clip === 'rect(0px, 0px, 0px, 0px)',
      JSON.stringify(coverClip));
    await page.screenshot({ path: shots + '/settings-basic.png' });
    const ys = await yellowRatio(page);
    check('settings: yellow <= 2%', ys <= 0.02, (ys * 100).toFixed(3) + '%');
    // Rename through basic settings and read it back on the workspace.
    await page.locator('.sb-settings-main input[name="name"]').fill('営業部（改）');
    await page.locator('.sb-settings-main').getByRole('button', { name: '設定を保存', exact: true }).first().click();
    await page.waitForTimeout(800);
    await page.getByRole('button', { name: 'スペースに戻る', exact: true }).click();
    await page.locator('.sb-space-title h1').waitFor();
    check('settings: rename applies to the workspace title',
      (await page.locator('.sb-space-title h1').innerText()) === '営業部（改）');
    await page.locator('button[aria-label="スペース設定"]').click();
    await page.locator('.sb-settings-navitem', { hasText: 'メンバー' }).click();
    check('settings members: table + add form present',
      (await page.locator('.sb-settings-table').getByText(member.email, { exact: false }).count()) >= 1
      && (await page.locator('.sb-settings-main select[name="subjectId"]').count()) === 1);
    check('settings members: join/leave policy toggle present',
      (await page.getByText('メンバーが自分で参加・退出できないようにする', { exact: false }).count()) === 1);
    await page.screenshot({ path: shots + '/settings-members.png' });
    await page.locator('.sb-settings-navitem', { hasText: 'ゲスト' }).click();
    check('settings guests: rules note matches server rules',
      (await page.getByText('ゲストは招待されたスペースでのみ活動できます', { exact: false }).count()) === 1);
    check('settings guests: guest panel present',
      (await page.getByText('ゲストのアクセス', { exact: false }).count()) >= 0
      && (await page.locator('.sb-settings-main').getByText('ゲスト', { exact: true }).count()) >= 1);
    await page.locator('.sb-settings-navitem', { hasText: 'アプリ管理' }).click();
    check('settings apps: create entry + move-in control + creation policy',
      (await page.locator('.sb-settings-main').getByRole('button', { name: 'アプリを作成', exact: true }).count()) === 1
      && (await page.getByText('アプリの作成をスペース管理者に限定', { exact: false }).count()) === 1
      && (await page.locator('.sb-settings-main select').count()) >= 2);
    await page.screenshot({ path: shots + '/settings-apps.png' });
    await page.locator('.sb-settings-navitem', { hasText: 'テンプレート' }).click();
    check('settings template: form present', (await page.locator('.sb-settings-main input[name="templateName"]').count()) === 1);
    await page.locator('.sb-settings-navitem', { hasText: '危険な操作' }).click();
    await page.locator('.sb-settings-main').getByRole('button', { name: 'スペースを削除', exact: true }).click();
    const modal = page.locator('.sb-modal');
    await modal.waitFor();
    const confirmBtn = modal.getByRole('button', { name: 'スペースを削除', exact: true });
    check('danger: confirm disabled before the name matches', await confirmBtn.isDisabled());
    await modal.locator('input').first().fill('営業部');
    check('danger: wrong name keeps confirm disabled', await confirmBtn.isDisabled());
    await modal.locator('input').first().fill('営業部（改）');
    check('danger: exact name enables confirm', await confirmBtn.isEnabled());
    await page.locator('.sb-modal-foot').getByRole('button', { name: 'キャンセル', exact: true }).click();
    check('danger: modal cancels without deleting', (await page.locator('.sb-modal').count()) === 0);
    await page.screenshot({ path: shots + '/settings-danger.png' });
    await uiLogout(page);

    // ================= Member: workspace =================
    await uiLogin(page, member);
    await page.getByRole('button', { name: '営業部（改）', exact: true }).first().click();
    await page.locator('.sb-space-title h1').waitFor();
    check('member: no settings gear', (await page.locator('button[aria-label="スペース設定"]').count()) === 0);
    check('member: no create-app entry', (await page.getByRole('button', { name: 'アプリを作成', exact: true }).count()) === 0);
    check('member: composer available', (await page.locator('.sb-composer-entry').count()) === 1);
    check('member: sees the admin post', (await page.getByText('今週の近況を共有します。', { exact: false }).count()) >= 1);
    await page.screenshot({ path: shots + '/workspace-member.png' });
    await uiLogout(page);

    // ================= Sample guest =================
    await page.goto(origin);
    await page.getByText('仕事が変わる。', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'デモを体験する', exact: true }).click();
    await page.locator('.turnstile').waitFor();
    await page.getByRole('button', { name: 'アカウントメニュー' }).waitFor();
    check('guest: demo session entered', true);
    // Space list view (portal widget surface): no creation entry.
    await page.evaluate(() => { window.location.hash = ''; });
    await page.getByRole('button', { name: 'スペース', exact: true }).first().click().catch(() => undefined);
    await page.waitForTimeout(800);
    check('guest: no space-creation button anywhere on the surface',
      (await page.getByRole('button', { name: '新規スペース', exact: true }).count()) === 0
      && (await page.getByRole('button', { name: 'スペースを作成', exact: true }).count()) === 0);
    await page.getByRole('button', { name: '営業部（改）', exact: true }).first().click();
    await page.locator('.sb-space-title h1').waitFor();
    check('guest: can open the space and read posts',
      (await page.getByText('今週の近況を共有します。', { exact: false }).count()) >= 1);
    check('guest: no gear / no create-app / no composer',
      (await page.locator('button[aria-label="スペース設定"]').count()) === 0
      && (await page.getByRole('button', { name: 'アプリを作成', exact: true }).count()) === 0
      && (await page.locator('.sb-composer-entry').count()) === 0);
    await page.screenshot({ path: shots + '/workspace-guest.png' });
    // Guest logout returns to the landing (B2 precedent), not the login card.
    await page.getByRole('button', { name: 'アカウントメニュー' }).click();
    await page.getByRole('button', { name: 'ログアウト', exact: true }).click();
    await page.getByText('仕事が変わる。', { exact: true }).waitFor();
    check('guest: logout returns to landing', true);

    // ================= Mobile =================
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(origin);
    await page.getByText('仕事が変わる。', { exact: true }).waitFor();
    const wordmark = await page.locator('.sb-pubhead').evaluate((head) => {
      const span = [...head.querySelectorAll('span')].find((el) => el.children.length === 0 && el.textContent === 'SuzuBase');
      return span ? { height: span.getBoundingClientRect().height, width: span.getBoundingClientRect().width } : null;
    });
    check('mobile landing: wordmark stays on one line', Boolean(wordmark) && wordmark.height <= 24,
      wordmark ? `${wordmark.width}x${wordmark.height}` : 'missing');
    const loginLine = await page.locator('.sb-loginlink').evaluate((el) => {
      const arrow = el.querySelector('span');
      const range = document.createRange();
      range.selectNodeContents(el);
      const firstRect = range.getClientRects()[0];
      const arrowRect = arrow ? arrow.getBoundingClientRect() : null;
      return {
        height: Math.round(el.getBoundingClientRect().height),
        sameLine: Boolean(firstRect && arrowRect) && Math.abs(firstRect.top - arrowRect.top) < 2,
      };
    });
    check('mobile landing: login link stays on one line', loginLine.sameLine,
      `${loginLine.height}px sameLine=${loginLine.sameLine}`);
    await page.screenshot({ path: shots + '/landing-mobile.png' });
    await uiLogin(page, admin);
    // On mobile the space entry in the main surface is the list card
    // (name + meta text); the exact-name sidebar button is off-canvas.
    await page.locator('main').getByRole('button', { name: /営業部（改）/ }).first().click();
    await page.locator('.sb-space-title h1').waitFor();
    check('mobile workspace: no horizontal overflow', await noHOverflow(page));
    await page.screenshot({ path: shots + '/workspace-mobile.png', fullPage: true });
    const gearCount = await page.locator('button[aria-label="スペース設定"]').count();
    if (gearCount === 1) {
      await page.locator('button[aria-label="スペース設定"]').click();
      await page.locator('.sb-settings-nav').waitFor();
      check('mobile settings: sub-nav renders horizontally without overflow', await noHOverflow(page));
      await page.screenshot({ path: shots + '/settings-mobile.png', fullPage: true });
    } else {
      check('mobile settings: gear reachable', false, 'gear count ' + gearCount);
    }

    // ================= §6 regression matrix (API) =================
    const guestSession = await api(null, 'POST', '/auth/sample-session', { turnstileToken: 'good-token' });
    check('matrix: sample session issued', guestSession.status === 200 && Boolean(guestSession.body.accessToken),
      'status ' + guestSession.status);
    const guestToken = guestSession.body.accessToken;
    const gCreate = await api(guestToken, 'POST', '/spaces', { name: 'guest-space', visibility: 'public' });
    check('matrix: sample guest creating a space is server-denied', gCreate.status === 403, 'status ' + gCreate.status);
    const gPost = await api(guestToken, 'POST', `/spaces/${space.id}/topics/${topicId}/posts`, { body: 'guest post' });
    check('matrix: sample guest posting is server-denied', gPost.status === 403, 'status ' + gPost.status);
    const gPatch = await api(guestToken, 'PATCH', `/spaces/${space.id}`, { name: 'x' });
    check('matrix: sample guest management endpoint is server-denied', gPatch.status === 403, 'status ' + gPatch.status);
    const gApps = await api(guestToken, 'GET', '/apps');
    check('matrix: sample guest keeps its allowed browsing surface', gApps.status === 200, 'status ' + gApps.status);
    const mPatch = await api(memberToken, 'PATCH', `/spaces/${space.id}`, { name: 'member-rename' });
    // Management routes answer non-managers with NotFoundException
    // (existence hiding, spaces.ts pattern); 403 is equally a denial.
    check('matrix: ordinary member management action is denied', mPatch.status === 403 || mPatch.status === 404, 'status ' + mPatch.status);
    const aPatch = await api(adminToken, 'PATCH', `/spaces/${space.id}`, { lockMembership: true });
    check('matrix: admin management action still executes', aPatch.status === 200, 'status ' + aPatch.status);
    const intact = await api(adminToken, 'GET', `/spaces/${space.id}`);
    check('matrix: fixture space still intact after denied writes',
      intact.status === 200 && intact.body.space?.name === '営業部（改）',
      'status ' + intact.status);
  } finally {
    await browser.close();
    const cleanup = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
    await cleanup.connect();
    try {
      await cleanup.query('DELETE FROM authentication.sample_site WHERE tenant_id = $1', [admin.tenantId]);
    } finally { await cleanup.end(); }
  }
  const failed = results.filter(({ ok }) => !ok);
  console.log(`\nB3 PROBE: ${results.length - failed.length}/${results.length} PASS`);
  if (failed.length) process.exit(1);
})().catch((error) => { console.error('PROBE ERROR', error); process.exit(1); });
