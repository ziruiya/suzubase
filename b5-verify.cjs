// B5 acceptance probe (not a suite test): record detail & form surfaces
// (R3 §2.6), grouped global search (§2.7), notification center & member
// directory (§2.8), against Contract C V1.1. Runs against the self-built
// stack (API 3131 / web 5194). Every wait is bounded; a global watchdog
// force-exits so a stuck page can never hang the run.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');
const { chromium } = require('playwright');
const { provision, login } = require('./packages/db/test/support.cjs');
const dbRequire = createRequire(__dirname + '/packages/db/test/support.cjs');
const { Client } = dbRequire('pg');

const watchdog = setTimeout(() => { console.error('WATCHDOG: probe exceeded 8 minutes'); process.exit(2); }, 8 * 60 * 1000);
watchdog.unref();

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5194';
const apiBase = process.env.TEST_API_URL ?? 'http://127.0.0.1:3131';
const shots = __dirname + '/exceed-evidence/ui-b5/shots';
require('node:fs').mkdirSync(shots, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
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
async function goHome(page) {
  await page.locator('.sb-nav-item').filter({ hasText: 'ホーム' }).first().click();
  await page.locator('.sb-portal-home').waitFor();
  await page.waitForTimeout(400);
}
async function openRow(page, n) {
  // Table rows open on a plain-cell click; summary cards use the title
  // link. (RecordTable has no .record-link in table mode.)
  const rows = page.locator('.sb-rtable tbody tr');
  await rows.first().waitFor({ timeout: 5000 }).catch(() => {});
  if (await rows.count()) {
    const row = rows.nth(n);
    const titleCell = row.locator('td.sb-cell-title');
    if (await titleCell.count()) await titleCell.first().click();
    else await row.locator('td').nth(1).click();
    return;
  }
  const cardLink = page.locator('.record-card .record-link');
  if (await cardLink.count()) { await cardLink.nth(n).click(); return; }
  await page.locator('.record-link').nth(n).click();
}
async function openApp(page, name) {
  await goHome(page);
  await page.locator('.sb-approw').filter({ hasText: name }).first().click();
  await page.locator('.sb-records-head h1').waitFor();
  await page.waitForTimeout(400);
}

(async () => {
  // ---------------- Fixture ----------------
  const admin = await provision({ isAdmin: true, canCreateApps: true });
  const token = await login(admin);
  const member = await provision({ tenantId: admin.tenantId });
  const memberToken = await login(member);
  const space = await api(token, 'POST', '/spaces', { name: '営業部', visibility: 'public' }, 201);
  await api(token, 'POST', '/spaces/' + space.id + '/members',
    { subjectKind: 'user', subjectId: member.userId, role: 'member' }, 201);

  // App A: no form layout (API-created) -> R3 fallback sections are the
  // primary path. Fields span both fallback groups.
  const appA = await api(token, 'POST', '/apps', { code: 'deals', name: '案件管理', spaceId: space.id }, 201);
  const fTitle = await api(token, 'POST', `/apps/${appA.id}/fields`,
    { code: 'title', name: 'タイトル', type: 'text', required: true, searchMode: 'name' }, 201);
  const fAmount = await api(token, 'POST', `/apps/${appA.id}/fields`,
    { code: 'amount', name: '金額', type: 'number' }, 201);
  const fNote = await api(token, 'POST', `/apps/${appA.id}/fields`,
    { code: 'note', name: '備考', type: 'multiline' }, 201);
  const childId = randomUUID();
  const fLines = await api(token, 'POST', `/apps/${appA.id}/fields`, {
    code: 'lines', name: '作業明細', type: 'table',
    table: { fields: [{ fieldId: childId, name: '作業内容', code: 'work', type: 'text' }], minRows: 0, maxRows: 10, addRows: true, deleteRows: true, reorderRows: true },
  }, 201);
  const fFiles = await api(token, 'POST', `/apps/${appA.id}/fields`,
    { code: 'files', name: '添付', type: 'attachment' }, 201);
  await api(token, 'PUT', `/apps/${appA.id}/draft/acl`, {
    app: [{ action: 'view', subject: { kind: 'everyone' } }], record: [], field: [],
  });
  await api(token, 'POST', `/apps/${appA.id}/publish`, undefined, 201);
  const recordIds = [];
  for (let i = 1; i <= 52; i += 1) {
    const record = await api(token, 'POST', `/apps/${appA.id}/records`,
      { data: { [fTitle.fieldId]: '案件-' + String(i).padStart(2, '0'), [fAmount.fieldId]: String(i * 1000) } }, 201);
    recordIds.push(record.id);
  }
  const special = await api(token, 'POST', `/apps/${appA.id}/records`,
    { data: { [fTitle.fieldId]: '営業部向け案件', [fNote.fieldId]: '詳細メモB5' } }, 201);
  const listPage = await api(token, 'GET', `/apps/${appA.id}/records?limit=100`);
  const titles = listPage.items.map((item) => item.data[fTitle.fieldId]);
  check('fixture: 53 records listed in stable order', titles.length === 53, 'count ' + titles.length);

  // Comment with a mention of the admin -> deterministic notification,
  // and a comment-only search hit.
  await api(memberToken, 'POST', `/apps/${appA.id}/records/${recordIds[0]}/comments`,
    { parts: [{ kind: 'text', text: '進捗コメントB5 ' }, { kind: 'mention', userId: admin.userId }] }, 201);
  // Deliveries are produced by the notification worker: poll briefly.
  let unreadCount = 0;
  for (let i = 0; i < 90 && !unreadCount; i += 1) {
    const notices = await api(token, 'GET', '/notifications?read=unread');
    const items = notices.items ?? notices.notifications ?? notices;
    unreadCount = Array.isArray(items) ? items.length : 0;
    if (!unreadCount) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  check('fixture: mention produced an unread notification for admin', unreadCount >= 1, 'unread ' + unreadCount);

  // Member display name so the directory row shows name + email lines
  // (no profile-update API exists; set it with the fixture DB client).
  const nameClient = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await nameClient.connect();
  try {
    await nameClient.query('UPDATE users SET display_name = $1 WHERE id = $2', ['田中メンバー', member.userId]);
  } finally { await nameClient.end(); }

  // App W: workflow-enabled, for the status chip + activity tab.
  const appW = await api(token, 'POST', '/apps', { code: 'requests', name: '申請管理', spaceId: space.id }, 201);
  const wTitle = await api(token, 'POST', `/apps/${appW.id}/fields`,
    { code: 'title', name: 'タイトル', type: 'text', required: true, searchMode: 'name' }, 201);
  const state = (code, name, props = {}) =>
    ({ id: randomUUID(), code, name, initial: false, terminal: false, assignees: [], ...props });
  const stOpen = state('open', '申請中', { initial: true, assignees: [{ kind: 'creator' }] });
  const stDone = state('done', '完了', { terminal: true });
  const action = { id: randomUUID(), name: '承認', fromStateId: stOpen.id, toStateId: stDone.id,
    assignees: [{ kind: 'user', id: admin.userId }], conditions: [] };
  await api(token, 'PUT', `/apps/${appW.id}/workflow/draft`, { states: [stOpen, stDone], actions: [action] });
  await api(token, 'POST', `/apps/${appW.id}/workflow/publish`, {}, 201);
  await api(token, 'PATCH', `/apps/${appW.id}/workflow/enabled`, { enabled: true });
  await api(token, 'POST', `/apps/${appW.id}/publish`, undefined, 201);
  const wRecord = await api(token, 'POST', `/apps/${appW.id}/records`,
    { data: { [wTitle.fieldId]: '申請-01' } }, 201);
  check('fixture: workflow record starts in the initial state', wRecord.status === 'open', String(wRecord.status));

  // Sample guest for the read-only leg.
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
  await api(token, 'POST', '/spaces/' + space.id + '/members',
    { subjectKind: 'user', subjectId: guestId, role: 'member' }, 201);
  for (let i = 0; i < 20; i += 1) {
    const sampleNow = await fetch(apiBase + '/auth/sample').then((r) => r.json()).catch(() => null);
    if (sampleNow && sampleNow.enabled) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await uiLogin(page, admin);
    await page.locator('.sb-portal-home').waitFor();

    // ---------------- Detail: fallback sections, header, menu ----------------
    await openApp(page, '案件管理');
    await page.locator('.sb-rtable tbody tr, .record-card .record-link').first().waitFor();
    // Open the first record through the list (establishes nav context).
    await openRow(page, 0);
    await page.locator('.sb-detail-head h1').waitFor();
    check('detail: header renders with the record title',
      (await page.locator('.sb-detail-head h1').innerText()) === titles[0]);
    await page.locator('h2.sb-form-section').first().waitFor();
    const sections = await page.locator('h2.sb-form-section').allInnerTexts();
    check('detail: fallback sections 基本情報/詳細 both render (no layout configured)',
      sections.includes('基本情報') && sections.includes('詳細'), JSON.stringify(sections));
    const detailText = await page.locator('.sb-detail').innerText();
    check('detail: meta rows 登録日/更新日 present', detailText.includes('登録日') && detailText.includes('更新日'));
    check('detail: prev disabled on the first record, next enabled',
      await page.getByRole('button', { name: '前のレコード' }).isDisabled()
      && !(await page.getByRole('button', { name: '次のレコード' }).isDisabled()));
    // Context tabs: comments + history (no workflow on this app).
    const tabNames = await page.locator('.sb-detail [role="tab"], .sb-detail .sb-tab').allInnerTexts().catch(() => []);
    const detailTabsText = await page.locator('.sb-detail').innerText();
    check('detail: tabs show コメント and 変更履歴, no 活動履歴 without workflow',
      detailTabsText.includes('コメント') && detailTabsText.includes('変更履歴') && !tabNames.join(' ').includes('活動履歴'));
    await page.screenshot({ path: shots + '/detail-desktop.png' });
    const detailYellow = await yellowRatio(page);
    check('yellow: record detail within 2%', detailYellow <= 0.02, (detailYellow * 100).toFixed(3) + '%');

    // Menu: print / reuse / trash are menu items now.
    await page.getByRole('button', { name: 'その他の操作' }).first().click();
    await page.getByRole('menuitem', { name: '印刷' }).waitFor();
    check('detail: menu carries 印刷/新規レコードとして再利用/ごみ箱へ移動',
      await page.getByRole('menuitem', { name: '新規レコードとして再利用' }).isVisible()
      && await page.getByRole('menuitem', { name: 'ごみ箱へ移動' }).isVisible());
    await page.keyboard.press('Escape');
    await page.getByRole('menuitem', { name: '印刷' }).waitFor({ state: 'detached' }).catch(() => {});
    check('detail: menu closes on Escape', (await page.getByRole('menuitem', { name: '印刷' }).count()) === 0);

    // History tab auto-loads.
    await page.getByRole('tab', { name: '変更履歴' }).click().catch(async () => {
      await page.locator('.sb-detail').getByText('変更履歴', { exact: true }).first().click();
    });
    await page.waitForTimeout(1200);
    const historyText = await page.locator('.sb-detail').innerText();
    check('detail: history tab shows events without a separate load button',
      /作成|履歴/.test(historyText) && !historyText.includes('履歴を表示'));
    // Comments tab shows the fixture comment.
    await page.getByRole('tab', { name: 'コメント' }).click().catch(async () => {
      await page.locator('.sb-detail').getByText('コメント', { exact: true }).first().click();
    });
    await page.waitForTimeout(800);
    check('detail: comments tab shows the posted comment',
      (await page.locator('.sb-detail').innerText()).includes('進捗コメントB5'));

    // ---------------- Prev / next navigation ----------------
    await page.getByRole('button', { name: '次のレコード' }).click();
    await page.waitForFunction((title) =>
      document.querySelector('.sb-detail-head h1')?.textContent === title, titles[1], { timeout: 15000 });
    check('nav: next opens the second record of the list', true);
    await page.getByRole('button', { name: '前のレコード' }).click();
    await page.waitForFunction((title) =>
      document.querySelector('.sb-detail-head h1')?.textContent === title, titles[0], { timeout: 15000 });
    check('nav: prev returns to the first record', true);
    // Cross-page: open the last record of page one, then next must pull
    // the following page through the cursor and advance.
    await openApp(page, '案件管理');
    const pageOneCount = await page.locator('.sb-rtable tbody tr').count();
    check('nav: list page one row count captured', pageOneCount >= 2, 'rows ' + pageOneCount);
    await openRow(page, pageOneCount - 1);
    await page.locator('.sb-detail-head h1').waitFor();
    const boundaryTitle = await page.locator('.sb-detail-head h1').innerText();
    check('nav: opened the last record of page one', boundaryTitle === titles[pageOneCount - 1], boundaryTitle);
    await page.getByRole('button', { name: '次のレコード' }).click();
    await page.waitForFunction((title) =>
      document.querySelector('.sb-detail-head h1')?.textContent === title, titles[pageOneCount], { timeout: 20000 });
    check('nav: next at the page edge loads the next page and advances', true);
    await page.screenshot({ path: shots + '/detail-nav-desktop.png' });

    // ---------------- Workflow app: status chip + activity tab ----------------
    await openApp(page, '申請管理');
    await openRow(page, 0);
    await page.locator('.sb-detail-head h1').waitFor();
    const chipText = await page.locator('.sb-detail-head').innerText();
    check('workflow: status chip shows the workflow state name', chipText.includes('申請中'), chipText.slice(0, 80));
    check('workflow: no prev/next without a multi-record list context',
      (await page.getByRole('button', { name: '次のレコード' }).count()) === 0
      || await page.getByRole('button', { name: '次のレコード' }).isDisabled());
    await page.getByRole('tab', { name: '活動履歴' }).click().catch(async () => {
      await page.locator('.sb-detail').getByText('活動履歴', { exact: true }).first().click();
    });
    await page.waitForTimeout(800);
    check('workflow: activity tab renders the workflow panel',
      (await page.locator('.sb-detail').innerText()).includes('申請中'));
    await page.screenshot({ path: shots + '/detail-workflow-desktop.png' });

    // ---------------- Editor ----------------
    await openApp(page, '案件管理');
    await openRow(page, 0);
    await page.locator('.sb-detail-head h1').waitFor();
    await page.locator('.sb-detail-head').getByRole('button', { name: '編集', exact: true }).click();
    await page.locator('.editor').waitFor();
    check('editor: action bar sits in the header (保存する visible without scrolling)',
      await page.locator('.sb-editor-actions').getByRole('button', { name: '保存する' }).isVisible());
    const badge = page.locator('.sb-required').first();
    check('editor: required badge replaces the asterisk', (await badge.innerText()) === '必須');
    await page.screenshot({ path: shots + '/edit-desktop.png' });
    // Empty the required title and submit -> summary box with a jump link.
    const titleInput = page.locator('input#field-' + fTitle.fieldId);
    await titleInput.fill('');
    await page.locator('.sb-editor-actions').getByRole('button', { name: '保存する' }).click();
    await page.locator('.sb-error-summary').waitFor();
    check('editor: error summary appears at the top on failed save',
      (await page.locator('.sb-error-summary').innerText()).includes('タイトル'));
    await page.locator('.sb-error-summary').getByRole('button', { name: /タイトル/ }).click();
    await page.waitForTimeout(300);
    const focusedId = await page.evaluate(() => document.activeElement?.id ?? '');
    check('editor: summary entry jumps focus to the field', focusedId === 'field-' + fTitle.fieldId, focusedId);
    // Dirty -> cancel asks; keep editing stays; header back asks too;
    // discard returns to the list.
    await titleInput.fill('案件-01-改');
    await page.locator('.sb-editor-actions').getByRole('button', { name: 'キャンセル' }).click();
    await page.getByRole('button', { name: '破棄して離れる' }).waitFor();
    check('editor: cancel with unsaved changes asks for confirmation', true);
    await page.getByRole('button', { name: '編集を続ける' }).click();
    await page.waitForTimeout(300);
    check('editor: keep-editing stays in the editor', (await page.locator('.editor').count()) === 1);
    await page.locator('.sb-breadcrumb-row').locator('button, a')
      .filter({ hasText: '案件管理' }).first().click();
    await page.getByRole('button', { name: '破棄して離れる' }).waitFor({ timeout: 10000 });
    check('editor: leaving via the app back also asks first', true);
    await page.getByRole('button', { name: '破棄して離れる' }).click();
    await page.locator('.sb-detail-head h1').waitFor();
    check('editor: discard returns to the record detail', true);
    await page.locator('.sb-breadcrumb-row').locator('button, a')
      .filter({ hasText: '案件管理' }).first().click();
    await page.locator('.sb-records-head h1').waitFor();
    // Save path: edit again, change the amount, save, land on detail.
    await openRow(page, 0);
    await page.locator('.sb-detail-head h1').waitFor();
    await page.locator('.sb-detail-head').getByRole('button', { name: '編集', exact: true }).click();
    await page.locator('.editor').waitFor();
    await page.locator('input#field-' + fAmount.fieldId).fill('12345');
    await page.locator('.sb-editor-actions').getByRole('button', { name: '保存する' }).click();
    await page.locator('.sb-detail-head h1').waitFor();
    check('editor: save returns to the detail surface',
      (await page.locator('.sb-detail').innerText()).includes('12,345')
      || (await page.locator('.sb-detail').innerText()).includes('12345'));
    // Reuse-as-new prefill (behavior preservation).
    await page.getByRole('button', { name: 'その他の操作' }).first().click();
    await page.getByRole('menuitem', { name: '新規レコードとして再利用' }).click();
    await page.locator('.editor').waitFor();
    check('editor: reuse-as-new opens a prefilled editor',
      (await page.locator('input#field-' + fTitle.fieldId).inputValue()) === titles[0]);
    await page.locator('.sb-editor-actions').getByRole('button', { name: 'キャンセル' }).click();
    await page.locator('.sb-records-head h1').waitFor({ timeout: 10000 });
    check('editor: untouched reuse editor cancels without a discard prompt', true);
    // New-record form: subtable row add/remove + attachment area present.
    await page.getByRole('button', { name: 'レコードを追加' }).first().click();
    await page.locator('.editor').waitFor();
    const rowsBefore = await page.locator('.editor details.panel').count();
    await page.getByRole('button', { name: '行を追加' }).click();
    await page.waitForTimeout(300);
    check('editor: subtable row can be added', (await page.locator('.editor details.panel').count()) === rowsBefore + 1);
    check('editor: attachment drop area present in the form',
      (await page.locator('.editor input[type="file"]').count()) >= 1);
    await page.locator('.sb-editor-actions').getByRole('button', { name: 'キャンセル' }).click();
    await page.getByRole('button', { name: '破棄して離れる' }).click().catch(() => {});
    await page.locator('.sb-records-head h1').waitFor({ timeout: 10000 });

    // ---------------- Search ----------------
    const topSearch = page.getByPlaceholder('アプリ・レコード・コメントを検索');
    await topSearch.click();
    await topSearch.fill('案件');
    await topSearch.press('Enter');
    await page.locator('.search-form input').first().waitFor();
    const searchInput = page.locator('.search-form input').first();
    await searchInput.fill('案件');
    await page.locator('form').getByRole('button', { name: '検索', exact: true }).click();
    await page.locator('.sb-search-group').first().waitFor();
    const groupHeads = await page.locator('.sb-search-group > h3').allInnerTexts();
    check('search: アプリ and レコード groups render',
      groupHeads.some((h) => h.includes('アプリ')) && groupHeads.some((h) => h.includes('レコード')), JSON.stringify(groupHeads));
    const cappedCount = await page.locator('.sb-search-group .search-result').count();
    check('search: record group is capped at five per app', cappedCount <= 5, 'shown ' + cappedCount);
    await page.screenshot({ path: shots + '/search-desktop.png' });
    const searchYellow = await yellowRatio(page);
    check('yellow: search results within 2%', searchYellow <= 0.02, (searchYellow * 100).toFixed(3) + '%');
    await page.getByRole('button', { name: 'すべて見る' }).first().click();
    await page.waitForTimeout(1200);
    const expandedCount = await page.locator('.sb-search-group .search-result').count();
    check('search: すべて見る expands through the app filter', expandedCount > cappedCount, 'shown ' + expandedCount);
    await searchInput.fill('進捗コメントB5');
    await page.locator('form').getByRole('button', { name: '検索', exact: true }).click();
    await page.waitForTimeout(1200);
    const commentHeads = await page.locator('.sb-search-group > h3').allInnerTexts();
    check('search: comment-only hits form the コメント group',
      commentHeads.some((h) => h.includes('コメント')), JSON.stringify(commentHeads));
    await searchInput.fill('営業');
    await page.locator('form').getByRole('button', { name: '検索', exact: true }).click();
    await page.waitForTimeout(1200);
    const spaceHeads = await page.locator('.sb-search-group > h3').allInnerTexts();
    check('search: スペース group renders for a space-name match',
      spaceHeads.some((h) => h.includes('スペース')), JSON.stringify(spaceHeads));
    await searchInput.fill('存在しない語XYZ');
    await page.locator('form').getByRole('button', { name: '検索', exact: true }).click();
    await page.waitForTimeout(1200);
    check('search: empty result shows the DS empty state',
      (await page.locator('.sb-detail, .sb-search, main').first().innerText()).includes('存在しない語XYZ')
      && (await page.locator('.search-result').count()) === 0);

    // ---------------- Notifications ----------------
    await goHome(page);
    const badgeBefore = await page.locator('.sb-nbadge').first().innerText().catch(() => '0');
    await page.locator('.sb-nav-item').filter({ hasText: '通知' }).first().click();
    await page.locator('.sb-notice-item').first().waitFor();
    const noticeText = await page.locator('.sb-notice-item').first().innerText();
    check('notifications: row carries a type icon and relative time',
      (await page.locator('.sb-notice-item .sb-notice-icon').count()) >= 1
      && /たった今|分前|時間前|日前|\d{4}/.test(noticeText), noticeText.slice(0, 90));
    const dots = await page.locator('.sb-unread-dot').count();
    check('notifications: unread dots match the bell badge (same source)',
      String(dots) === badgeBefore.trim(), `dots ${dots} badge ${badgeBefore}`);
    await page.screenshot({ path: shots + '/notifications-desktop.png' });
    await page.getByRole('button', { name: /すべて既読/ }).first().click();
    await page.waitForTimeout(1200);
    check('notifications: mark-all-read clears the dots',
      (await page.locator('.sb-unread-dot').count()) === 0);
    check('notifications: bell badge clears after mark-all-read',
      (await page.locator('.sb-nbadge').count()) === 0);

    // ---------------- People / member directory ----------------
    await page.locator('.sb-nav-item').filter({ hasText: 'メンバー' }).first().click();
    await page.waitForTimeout(800);
    const peopleText = await page.locator('main, .sb-app-scroll, body').first().innerText();
    check('people: page title is メンバー with the directory intro',
      peopleText.includes('組織のメンバー一覧'));
    const memberSearch = page.getByPlaceholder('名前・メールアドレスで検索');
    await memberSearch.fill('田中');
    await page.waitForTimeout(600);
    const filteredText = await page.locator('main, .sb-app-scroll, body').first().innerText();
    check('people: search finds the member by display name and shows the email line',
      filteredText.includes('田中メンバー') && filteredText.includes(member.email));
    await memberSearch.fill('zzz-no-match');
    await page.waitForTimeout(600);
    check('people: no-match state renders',
      (await page.locator('main, .sb-app-scroll, body').first().innerText()).includes('一致するメンバーがいません'));
    await page.screenshot({ path: shots + '/people-desktop.png' });
    await context.close();

    // ---------------- Mobile ----------------
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mpage = await mobile.newPage();
    mpage.setDefaultTimeout(15000);
    await uiLogin(mpage, admin);
    await mpage.locator('.sb-portal-home').waitFor();
    await mpage.locator('.sb-approw').filter({ hasText: '案件管理' }).first().click();
    await mpage.locator('.sb-records-head h1').waitFor();
    await openRow(mpage, 0);
    await mpage.locator('.sb-detail-head h1').waitFor();
    check('mobile: detail action bar is visible',
      await mpage.locator('.sb-detail-mobilebar').isVisible());
    await mpage.screenshot({ path: shots + '/detail-mobile.png' });
    await mpage.locator('.sb-detail-mobilebar').getByRole('button', { name: '編集', exact: true }).click();
    await mpage.locator('.editor').waitFor();
    const barPosition = await mpage.locator('.sb-editor-actions').evaluate(
      (el) => getComputedStyle(el).position);
    check('mobile: editor action bar is a sticky bottom bar', barPosition === 'sticky', barPosition);
    await mpage.screenshot({ path: shots + '/edit-mobile.png' });
    await mobile.close();

    // ---------------- Guest (sample) read-only ----------------
    const guest = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const gpage = await guest.newPage();
    gpage.setDefaultTimeout(15000);
    await gpage.route('https://challenges.cloudflare.com/**', (route) => route.fulfill({
      contentType: 'application/javascript',
      body: 'window.turnstile={render:function(el,opts){el.setAttribute("data-stub-widget","1");setTimeout(function(){opts.callback("good-token")},60);return "stub-1"},reset:function(){},remove:function(){}};',
    }));
    await gpage.goto(origin);
    await gpage.getByText('仕事が変わる。', { exact: true }).waitFor({ timeout: 30000 });
    await gpage.getByRole('button', { name: 'デモを体験する', exact: true }).click();
    await gpage.getByRole('button', { name: 'アカウントメニュー' }).waitFor({ timeout: 30000 });
    await gpage.locator('.sb-portal-home').waitFor({ timeout: 30000 });
    await gpage.locator('.sb-approw').filter({ hasText: '案件管理' }).first().click();
    await gpage.locator('.sb-records-head h1').waitFor();
    await openRow(gpage, 0);
    await gpage.locator('.sb-detail-head h1').waitFor();
    check('guest: no edit action on the detail header',
      (await gpage.locator('.sb-detail-head').getByRole('button', { name: '編集', exact: true }).count()) === 0);
    await gpage.getByRole('button', { name: 'その他の操作' }).first().click();
    await gpage.waitForTimeout(400);
    check('guest: menu offers print only (no reuse, no trash)',
      (await gpage.getByRole('menuitem', { name: '印刷' }).count()) === 1
      && (await gpage.getByRole('menuitem', { name: 'ごみ箱へ移動' }).count()) === 0
      && (await gpage.getByRole('menuitem', { name: '新規レコードとして再利用' }).count()) === 0);
    await gpage.screenshot({ path: shots + '/detail-guest-desktop.png' });
    await guest.close();
  } finally {
    await browser.close();
  }
  const failed = results.filter(({ ok }) => !ok).length;
  console.log(`B5 PROBE: ${results.length - failed}/${results.length} checks passed`);
})();
