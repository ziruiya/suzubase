const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { createApp, expectRequest, login, provision, publish } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const translations = {
  ja: {
    tab: 'ビュー', language: '言語', name: '一覧の名前', choose: '一覧を選ぶ', add: '列を追加', width: '列の幅',
    removeColumn: '列を外す', drag: '列をドラッグして移動', up: '上へ移動', down: '下へ移動',
    sorts: '並び順', addSort: '並び順を追加', sortField: '並べ替える項目', direction: '向き', removeSort: '並び順を外す',
    filters: '絞り込み', addFilter: '条件を追加', filterField: '絞り込む項目', operator: '条件', value: '値',
    from: '範囲の始まり', to: '範囲の終わり', match: '条件の組み合わせ', any: 'いずれか満たす', removeFilter: '条件を外す',
    contains: '含む', range: '〜から〜まで', optionAny: 'いずれかを含む', descending: '大きい値から',
    summaries: '集計行', sum: '合計', count: '件数', save: '一覧を下書きに保存', saved: '下書きに保存しました。',
    defaultView: '最初に表示する', publish: '変更を確認して公開', published: '下書きを確認して公開しました。',
    copy: '一覧を複製', copySuffix: '（コピー）', delete: '一覧を削除', confirm: '一覧の削除を確定',
    preview: '一覧のプレビュー', record: 'レコード', back: 'レコード一覧に戻る', settings: '設定', other: 'その他',
  },
  zh: {
    tab: '视图', language: '语言', name: '列表名称', choose: '选择列表', add: '添加列', width: '列宽',
    removeColumn: '移除列', drag: '拖动以移动列', up: '上移', down: '下移',
    sorts: '排序', addSort: '添加排序', sortField: '排序字段', direction: '方向', removeSort: '移除排序',
    filters: '筛选', addFilter: '添加条件', filterField: '筛选字段', operator: '条件', value: '值',
    from: '起始值', to: '结束值', match: '条件组合', any: '满足任一条件', removeFilter: '移除条件',
    contains: '包含', range: '从…到…', optionAny: '包含任一选项', descending: '数值从大到小',
    summaries: '汇总行', sum: '合计', count: '计数', save: '保存列表到草稿', saved: '已保存到草稿。',
    defaultView: '设为默认列表', publish: '检查并发布更改', published: '草稿已检查并发布。',
    copy: '复制列表', copySuffix: '（副本）', delete: '删除列表', confirm: '确认删除列表',
    preview: '列表预览', record: '记录', back: '返回记录列表', settings: '设置', other: '其他',
  },
};

for (const [language, text] of Object.entries(translations)) {
  test('DS-4 list designer and runtime (' + language + ')', { timeout: 120_000 }, async () => {
    const owner = await provision({ isAdmin: true });
    const token = await login(owner);
    const app = await createApp(token, 'ds4-' + language);
    const call = (status, path, method, body) => expectRequest(status, '/apps/' + app.id + path, { token, method, body });
    const field = (code, name, type, extra = {}) => call(201, '/fields', 'POST', { code, name, type, ...extra });
    const title = await field('label', 'Title', 'text', { searchMode: 'customer-id' });
    const amount = await field('amount', 'Amount', 'number');
    const units = await field('units', 'Units', 'number');
    const tags = await field('tags', 'Tags', 'multiselect', { options: [
      { value: 'red', label: 'Red' }, { value: 'blue', label: 'Blue' }, { value: 'green', label: 'Green' },
    ] });
    await publish(token, app.id);
    for (const [name, price, quantity, options] of [
      ['key A', '10', '2', ['red']], ['key B', '20', '3', ['blue']], ['other', '15', '4', ['red']],
      ['key D', '40', '5', ['red']], ['key E', '12', '6', ['green']], ['key F', '20', '8', ['red', 'blue']],
    ]) {
      await call(201, '/records', 'POST', { data: { [title.fieldId]: name, [amount.fieldId]: price,
        [units.fieldId]: quantity, [tags.fieldId]: JSON.stringify(options) } });
    }

    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
    try {
      const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
      page.setDefaultTimeout(10000);
      const button = (name, root = page) => root.getByRole('button', { name, exact: true });
      const label = (name, root = page) => root.getByLabel(name, { exact: true });
      const group = (name) => page.getByRole('group', { name, exact: true });
      const allCards = (root = page) => root.locator('.record-card');
      const column = ({ fieldId }) => page.locator('[data-view-column="' + fieldId + '"]');
      const waitSaved = () => page.getByText(text.saved, { exact: true }).waitFor();
      const rows = (root = page) => allCards(root).locator('.record-link');
      const tableRows = (root = page) => root.locator('.sb-rtable tbody tr');
      const cellTexts = async (root = page) => tableRows(root).evaluateAll((trs) => trs.map((tr) =>
        [...tr.querySelectorAll('td')].filter((td) => !td.classList.contains('sb-rtable-check'))
          .map((td) => (td.textContent ?? '').trim())));
      const rowRecordNos = async (root = page) => tableRows(root).evaluateAll((trs) => trs.map((tr) => {
        const label = tr.querySelector('td.sb-rtable-check [aria-label]')?.getAttribute('aria-label') ?? '';
        const match = label.match(/\d+/);
        return match ? match[0] : '';
      }));
      const filteredName = language === 'ja' ? '対象の一覧' : '筛选后的列表';

      await page.goto(origin);
      await label('メールアドレス').fill(owner.email);
      await label('パスワード').fill(owner.password);
      await button('ログイン').click();
      await page.locator('.sb-approw').filter({ hasText: 'Orders' }).click();
      await tableRows().first().waitFor();
      const legacyRows = await cellTexts();
      assert.equal(legacyRows.length, 6);
      await button('その他').click();
      await page.getByRole('menuitem', { name: '設定', exact: true }).click();
      await button('ビュー').click();
      await label('言語').selectOption(language);
      await button(text.tab).waitFor();

      await label(text.name).fill(filteredName);
      for (const item of [title, units, amount, tags]) await label(text.add).selectOption(item.fieldId);
      await button(text.removeColumn + ' Tags').click();
      await button(text.up + ' Units').click();
      await button(text.down + ' Units').focus();
      await page.keyboard.press('Enter');
      await column(amount).getByLabel(text.drag + ' Amount').dragTo(column(title).locator('strong'));
      assert.deepEqual(await page.locator('[data-view-column] strong').allTextContents(), ['Amount', 'Title', 'Units']);
      await label(text.width, column(amount)).selectOption('260');
      await label(text.width, column(units)).selectOption('100');

      const sorting = group(text.sorts);
      await button(text.addSort, sorting).click();
      await label(text.sortField, sorting).first().selectOption(units.fieldId);
      await button(text.addSort, sorting).click();
      await label(text.sortField, sorting).nth(1).selectOption(amount.fieldId);
      await label(text.direction, sorting).nth(1).selectOption('desc');
      await button(text.up, sorting).nth(1).click();
      await sorting.getByText('Amount · ' + text.descending, { exact: true }).waitFor();
      await button(text.addSort, sorting).click();
      assert.equal(await button(text.addSort, sorting).isDisabled(), true);
      await button(text.removeSort, sorting).nth(2).click();

      const filters = group(text.filters);
      await button(text.addFilter, filters).click();
      await label(text.filterField, filters).nth(0).selectOption(title.fieldId);
      await label(text.operator, filters).nth(0).selectOption({ label: text.contains });
      await label(text.value, filters).fill('key');
      await button(text.addFilter, filters).click();
      await label(text.filterField, filters).nth(1).selectOption(amount.fieldId);
      await label(text.operator, filters).nth(1).selectOption({ label: text.range });
      await label(text.from, filters).fill('10');
      await label(text.to, filters).fill('25');
      await button(text.addFilter, filters).click();
      await label(text.filterField, filters).nth(2).selectOption(tags.fieldId);
      await label(text.operator, filters).nth(2).selectOption({ label: text.optionAny });
      const options = filters.getByRole('group', { name: text.value, exact: true });
      await label('Red', options).check();
      await label('Blue', options).check();
      await button(text.addFilter, filters).click();
      await button(text.removeFilter, filters).nth(3).click();

      await label('Amount', group(text.summaries)).selectOption({ label: text.sum });
      await label('Units', group(text.summaries)).selectOption({ label: text.count });
      const preview = page.getByRole('region', { name: text.preview, exact: true });
      const rowNames = (numbers) => numbers.map((number) => text.record + ' ' + number);
      await label(text.match, filters).selectOption({ label: text.any });
      await button(text.record + ' 4', preview).waitFor();
      assert.equal(await rows(preview).count(), 6);
      await label(text.match, filters).selectOption('all');

      async function assertRendered(root) {
        const total = root.locator('dl.list-totals');
        await total.getByText('Amount · ' + text.sum, { exact: true }).waitFor();
        await total.getByText('50', { exact: true }).waitFor();
        const first = allCards(root).first();
        assert.deepEqual(await rows(root).allTextContents(), rowNames([2, 6, 1]));
        assert.deepEqual(await first.locator('dt').allTextContents(), ['Amount', 'Title', 'Units']);
        assert.deepEqual(await first.locator('dl > div').evaluateAll((nodes) => nodes.map((node) => node.style.flexBasis)), ['260px', '160px', '100px']);
        assert.deepEqual(await first.locator('dl > div').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().width)), [260, 160, 100]);
        // XM1S-P3-1: the totals node unmounts and remounts between
        // renders, so a one-shot sample can catch it mid-remount
        // (empty or partial). Wait until two consecutive samples,
        // 250ms apart, agree on the full pair before asserting.
        let previous = null;
        const totalsDeadline = Date.now() + 15_000;
        for (;;) {
          const dd = await total.locator('dd').allTextContents();
          if (dd.length === 2 && previous !== null && dd.join('|') === previous.join('|')) break;
          previous = dd;
          assert.ok(Date.now() < totalsDeadline, 'list totals did not stabilize: ' + JSON.stringify(dd));
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        assert.deepEqual(await total.locator('dd').allTextContents(), ['50', '3']);
        assert.equal(await total.getByText('Units · ' + text.count, { exact: true }).count(), 1);
        return first.locator('dl').innerHTML();
      }
      async function assertRuntimeRendered() {
        const agg = page.locator('.sb-records-agg');
        await agg.waitFor();
        const aggText = await agg.innerText();
        assert.match(aggText, /Amount/);
        assert.match(aggText, /Units/);
        assert.ok(aggText.includes('50'), 'runtime total for Amount: ' + aggText);
        assert.ok(aggText.includes('3'), 'runtime total for Units: ' + aggText);
        const heads = await page.locator('.sb-rtable thead th:not(.sb-rtable-check)').allTextContents();
        assert.deepEqual(heads.map((head) => head.trim()), ['Amount', 'Title', 'Units']);
        const cells = await cellTexts();
        assert.deepEqual(cells.map((row) => row[1]), ['key B', 'key F', 'key A']);
        assert.deepEqual(cells[0], ['20', 'key B', '3']);
        const widths = await page.locator('.sb-rtable thead th:not(.sb-rtable-check)')
          .evaluateAll((nodes) => nodes.map((node) => node.style.width));
        assert.deepEqual(widths, ['260px', '160px', '100px']);
      }
      const previewColumns = await assertRendered(preview);
      await button(text.save).click();
      await waitSaved();
      const firstId = await label(text.choose).inputValue();
      await button(text.defaultView).click();
      await waitSaved();
      await button(text.copy).click();
      await waitSaved();
      const copyId = await label(text.choose).inputValue();
      assert.notEqual(copyId, firstId);
      assert.equal(await label(text.name).inputValue(), filteredName + text.copySuffix);
      await button(text.delete).click();
      await button(text.confirm).click();
      await waitSaved();
      await label(text.name).fill('All amounts');
      await label(text.add).selectOption(amount.fieldId);
      await button(text.save).click();
      await waitSaved();
      const secondId = await label(text.choose).inputValue();
      const formField = await field('extra', 'Extra', 'text');
      const draft = await call(200, '/draft');
      assert.equal(draft.defaultId, firstId);
      assert.deepEqual(draft.views.map(({ id }) => id), [firstId, secondId]);
      assert.equal(draft.fields.some(({ fieldId }) => fieldId === formField.fieldId), true);
      const beforePublish = await call(200, '');
      assert.deepEqual(beforePublish.views, []);
      assert.equal(beforePublish.fields.some(({ fieldId }) => fieldId === formField.fieldId), false);

      await button(text.back).click();
      // The plain runtime list is a table now; compare cell texts (the
      // selection checkbox label is localized, the cells are not).
      assert.deepEqual(await cellTexts(), legacyRows);
      await button(text.other).click();
      await page.getByRole('menuitem', { name: text.settings, exact: true }).click();
      await button(text.tab).click();
      await button(text.publish).click();
      await page.getByText(text.published, { exact: true }).waitFor();
      await button(text.back).click();
      const firstTab = page.getByRole('tab', { name: filteredName, exact: true });
      await firstTab.waitFor();
      assert.equal(await firstTab.getAttribute('aria-selected'), 'true');
      const publishedApp = await call(200, '');
      assert.equal(publishedApp.schemaVersion, draft.version);
      assert.equal(publishedApp.fields.some(({ fieldId }) => fieldId === formField.fieldId), true);
      await assertRuntimeRendered();
      await page.getByRole('tab', { name: 'All amounts', exact: true }).click();
      await tableRows().filter({ hasText: '40' }).waitFor();
      assert.deepEqual(await rowRecordNos(), ['1', '2', '3', '4', '5', '6']);
      await firstTab.click();
      await assertRuntimeRendered();

      let after = '';
      const paginated = [];
      for (let index = 0; index < 3; index++) {
        const result = await call(200, '/records?limit=1&view=' + firstId + (after ? '&after=' + after : ''));
        paginated.push(...result.items.map(({ recordNo }) => recordNo));
        after = result.nextCursor;
      }
      assert.deepEqual(paginated, ['2', '6', '1']);
      assert.equal(after, null);
      const search = await call(200, '/records/search?' + new URLSearchParams({
        field: title.fieldId, query: 'key B', mode: 'exact', view: firstId,
      }));
      assert.deepEqual(search.items.map(({ recordNo }) => recordNo), ['2']);
      assert.deepEqual(search.totals.summaries.map(({ value }) => value), ['20', '1']);

      await button(text.other).click();
      await page.getByRole('menuitem', { name: text.settings, exact: true }).click();
      await button(text.tab).click();
      await label(text.choose).selectOption(firstId);
      await label(text.name).fill('Unpublished rename');
      await button(text.save).click();
      await waitSaved();
      assert.equal((await call(200, '/draft')).views[0].name, 'Unpublished rename');
      await button(text.back).click();
      assert.equal(await page.getByRole('tab', { name: filteredName, exact: true }).getAttribute('aria-selected'), 'true');
      await assertRuntimeRendered();
    } finally {
      await browser.close();
    }
  });
}
