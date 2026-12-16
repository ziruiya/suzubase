/* B0 acceptance probe: screenshots, key-path clicks, control metrics. */
const { chromium } = require('playwright');
const fs = require('fs');
const OUT = '/root/dev/suzubase-uib0/b0-shots';
fs.mkdirSync(OUT, { recursive: true });
const BASE = process.env.B0_BASE || 'http://127.0.0.1:5174';
const log = [];
const check = (name, ok, detail = '') => { log.push({ name, ok: !!ok, detail }); };

(async () => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const gotoView = async (hash) => {
    await page.goto(BASE + '/' + hash, { waitUntil: 'load' });
    await page.waitForSelector('.sb-root', { timeout: 15000 });
    await page.waitForTimeout(600);
  };

  /* ---- components view ---- */
  await gotoView('#/design-system');
  check('components renders', await page.locator('.sb-btn-primary').count() > 0);
  const emojiIcons = await page.evaluate(() => {
    const text = document.querySelector('.sb-root')?.textContent ?? '';
    return /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(text.replace(/[\u2190-\u21FF\u25A0-\u25FF]/g, ''));
  });
  check('no emoji glyphs in sample page', !emojiIcons);
  const tiers = await page.evaluate(() => {
    const variants = new Set();
    document.querySelectorAll('.sb-btn').forEach((b) => {
      for (const c of b.classList) if (c.startsWith('sb-btn-') && c !== 'sb-btn-lg') variants.add(c);
    });
    return [...variants].sort();
  });
  check('button tiers exactly 3 + danger', JSON.stringify(tiers) === JSON.stringify(['sb-btn-danger', 'sb-btn-primary', 'sb-btn-secondary', 'sb-btn-text']), tiers.join(','));
  const btnH = await page.locator('.sb-btn-primary').first().evaluate((e) => e.getBoundingClientRect().height);
  check('primary button height 36 (desktop)', btnH === 36, String(btnH));
  const ibtn = await page.locator('.sb-ibtn').first().evaluate((e) => { const r = e.getBoundingClientRect(); return [r.width, r.height]; });
  check('icon button 36x36 (desktop)', ibtn[0] === 36 && ibtn[1] === 36, ibtn.join('x'));
  await page.screenshot({ path: OUT + '/components-1440-full.png', fullPage: true });
  await page.screenshot({ path: OUT + '/components-1440x900.png' });

  /* tabs click */
  await page.getByRole('tab', { name: '契約済' }).click();
  check('tab click selects', await page.getByRole('tab', { name: '契約済' }).getAttribute('aria-selected') === 'true');
  /* table checkbox toggles selection surface */
  const row3 = page.locator('.sb-table tbody tr').nth(2);
  await row3.locator('.sb-checkbox').click();
  check('row select toggles .sb-selected', await row3.evaluate((e) => e.classList.contains('sb-selected')));
  /* pagination click */
  await page.locator('.sb-pagination .sb-page', { hasText: /^2$/ }).first().click();
  const cur = await page.locator('.sb-pagination .sb-page[aria-current="page"]').first().textContent();
  check('pagination click moves current', cur?.trim() === '2', cur ?? '');

  /* danger modal gate */
  await page.getByRole('button', { name: '危険な操作ダイアログを開く' }).click();
  await page.waitForSelector('.sb-modal');
  const del = page.getByRole('dialog').getByRole('button', { name: '削除する' });
  check('danger action disabled before gate', await del.isDisabled());
  await page.locator('#ds-d-name').fill('営業部');
  await page.getByRole('checkbox', { name: '削除の影響を理解しました' }).click();
  check('danger action enabled after name+check', !(await del.isDisabled()));
  await page.screenshot({ path: OUT + '/components-danger-modal.png' });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  check('modal closes on Escape', (await page.locator('.sb-modal').count()) === 0);
  /* normal modal */
  await page.getByRole('button', { name: '確認ダイアログを開く' }).click();
  await page.waitForSelector('.sb-modal');
  await page.getByRole('button', { name: '複製する' }).click();
  await page.waitForTimeout(300);
  check('normal modal confirm closes', (await page.locator('.sb-modal').count()) === 0);

  /* ---- shell view (workspace yellow surface) ---- */
  await gotoView('#/design-system/shell');
  await page.screenshot({ path: OUT + '/shell-1440x900.png' });
  check('shell current nav is 顧客管理', await page.locator('.sb-nav-item[aria-current="page"]').textContent().then((s) => s.includes('顧客管理')));
  await page.locator('.sb-nav-item', { hasText: '物件' }).click();
  check('shell nav click moves current', await page.locator('.sb-nav-item[aria-current="page"]').textContent().then((s) => s.includes('物件')));
  await page.getByRole('tab', { name: '契約済' }).click();
  check('shell tab click selects', await page.getByRole('tab', { name: '契約済' }).getAttribute('aria-selected') === 'true');
  const shellBtnH = await page.getByRole('button', { name: /レコードを追加/ }).evaluate((e) => e.getBoundingClientRect().height);
  check('shell primary height 36', shellBtnH === 36, String(shellBtnH));

  /* ---- landing view (public gate yellow surface) ---- */
  await gotoView('#/design-system/landing');
  await page.screenshot({ path: OUT + '/landing-1440x900.png' });
  check('landing primary is graphite', await page.locator('.sb-btn-primary').first().evaluate((e) => getComputedStyle(e).backgroundColor) === 'rgb(34, 37, 34)');

  /* ---- mobile viewports ---- */
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoView('#/design-system/shell-m');
  await page.screenshot({ path: OUT + '/shellm-390x844.png' });
  check('mobile bottom bar present', (await page.locator('.sb-bottombar-item').count()) === 4);
  check('mobile current tab marker', await page.locator('.sb-bottombar-item[aria-current="page"]').textContent().then((s) => s.includes('スペース')));
  const touchBtn = await page.getByRole('button', { name: /追加/ }).first().evaluate((e) => e.getBoundingClientRect().height);
  check('mobile primary touch height >=44', touchBtn >= 44, String(touchBtn));
  await gotoView('#/design-system/landing');
  await page.screenshot({ path: OUT + '/landing-390x844.png' });
  await gotoView('#/design-system');
  await page.screenshot({ path: OUT + '/components-390-full.png', fullPage: true });

  await browser.close();
  const failed = log.filter((r) => !r.ok);
  console.log(JSON.stringify({ total: log.length, passed: log.length - failed.length, failed, log }, null, 2));
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
