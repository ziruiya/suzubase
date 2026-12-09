const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { expectRequest, login, provision } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const templates = [
  {
    names: ['顧客管理', '客户管理'], count: 3,
    descriptions: ['会社名・担当者・取引段階などを管理', '管理公司名、负责人及交易阶段'],
    rows: [
      [['会社名', '公司名', 'text', 12, true]],
      [['担当者', '负责人', 'user', 6], ['電話番号', '电话号码', 'phone', 6]],
      [['メール', '邮箱', 'email', 6], ['業種', '行业', 'select', 6]],
      [['従業員数', '员工人数', 'number', 6], ['初回訪問日', '初次拜访日', 'date', 6]],
      [['取引段階', '交易阶段', 'radio', 12]],
      [['備考', '备注', 'multiline', 12]],
    ],
    group: ['取引情報', '交易信息'],
    options: { 業種: ['製造業', '卸売・小売', 'サービス', 'IT・通信', '建設・不動産', 'その他'], 取引段階: ['見込み', '交渉中', '契約済み'] },
  },
  {
    names: ['案件・商談管理', '案件商谈管理'], count: 3,
    descriptions: ['金額・確度・受注予定をひと目で', '一眼掌握金额、把握度和预计成交日'],
    rows: [
      [['案件名', '案件名', 'text', 12, true]],
      [['顧客名', '客户名', 'text', 6], ['担当者', '负责人', 'user', 6]],
      [['金額', '金额', 'number', 6], ['確度', '把握度', 'radio', 6]],
      [['受注予定日', '预计成交日', 'date', 6], ['状態', '状态', 'select', 6]],
      [['粗利率（%）', '毛利率（%）', 'number', 6], ['粗利', '毛利', 'calculation', 6]],
      [['商談メモ', '商谈备注', 'multiline', 12]],
      [['添付ファイル', '附件', 'attachment', 12]],
    ],
    group: ['詳細', '详情'],
    options: { 確度: ['高', '中', '低'], 状態: ['提案中', '見積提出', '交渉中', '受注', '失注'] },
  },
  {
    names: ['請求・入金管理', '请求与收款管理'], count: 2,
    descriptions: ['明細を入れるだけで合計まで自動', '录入明细即可自动计算合计金额'],
    rows: [
      [['請求番号', '请求编号', 'autoNumber', 6], ['請求先', '请求对象', 'text', 6, true]],
      [['請求日', '请求日', 'date', 6], ['支払期限', '付款期限', 'date', 6]],
      [['明細表', '明细表', 'table', 12]],
      [['合計金額', '合计金额', 'calculation', 6], ['入金状態', '收款状态', 'radio', 6]],
      [['備考', '备注', 'multiline', 12]],
    ],
    children: [['品目', '品目', 'text'], ['数量', '数量', 'number'], ['単価', '单价', 'number'], ['小計', '小计', 'calculation']],
    options: { 入金状態: ['未入金', '一部入金', '入金済み'] },
  },
  {
    names: ['日報', '日报'], count: 2,
    descriptions: ['今日の業務と明日の予定を書くだけ', '记录今天的工作和明天的安排'],
    rows: [
      [['日付', '日期', 'date', 6, true], ['報告者', '报告人', 'user', 6]],
      [['今日の業務', '今天的工作', 'multiline', 12, true]],
      [['明日の予定', '明天的安排', 'multiline', 12]],
      [['課題・連絡事項', '问题与联络事项', 'multiline', 12]],
      [['作業時間（時間）', '工作时间（小时）', 'number', 6]],
    ],
  },
  {
    names: ['タスク管理', '任务管理'], count: 3,
    descriptions: ['担当者・期限・進捗をシンプルに', '轻松管理负责人、期限和进度'],
    rows: [
      [['タスク名', '任务名', 'text', 12, true]],
      [['担当者', '负责人', 'user', 6], ['期限', '期限', 'date', 6]],
      [['優先度', '优先级', 'radio', 6], ['状態', '状态', 'select', 6]],
      [['進捗（%）', '进度（%）', 'number', 6], ['詳細', '详情', 'multiline', 6]],
    ],
    options: { 優先度: ['高', '中', '低'], 状態: ['未着手', '進行中', '完了'] },
  },
  {
    names: ['在庫管理', '库存管理'], count: 3,
    descriptions: ['在庫数と発注点をいつも把握', '随时掌握库存数和订货点'],
    rows: [
      [['商品名', '商品名', 'text', 12, true]],
      [['商品コード', '商品编号', 'text', 6], ['カテゴリ', '分类', 'select', 6]],
      [['在庫数', '库存数', 'number', 6, true], ['単位', '单位', 'text', 6]],
      [['発注点', '订货点', 'number', 6], ['保管場所', '存放地点', 'text', 6]],
      [['最終入庫日', '最后入库日', 'date', 6]],
    ],
    options: { カテゴリ: ['食品', '日用品', '備品', '機材', 'その他'] },
  },
  {
    names: ['問い合わせ管理', '咨询管理'], count: 2,
    descriptions: ['受付から回答までを追える', '跟踪从受理到回复的全过程'],
    rows: [
      [['受付日時', '受理时间', 'datetime', 6], ['種別', '类别', 'select', 6]],
      [['お名前・会社名', '姓名・公司名', 'text', 6, true], ['連絡先メール', '联系邮箱', 'email', 6]],
      [['内容', '内容', 'multiline', 12, true]],
      [['対応状態', '处理状态', 'radio', 6], ['担当者', '负责人', 'user', 6]],
      [['回答メモ', '回复备注', 'multiline', 12]],
    ],
    options: { 種別: ['質問', '要望', '不具合', 'その他'], 対応状態: ['未対応', '対応中', '完了'] },
  },
  {
    names: ['備品貸出管理', '物品借出管理'], count: 2,
    descriptions: ['誰が・いつ・何を借りているか', '查看谁在何时借出了什么物品'],
    rows: [
      [['備品名', '物品名', 'text', 6, true], ['分類', '分类', 'select', 6]],
      [['貸出先', '借出给', 'user', 6], ['貸出日', '借出日', 'date', 6]],
      [['返却予定日', '预计归还日', 'date', 6], ['返却済み', '已归还', 'checkbox', 6]],
      [['備考', '备注', 'multiline', 12]],
    ],
    options: { 分類: ['パソコン', 'モニタ', '工具', '周辺機器', 'その他'], 返却済み: ['返却済み'] },
  },
];

function assertMoney(field) {
  const { decimalPlaces, thousandsSeparator, unit } = field.attributes;
  assert.deepEqual({ decimalPlaces, thousandsSeparator, unit }, {
    decimalPlaces: 0, thousandsSeparator: true, unit: { symbol: '¥', position: 'prefix' },
  });
}

function verifyStructure(draft, template) {
  const fields = draft.version ? draft.fields : draft.publishedFields;
  const byId = new Map(fields.map((field) => [field.fieldId, field]));
  assert.equal(fields.length, template.rows.flat().length + Number(Boolean(template.group)));
  const names = fields.map(({ code }) => code);
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.every((code) => /^[a-z][a-z0-9_-]{0,63}$/.test(code)));
  assert.deepEqual(draft.formLayout.map(({ cells }) => cells.map(({ fieldId, width }) => {
    const { attributes, type, required } = byId.get(fieldId);
    return [attributes.labels.ja, attributes.labels.zh, type, width, required];
  })), template.rows.map((row) => row.map(([ja, zh, type, width, required = false]) => [ja, zh, type, width, required])));
  for (const [index, row] of draft.formLayout.entries()) {
    if (template.group && index >= template.rows.length - 2) {
      const group = byId.get(row.groupFieldId);
      assert.equal(group.layoutElement.kind, 'group');
      assert.deepEqual(Object.values(group.attributes.labels), template.group);
    } else assert.equal(row.groupFieldId, undefined);
  }
  for (const [name, labels] of Object.entries(template.options ?? {})) {
    assert.deepEqual(fields.find((field) => field.name === name).options.map(({ label }) => label), labels);
  }
  if (template.children) {
    const table = fields.find(({ type }) => type === 'table').table;
    assert.deepEqual(table.fields.map(({ attributes, type }) => [attributes.labels.ja, attributes.labels.zh, type]), template.children);
    assertMoney(table.fields[2]);
    assert.equal(fields.find(({ type }) => type === 'autoNumber').autoNumber.enabled, true);
  }
  const amount = fields.find(({ name }) => name === '金額');
  if (amount) assertMoney(amount);
  return Object.fromEntries(fields.map((field) => [field.name, field]));
}

test('DS-3 bilingual entry, eight layouts, sample opt-in, and customer and invoice record entry', async () => {
  const owner = await provision();
  const token = await login(owner);
  const get = (path) => expectRequest(200, path, { token });
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1200 } });
    page.setDefaultTimeout(12000);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const entry = page.locator('.designer-entry');
    const designer = page.locator('.form-designer');
    const canvas = designer.locator('.form-canvas');
    const legacy = 'form input[name="code"], form select[name="spaceId"], [role="dialog"]:has(input[name="name"])';

    await page.goto(origin);
    await page.getByLabel('メールアドレス').fill(owner.email);
    await page.getByLabel('パスワード', { exact: true }).fill(owner.password);
    await button('ログイン').click();
    await page.evaluate((selector) => {
      window.ds3SawLegacyForm = false;
      new MutationObserver(() => {
        if (document.querySelector(selector)) window.ds3SawLegacyForm = true;
      }).observe(document.body, { childList: true, subtree: true });
    }, legacy);

    async function openEntry() {
      await button('新しいアプリ').click();
      await entry.getByRole('heading', { name: 'どんなアプリを作りますか？' }).waitFor();
      await entry.locator('.designer-entry-grid button').last().waitFor();
      assert.equal(await page.locator(legacy).count(), 0);
      assert.equal(await entry.getByRole('checkbox').count(), 0);
    }
    async function create(click) {
      const created = page.waitForResponse((response) =>
        response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/apps/designer');
      await click();
      const response = await created;
      assert.equal(response.status(), 201, await response.text());
      const app = await response.json();
      assert.equal(app.spaceId, null);
      await canvas.waitFor();
      assert.equal(await page.locator(legacy).count(), 0);
      assert.equal(await page.evaluate(() => window.ds3SawLegacyForm), false);
      return app;
    }
    const portal = () => button('SuzuBase').click();
    const records = (appId) => get('/apps/' + appId + '/records');
    async function select(template, sampleData) {
      const card = entry.getByRole('button').filter({ hasText: template.names[0] });
      await card.click();
      assert.equal(await card.getAttribute('aria-pressed'), 'true');
      const checkbox = entry.getByRole('checkbox', { name: 'サンプルデータも入れる（あとから消せます）' });
      assert.equal(await checkbox.isChecked(), false);
      if (sampleData) await checkbox.check();
      return create(() => button('このテンプレートで作る').click());
    }
    async function publishInDesigner() {
      await designer.getByRole('button', { name: '公開する', exact: true }).click();
      // Track C two-step publish: the impact panel opens first; acknowledge
      // any low-level unknowns it lists, then confirm. The share-colleagues
      // checkbox is deliberately left untouched.
      const panel = designer.locator('.publish-impact');
      await panel.waitFor();
      for (const box of await panel.locator('.impact-unknowns input[type="checkbox"]').all()) {
        if (!(await box.isChecked())) await box.check();
      }
      await panel.getByRole('button', { name: 'この内容で公開する', exact: true }).click();
      // The integrated publish notice appends the test-run note to
      // '変更を公開しました。', so the completion signal is a substring
      // match (same as test/track-p/journey-integrated.cjs).
      await designer.getByText('変更を公開しました。').waitFor();
      await designer.getByRole('button', { name: 'レコード一覧に戻る', exact: true }).click();
      await button('レコードを追加').first().click();
    }
    async function saveRecord(appId) {
      const saved = page.waitForResponse((response) =>
        response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/apps/${appId}/records`);
      await button('保存する').click();
      const response = await saved;
      assert.equal(response.status(), 201, await response.text());
      return response.json();
    }

    await openEntry();
    assert.equal(await entry.locator('.designer-entry-grid button').count(), 8);
    await button('空白から作る').waitFor();
    for (const template of templates) {
      await entry.getByText(template.names[0], { exact: true }).waitFor();
      await entry.getByText(template.descriptions[0], { exact: true }).waitFor();
    }
    await entry.getByLabel('言語').selectOption('zh');
    await entry.getByRole('heading', { name: '想做一个什么样的应用？' }).waitFor();
    await button('从空白开始').waitFor();
    for (const template of templates) {
      await entry.getByText(template.names[1], { exact: true }).waitFor();
      await entry.getByText(template.descriptions[1], { exact: true }).waitFor();
    }
    await entry.getByText('客户管理', { exact: true }).click();
    assert.equal(await entry.getByRole('checkbox', { name: '同时放入示例数据（之后可以删）' }).isChecked(), false);
    await button('用这个模板创建').waitFor();
    const blank = await create(() => button('从空白开始').click());
    assert.equal(blank.name, '新建应用');
    assert.deepEqual((await get('/apps/' + blank.id + '/draft')).publishedFields, []);
    assert.equal(await canvas.locator('[data-field]').count(), 0);
    await canvas.getByText('将左侧组件拖到这里，或点击左侧组件直接添加。').waitFor();
    await designer.getByRole('button', { name: '修改应用名称' }).click();
    await designer.getByLabel('应用名称', { exact: true }).fill('架空の白紙');
    const renamed = page.waitForResponse((response) => response.request().method() === 'PATCH' &&
      new URL(response.url()).pathname === `/api/apps/${blank.id}/settings`);
    await button('保存名称').click();
    assert.equal((await (await renamed).json()).name, '架空の白紙');
    await designer.getByLabel('语言').selectOption('ja');

    for (const template of templates) {
      await portal();
      await openEntry();
      const app = await select(template, true);
      assert.equal(app.name, template.names[0]);
      const draft = await get('/apps/' + app.id + '/draft');
      const fields = verifyStructure(draft, template);
      assert.deepEqual(await canvas.locator('.canvas-row[data-row]').evaluateAll((rows) =>
        rows.map((row) => [...row.querySelectorAll('.canvas-card[data-field]')].map((card) => ({
          fieldId: card.dataset.field, width: Number(card.dataset.width),
        })))), draft.formLayout.map(({ cells }) => cells.map(({ fieldId, width }) => ({ fieldId, width }))));
      const list = await records(app.id);
      assert.equal(list.items.length, template.count, template.names[0]);
      if (template.children) {
        const subtotals = [];
        const totals = [];
        for (const { id } of list.items) {
          const detail = await get(`/apps/${app.id}/records/${id}`);
          totals.push(detail.data[fields['合計金額'].fieldId]);
          const subtotalId = fields['明細表'].table.fields[3].fieldId;
          subtotals.push(JSON.parse(detail.data[fields['明細表'].fieldId]).map((row) => row.data[subtotalId]).join(','));
        }
        assert.deepEqual(totals.sort(), ['3300', '5400']);
        assert.deepEqual(subtotals.sort(), ['2400,400,500', '3000,2400']);
      }
      if (template === templates[0]) {
        const [{ id, revision }] = list.items;
        await expectRequest(200, `/apps/${app.id}/records/${id}`, { method: 'DELETE', token, body: { revision } });
        assert.equal((await records(app.id)).items.length, template.count - 1);
      }
      if (fields['粗利']) {
        assert.deepEqual(list.items.map(({ data }) => data[fields['粗利'].fieldId]).sort(), ['12000', '54000', '60000']);
      }
    }

    for (const template of [templates[0], templates[2]]) {
      await portal();
      await openEntry();
      const app = await select(template, false);
      const fields = verifyStructure(await get('/apps/' + app.id + '/draft'), template);
      await designer.getByLabel('言語').selectOption('zh');
      await canvas.getByText(template.rows[0][0][1], { exact: false }).first().waitFor();
      await designer.getByLabel('语言').selectOption('ja');
      assert.equal((await records(app.id)).items.length, 0);
      await publishInDesigner();
      await page.getByLabel(template.children ? '請求先' : '会社名').fill('架空あさぎ商店');
      if (template.children) {
        const amounts = [['試作品', '3', '1200'], ['梱包材', '2', '300']];
        for (const [index, [name, quantity, price]] of amounts.entries()) {
          await button('行を追加').click();
          const row = page.locator('.form-field details').filter({ has: page.getByText(`行 ${index + 1}`, { exact: true }) });
          await row.locator('summary').click();
          await row.getByLabel('品目').fill(name);
          await row.getByLabel('数量').fill(quantity);
          await row.getByLabel('単価').fill(price);
        }
      }
      const { id } = await saveRecord(app.id);
      const record = await get(`/apps/${app.id}/records/${id}`);
      assert.equal(record.data[fields[template.children ? '請求先' : '会社名'].fieldId], '架空あさぎ商店');
      if (template.children) {
        const subtotalId = fields['明細表'].table.fields[3].fieldId;
        assert.deepEqual(JSON.parse(record.data[fields['明細表'].fieldId]).map((row) => row.data[subtotalId]), ['3600', '600']);
        assert.equal(record.data[fields['合計金額'].fieldId], '4200');
      }
      assert.equal((await records(app.id)).items.length, 1);
    }
  } finally {
    await browser.close();
  }
});
