// B4 acceptance probe (not a suite test): record list surface (R3 §2.5,
// M-38..M-46) — title row with bell icon-button, view tabs, toolbar with
// count + removable chips, overflow menu, quick search (D-07: exact match
// on the name-searchable field via the existing API), detail search with
// full method labels, aggregate band (D-08: whole-view scope, field-
// faithful formatting), desktop table (40px rows, sticky header/title
// column, status column, numeric alignment), mobile summary cards,
// cursor pager. Runs against the self-built stack (API 3131 / web 5194).
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { provision, login } = require('./packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5194';
const apiBase = process.env.TEST_API_URL ?? 'http://127.0.0.1:3131';
const shots = __dirname + '/exceed-evidence/ui-b4/shots';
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
  // Two entry variants: the plain stack lands on the login card directly;
  // a sample-site stack shows a landing with a login link first.
  const link = page.locator('.sb-loginlink');
  const card = page.locator('.sb-logincard');
  await Promise.race([link.waitFor({ timeout: 15000 }).catch(() => {}), card.waitFor({ timeout: 15000 }).catch(() => {})]);
  if (await link.count() === 1 && await card.count() === 0) await link.click();
  await card.waitFor();
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await page.locator('.sb-loginform').getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.locator('.sb-logincard').waitFor({ state: 'detached' });
  await page.waitForTimeout(600);
}
async function openApp(page, name) {
  const card = page.locator('.app-card').filter({ hasText: name }).first();
  try {
    await card.waitFor({ timeout: 6000 });
  } catch {
    // The shell can restore the previous screen after login; go home first.
    await page.getByText('ホーム', { exact: true }).first().click().catch(() => {});
    await page.waitForTimeout(1200);
  }
  try {
    await card.waitFor({ timeout: 20000 });
  } catch {
    const cards = await page.locator('.app-card').allInnerTexts().catch(() => []);
    console.log('DIAG openApp(' + name + ') cards=' + JSON.stringify(cards));
    console.log('DIAG body=' + (await page.locator('body').innerText()).slice(0, 300).replace(/\n/g, '/'));
    throw new Error('app card not found: ' + name);
  }
  await card.click();
  await page.locator('.sb-records-head h1').waitFor();
  await page.waitForTimeout(500);
}

const NAMES = Array.from({ length: 12 }, (_, i) => '顧客' + String(i + 1).padStart(2, '0'));
const BMIN = [40, 60, 80, 100, 120, 140, 160, 180, 200, 220, 240, 260];
const BMAX = [100, 150, 200, 250, 300, 350, 400, 450, 500, 550, 600, 650];
const PRICE = [100.1111, 200.2222, 300.3333, 400.4444, 500.5555, 600.6666, 700.7777, 800.8888, 900.9999, 1000.1111, 1100.2222, 1200.3333];

(async () => {
  const admin = await provision({ isAdmin: true, canCreateApps: true });
  const token = await login(admin);

  // --- Fixture: customers app -------------------------------------------
  const app = await api(token, 'POST', '/apps', { code: 'customers', name: '顧客管理' }, 201);
  const base = '/apps/' + app.id;
  await api(token, 'PATCH', base + '/settings', { inlineEditEnabled: true });
  const field = async (body) => (await api(token, 'POST', base + '/fields', body, 201));
  const fName = await field({ code: 'name', name: '顧客名', type: 'text', searchMode: 'name' });
  const fEmail = await field({ code: 'email', name: 'メール', type: 'email' });
  const fMin = await field({ code: 'budget_min', name: '予算下限（万円）', type: 'number' });
  const fMax = await field({ code: 'budget_max', name: '予算上限（万円）', type: 'number' });
  const fPrice = await field({ code: 'price', name: '単価', type: 'number', attributes: { decimalPlaces: 4, thousandsSeparator: true, unit: { symbol: '円', position: 'suffix' } } });
  const fOwner = await field({ code: 'owner', name: '担当者', type: 'user' });
  await api(token, 'POST', base + '/publish', undefined, 201);
  for (let i = 0; i < 12; i += 1) {
    await api(token, 'POST', base + '/records', {
      data: {
        [fName.fieldId]: NAMES[i],
        [fEmail.fieldId]: 'user' + String(i + 1).padStart(2, '0') + '@example.jp',
        [fMin.fieldId]: String(BMIN[i]),
        [fMax.fieldId]: String(BMAX[i]),
        [fPrice.fieldId]: String(PRICE[i]),
        [fOwner.fieldId]: admin.userId,
      },
    }, 201);
  }
  // Designed view with its own summary set (D-08 view-scope aggregates).
  const draft = await api(token, 'POST', base + '/draft/views', {
    name: '集計ビュー',
    columns: [
      { fieldId: fName.fieldId, width: 200 },
      { fieldId: fMax.fieldId, width: 140 },
      { fieldId: fPrice.fieldId, width: 140 },
      { fieldId: fOwner.fieldId, width: 140 },
    ],
    conditions: [],
    list: {
      sorts: [], filters: [], match: 'all',
      summaries: [
        { fieldId: fMax.fieldId, method: 'sum' },
        { fieldId: fPrice.fieldId, method: 'average' },
      ],
    },
  }, 201);
  await api(token, 'POST', base + '/publish', undefined, 201);
  check('fixture: designed view created', draft.views.some((v) => v.name === '集計ビュー'));

  // --- Fixture: bulk app (pager) ----------------------------------------
  const bulk = await api(token, 'POST', '/apps', { code: 'bulk', name: '大量データ' }, 201);
  const bBase = '/apps/' + bulk.id;
  const bName = await api(token, 'POST', bBase + '/fields', { code: 'name', name: '名称', type: 'text', searchMode: 'name' }, 201);
  await api(token, 'POST', bBase + '/publish', undefined, 201);
  for (let i = 0; i < 55; i += 1) {
    await api(token, 'POST', bBase + '/records', { data: { [bName.fieldId]: '行' + String(i + 1).padStart(2, '0') } }, 201);
  }
  // --- Fixture: empty app ------------------------------------------------
  const empty = await api(token, 'POST', '/apps', { code: 'empty', name: '空アプリ' }, 201);
  await api(token, 'POST', '/apps/' + empty.id + '/fields', { code: 'name', name: '名称', type: 'text' }, 201);
  await api(token, 'POST', '/apps/' + empty.id + '/publish', undefined, 201);

  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await uiLogin(page, admin);
  await openApp(page, '顧客管理');

  // --- Title row (M-44) ---------------------------------------------------
  check('head: app name h1', (await page.locator('.sb-records-head h1').innerText()) === '顧客管理');
  check('head: bell icon-button (M-44)', (await page.getByRole('button', { name: 'アプリの通知設定', exact: true }).count()) === 1);
  check('head: no full-width notification button', (await page.getByRole('button', { name: 'アプリ通知', exact: true }).count()) === 0);
  check('head: add-record primary present', (await page.getByRole('button', { name: 'レコードを追加', exact: true }).count()) === 1);

  // --- Table (M-40/M-45) --------------------------------------------------
  const table = page.locator('.sb-rtable');
  await table.waitFor();
  const headers = await page.locator('.sb-rtable thead th').allInnerTexts();
  check('table: legacy columns = all fields', ['顧客名', 'メール', '予算下限（万円）', '予算上限（万円）', '単価', '担当者'].every((h) => headers.some((x) => x.includes(h))), headers.join('|'));
  const rowCount = await page.locator('.sb-rtable tbody tr').count();
  check('table: 12 rows', rowCount === 12, String(rowCount));
  const rowBox = await page.locator('.sb-rtable tbody tr').first().boundingBox();
  check('table: row height 40px', rowBox !== null && rowBox.height >= 38 && rowBox.height <= 44, rowBox ? String(rowBox.height) : 'none');
  const numAlign = await page.locator('.sb-rtable tbody tr').first().locator('td.sb-cell-num').first().evaluate((el) => getComputedStyle(el).textAlign);
  check('table: numeric cells right-aligned', numAlign === 'right', numAlign);
  const titleWeight = await page.locator('.sb-rtable tbody tr').first().locator('td.sb-cell-title').evaluate((el) => getComputedStyle(el).fontWeight);
  check('table: title cell semibold', Number(titleWeight) >= 600, titleWeight);

  // Single vertical scroller (M-41销账 evidence; the sticky-header half is
  // exercised on the 50-row bulk app below, where the shell really scrolls).
  const vScrollers = await page.evaluate(() => {
    const out = [];
    document.querySelectorAll('.sb-app-scroll *').forEach((el) => {
      const cs = getComputedStyle(el);
      if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 2) {
        out.push(el.className);
      }
    });
    return out;
  });
  check('list: single vertical scroller (M-41)', vScrollers.length === 0, vScrollers.join(','));

  // --- Toolbar count + aggregate band (D-08 legacy) -----------------------
  check('toolbar: count on the toolbar row (M-46)', (await page.locator('.sb-records-count').innerText()).includes('12'));
  const aggText = await page.locator('.sb-records-agg').innerText();
  check('agg(legacy): budget_max sum/avg', aggText.includes('4,500') && aggText.includes('375'), aggText.replace(/\n/g, ' / ').slice(0, 160));
  check('agg(legacy): budget_min sum/avg', aggText.includes('1,800') && aggText.includes('150'));
  check('agg(D-08): price sum keeps 4 decimals + unit', /7,805\.6661円/.test(aggText), aggText.replace(/\n/g, ' / ').slice(0, 200));
  check('agg(D-08): price average keeps 4 decimals + unit', /650\.4722円/.test(aggText));

  // --- Overflow menu (M-39) ------------------------------------------------
  await page.getByRole('button', { name: 'その他', exact: true }).click();
  await page.locator('.sb-listmenu').waitFor();
  const menuText = await page.locator('.sb-listmenu').innerText();
  check('menu: print/csv/bulk/charts/ai reachable', ['一覧を印刷', 'CSV エクスポート', '一括編集', 'グラフ', 'AI ツール'].every((x) => menuText.includes(x)), menuText.replace(/\n/g, '/'));
  await page.screenshot({ path: shots + '/records-menu.png' });
  await page.locator('.sb-listmenu').getByRole('menuitem', { name: 'CSV エクスポート', exact: true }).click();
  await page.waitForTimeout(400);
  const exportPanel = page.locator('.sb-records-detailsearch').last();
  check('menu: CSV export panel opens with options', await exportPanel.isVisible() && (await exportPanel.locator('select').count()) >= 1);
  // Close the export panel through the same menu item (toggle).
  await page.getByRole('button', { name: 'その他', exact: true }).click();
  await page.locator('.sb-listmenu').getByRole('menuitem', { name: 'CSV エクスポート', exact: true }).click();
  await page.waitForTimeout(300);

  // --- Selection + bulk edit rows ------------------------------------------
  await page.getByRole('checkbox', { name: '顧客01を選択' }).check();
  await page.waitForTimeout(300);
  check('selection: caption shows 1 selected', (await page.locator('.sb-records-toolbar').innerText()).includes('1件選択中'));
  check('selection: row marked', await page.locator('.sb-rtable tbody tr').first().evaluate((el) => el.className.includes('sb-selected')));
  await page.getByRole('button', { name: 'その他', exact: true }).click();
  await page.locator('.sb-listmenu').getByRole('menuitem', { name: '一括編集', exact: true }).click();
  await page.waitForTimeout(500);
  check('bulk edit: panel opens for selected rows', (await page.locator('body').innerText()).includes('一括編集'));
  await page.keyboard.press('Escape');
  await page.getByRole('checkbox', { name: '顧客01を選択' }).uncheck();
  await page.waitForTimeout(300);

  // --- Inline edit (desktop table) ------------------------------------------
  // Column order in the rendered table: [check, 予算上限, 予算下限, メール,
  // 顧客名, 担当者, 単価]; row 2 is 顧客02 with 予算上限 = 150.
  const maxCell = page.locator('.sb-rtable tbody tr').nth(1).locator('td').nth(1);
  await maxCell.locator('.inline-value').dblclick();
  await page.waitForTimeout(500);
  const editor = page.locator('.sb-rtable tbody tr').nth(1).locator('td').nth(1).locator('input, select, textarea').first();
  check('inline edit: editor opens on double-click (no navigation)', (await editor.count()) === 1 && (await page.locator('.sb-rtable').count()) === 1);
  if (await editor.count() === 1) {
    await editor.fill('999');
    await page.locator('.sb-rtable tbody tr').nth(1).getByRole('button', { name: '保存', exact: true }).click();
    await page.waitForTimeout(900);
    const after = await page.locator('.sb-rtable tbody tr').nth(1).locator('td').nth(1).innerText();
    check('inline edit: value saved', after.includes('999'), after);
    const cell2 = page.locator('.sb-rtable tbody tr').nth(1).locator('td').nth(1);
    await cell2.locator('.inline-value').dblclick();
    await page.waitForTimeout(500);
    const editor2 = page.locator('.sb-rtable tbody tr').nth(1).locator('td').nth(1).locator('input, select, textarea').first();
    await editor2.fill('150');
    await page.locator('.sb-rtable tbody tr').nth(1).getByRole('button', { name: '保存', exact: true }).click();
    await page.waitForTimeout(900);
  }

  // --- Quick search (D-07 exact) ---------------------------------------------
  const keyword = page.getByLabel('キーワード検索');
  await keyword.fill('顧客03');
  await keyword.press('Enter');
  await page.waitForTimeout(700);
  check('quick search: exact name hit = 1 row', (await page.locator('.sb-rtable tbody tr').count()) === 1);
  check('quick search: removable chip shows field + query', (await page.locator('.sb-records-toolbar').innerText()).includes('顧客名：顧客03'));
  await page.screenshot({ path: shots + '/records-search-chip.png' });
  await page.locator('.sb-records-toolbar').getByRole('button', { name: '検索条件をクリア', exact: true }).click();
  await page.waitForTimeout(700);
  check('quick search: chip clear restores 12 rows', (await page.locator('.sb-rtable tbody tr').count()) === 12);
  await keyword.fill('顧客0');
  await keyword.press('Enter');
  await page.waitForTimeout(700);
  const emptyText = await page.locator('body').innerText();
  check('quick search: partial query = honest no-match (D-07)', emptyText.includes('「顧客0」に一致するレコードがありません'));
  await page.locator('.sb-records-toolbar').getByRole('button', { name: '検索条件をクリア', exact: true }).click();
  await page.waitForTimeout(700);

  // --- Detail search -----------------------------------------------------------
  await page.getByRole('button', { name: '詳細検索', exact: true }).click();
  await page.locator('.sb-records-detailsearch').waitFor();
  const dsText = await page.locator('.sb-records-detailsearch').innerText();
  check('detail search: method label is explicit', dsText.includes('検索方法') && dsText.includes('詳細検索はこのアプリ内のレコードを対象に'), dsText.replace(/\n/g, '/').slice(0, 120));
  const modeOptions = await page.locator('.sb-records-detailsearch select[name="mode"] option').allInnerTexts();
  check('detail search: exact method named in full', modeOptions.some((x) => x.includes('完全一致')), modeOptions.join('/'));
  await page.screenshot({ path: shots + '/records-detail-search.png' });
  await page.locator('.sb-records-detailsearch select').first().selectOption({ label: 'メール' });
  await page.waitForTimeout(200);
  await page.locator('.sb-records-detailsearch input[name="query"]').fill('user05@example.jp');
  await page.locator('.sb-records-detailsearch').getByRole('button', { name: '検索', exact: true }).click();
  await page.waitForTimeout(700);
  check('detail search: email exact hit = 1 row', (await page.locator('.sb-rtable tbody tr').count()) === 1);
  await page.locator('.sb-records-toolbar').getByRole('button', { name: '検索条件をクリア', exact: true }).click();
  await page.waitForTimeout(700);
  await page.getByRole('button', { name: '詳細検索', exact: true }).click();
  await page.waitForTimeout(300);

  // --- View tabs + designed-view aggregates --------------------------------------
  await page.getByRole('tab', { name: '集計ビュー' }).click();
  await page.waitForTimeout(700);
  const dHeaders = await page.locator('.sb-rtable thead th').allInnerTexts();
  check('tabs: designed view columns apply', dHeaders.some((x) => x.includes('担当者')) && !dHeaders.some((x) => x.includes('予算下限')), dHeaders.join('|'));
  const dAgg = await page.locator('.sb-records-agg').innerText();
  check('agg(designed): view summaries only', dAgg.includes('4,500') && /650\.4722円/.test(dAgg) && !dAgg.includes('1,800'), dAgg.replace(/\n/g, ' / ').slice(0, 160));
  check('agg(designed): whole-view scope note', dAgg.includes('集計はこのビューの全12件を対象としています'));
  await page.screenshot({ path: shots + '/records-designed-view.png' });
  await page.getByRole('tab').first().click();
  await page.waitForTimeout(700);

  // --- Display switch ----------------------------------------------------------------
  await page.getByRole('button', { name: 'カード', exact: true }).click();
  await page.waitForTimeout(600);
  check('display: card mode renders grid, table unmounted', (await page.locator('.record-grid').count()) === 1 && (await page.locator('.sb-rtable').count()) === 0);
  await page.screenshot({ path: shots + '/records-cards-desktop.png' });
  await page.getByRole('button', { name: '表', exact: true }).click();
  await page.waitForTimeout(600);
  check('display: table mode restores table', (await page.locator('.sb-rtable').count()) === 1);
  await page.screenshot({ path: shots + '/records-table-desktop.png' });
  const yellow = await yellowRatio(page);
  check('yellow: records workspace <= 2%', yellow <= 0.02, yellow.toFixed(4));
  console.log('YELLOW_RATIO=' + yellow.toFixed(4));

  // --- Row click into detail ------------------------------------------------------------
  // Click lands on the cell body itself (not the inline-edit value span).
  await page.locator('.sb-rtable tbody tr').first().locator('td').nth(4).evaluate((el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await page.waitForTimeout(700);
  check('row click: detail opens for the record', (await page.locator('body').innerText()).includes('顧客01') && (await page.locator('.sb-rtable').count()) === 0);

  // --- Pager (fresh page: the session does not survive a full navigation) -------
  const page2 = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await uiLogin(page2, admin);
  await openApp(page2, '大量データ');
  check('pager: first page renders 50 rows', (await page2.locator('.sb-rtable tbody tr').count()) === 50);
  const pagerText1 = await page2.locator('.sb-records-pager').innerText();
  check('pager: range label 1-50 / 55', pagerText1.includes('1〜50件 / 55件'), pagerText1.replace(/\n/g, '/'));
  await page2.screenshot({ path: shots + '/records-pager.png' });
  // Sticky header against the shell's single scroll (M-41), on a list tall
  // enough to really scroll; also report the fit/overflow mode of the wrap.
  const sticky = await page2.evaluate(() => {
    const scroller = document.querySelector('.sb-app-scroll');
    const wrap = document.querySelector('.sb-rtable-wrap');
    const table = document.querySelector('.sb-rtable');
    const th = document.querySelector('.sb-rtable thead th');
    if (!scroller || !th) return null;
    scroller.scrollTop = 600;
    const c = scroller.getBoundingClientRect();
    const t = th.getBoundingClientRect();
    return {
      containerTop: Math.round(c.top), thTop: Math.round(t.top), scrollTop: scroller.scrollTop,
      fit: wrap ? wrap.className : 'no-wrap',
      tableW: table ? table.scrollWidth : -1, wrapW: wrap ? wrap.clientWidth : -1,
    };
  });
  check('table: header sticks while shell scrolls (M-41)', sticky !== null && sticky.scrollTop >= 400 && sticky.thTop >= sticky.containerTop - 1 && sticky.thTop <= sticky.containerTop + 48, JSON.stringify(sticky));
  await page2.evaluate(() => { document.querySelector('.sb-app-scroll').scrollTop = 0; });
  await page2.waitForTimeout(300);
  await page2.locator('.sb-records-pager').getByRole('button', { name: '次へ', exact: true }).click();
  await page2.waitForTimeout(800);
  check('pager: next appends to 55 rows', (await page2.locator('.sb-rtable tbody tr').count()) === 55);
  const pagerText2 = await page2.locator('.sb-records-pager').innerText();
  check('pager: range label 1-55 / 55, next exhausted', pagerText2.includes('1〜55件 / 55件') && !pagerText2.includes('次へ'), pagerText2.replace(/\n/g, '/'));
  // --- Empty state (fresh page) -------------------------------------------------------------------
  const page3 = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await uiLogin(page3, admin);
  await openApp(page3, '空アプリ');
  check('empty: no-records copy + add action', (await page3.locator('body').innerText()).includes('レコードがありません')
    && (await page3.getByRole('button', { name: 'レコードを追加', exact: true }).count()) >= 1);
  await page3.screenshot({ path: shots + '/records-empty.png' });

  // --- Mobile summary cards ----------------------------------------------------------------------
  const mob = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  await uiLogin(mob, admin);
  await openApp(mob, '顧客管理');
  const cards = mob.locator('.sb-sumcard');
  check('mobile: summary cards render (12)', (await cards.count()) === 12, String(await cards.count()));
  check('mobile: no table on narrow', (await mob.locator('.sb-rtable').count()) === 0);
  const firstCard = await cards.first().innerText();
  check('mobile: card title not repeated in field rows (M-42)', (firstCard.split('顧客01').length - 1) === 1, firstCard.replace(/\n/g, '/'));
  check('mobile: short add label', (await mob.getByRole('button', { name: '追加', exact: true }).count()) === 1);
  check('mobile: no horizontal overflow', await mob.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await mob.screenshot({ path: shots + '/records-mobile.png' });
  await mob.getByRole('button', { name: 'その他', exact: true }).click();
  await mob.locator('.sb-listmenu').waitFor();
  const mobMenu = await mob.locator('.sb-listmenu').innerText();
  check('mobile: view switch lives in the menu with current marked', mobMenu.includes('集計ビュー') && mobMenu.includes('✓'), mobMenu.replace(/\n/g, '/'));
  await mob.screenshot({ path: shots + '/records-mobile-menu.png' });

  await browser.close();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`B4 PROBE: ${results.length - failed}/${results.length} checks passed`);
})().catch((error) => { console.error(error); process.exit(1); });
