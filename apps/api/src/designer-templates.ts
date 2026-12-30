import type { FieldType, LayoutCell } from '@suzubase/shared-types';

export type Labels = { ja: string; zh: string };
export const labels = (ja: string, zh: string): Labels => ({ ja, zh });
type FieldSpec = {
  key: string;
  label: Labels;
  type: FieldType;
  width: LayoutCell['width'];
  required?: boolean;
  /** B1 (U-01): explicit per-field search mode for text fields.
   * Absent = the generic text fallback (search-projection), which is
   * what makes template apps searchable out of the box; name-like
   * fields name their dedicated kind here. */
  searchMode?: 'name' | 'kana' | 'customer-id';
  choices?: string[];
  money?: boolean;
  children?: FieldSpec[];
  product?: [string, string];
  percent?: boolean;
  sum?: string;
};
type Row = { fields: FieldSpec[]; group?: { key: string; label: Labels } };
type Sample = Record<string, string | Record<string, string>[]>;
type Template = { id: string; name: Labels; description: Labels; icon: string; rows: Row[]; samples: Sample[] };

const f = (key: string, ja: string, zh: string, type: FieldType, width: FieldSpec['width'], options?: Partial<FieldSpec>): FieldSpec =>
  ({ key, label: labels(ja, zh), type, width, ...options });
const row = (...fields: FieldSpec[]): Row => ({ fields });
const group = (key: string, ja: string, zh: string, ...fields: FieldSpec[]): Row =>
  ({ group: { key, label: labels(ja, zh) }, fields });
const owner = f('owner', '担当者', '负责人', 'user', 6);
const notes = f('notes', '備考', '备注', 'multiline', 12);
const priority = { choices: ['高', '中', '低'] };

export const designerTemplates: readonly Template[] = [
  {
    id: 'customer', name: labels('顧客管理', '客户管理'), icon: '◎',
    description: labels('会社名・担当者・取引段階などを管理', '管理公司名、负责人及交易阶段'),
    rows: [
      row(f('company', '会社名', '公司名', 'text', 12, { required: true, searchMode: 'name' })),
      row(owner, f('phone', '電話番号', '电话号码', 'phone', 6)),
      row(f('email', 'メール', '邮箱', 'email', 6), f('industry', '業種', '行业', 'select', 6,
        { choices: ['製造業', '卸売・小売', 'サービス', 'IT・通信', '建設・不動産', 'その他'] })),
      row(f('employees', '従業員数', '员工人数', 'number', 6), f('visit', '初回訪問日', '初次拜访日', 'date', 6)),
      group('trade', '取引情報', '交易信息', f('stage', '取引段階', '交易阶段', 'radio', 12,
        { choices: ['見込み', '交渉中', '契約済み'] }), notes),
    ],
    samples: [
      { company: '架空こもれび製作所', email: 'komorebi@example.invalid', industry: 'opt_1', employees: '24', visit: '2026-04-03', stage: 'opt_2', notes: '見本の資料を送付済み' },
      { company: '架空みなも商店', industry: 'opt_2', employees: '8', stage: 'opt_1', notes: '次回は商品の説明を行う' },
      { company: '架空しろつめ企画', industry: 'opt_3', employees: '12', stage: 'opt_3' },
    ],
  },
  {
    id: 'deal', name: labels('案件・商談管理', '案件商谈管理'), icon: '◇',
    description: labels('金額・確度・受注予定をひと目で', '一眼掌握金额、把握度和预计成交日'),
    rows: [
      row(f('deal', '案件名', '案件名', 'text', 12, { required: true })),
      row(f('customer', '顧客名', '客户名', 'text', 6), owner),
      row(f('amount', '金額', '金额', 'number', 6, { money: true }), f('confidence', '確度', '把握度', 'radio', 6, priority)),
      row(f('due', '受注予定日', '预计成交日', 'date', 6), f('status', '状態', '状态', 'select', 6,
        { choices: ['提案中', '見積提出', '交渉中', '受注', '失注'] })),
      row(f('rate', '粗利率（%）', '毛利率（%）', 'number', 6),
        f('profit', '粗利', '毛利', 'calculation', 6, { product: ['amount', 'rate'], percent: true })),
      group('detail', '詳細', '详情', f('memo', '商談メモ', '商谈备注', 'multiline', 12),
        f('files', '添付ファイル', '附件', 'attachment', 12)),
    ],
    samples: [
      { deal: '見本カタログ制作', customer: '架空しろつめ企画', amount: '240000', confidence: 'opt_1', status: 'opt_2', rate: '25', due: '2026-05-15' },
      { deal: '展示什器の試作', customer: '架空こもれび製作所', amount: '180000', confidence: 'opt_2', status: 'opt_3', rate: '30' },
      { deal: '店舗案内の印刷', customer: '架空みなも商店', amount: '60000', confidence: 'opt_3', status: 'opt_1', rate: '20' },
    ],
  },
  {
    id: 'invoice', name: labels('請求・入金管理', '请求与收款管理'), icon: '▤',
    description: labels('明細を入れるだけで合計まで自動', '录入明细即可自动计算合计金额'),
    rows: [
      row(f('number', '請求番号', '请求编号', 'autoNumber', 6), f('customer', '請求先', '请求对象', 'text', 6, { required: true })),
      row(f('date', '請求日', '请求日', 'date', 6), f('due', '支払期限', '付款期限', 'date', 6)),
      row(f('lines', '明細表', '明细表', 'table', 12, { children: [
        f('item', '品目', '品目', 'text', 12),
        f('quantity', '数量', '数量', 'number', 12),
        f('price', '単価', '单价', 'number', 12, { money: true }),
        f('subtotal', '小計', '小计', 'calculation', 12, { product: ['quantity', 'price'] }),
      ] })),
      row(f('total', '合計金額', '合计金额', 'calculation', 6, { sum: 'subtotal' }),
        f('status', '入金状態', '收款状态', 'radio', 6, { choices: ['未入金', '一部入金', '入金済み'] })),
      row(notes),
    ],
    samples: [
      { customer: '架空みなも商店', date: '2026-04-01', due: '2026-04-30', status: 'opt_1', lines: [
        { item: '案内カード', quantity: '20', price: '150' }, { item: '店頭ポスター', quantity: '2', price: '1200' },
      ] },
      { customer: '架空こもれび製作所', date: '2026-04-02', due: '2026-04-30', status: 'opt_3', lines: [
        { item: '試作部材', quantity: '3', price: '800' }, { item: '梱包箱', quantity: '2', price: '200' }, { item: '説明書', quantity: '10', price: '50' },
      ] },
    ],
  },
  {
    id: 'daily', name: labels('日報', '日报'), icon: '▣',
    description: labels('今日の業務と明日の予定を書くだけ', '记录今天的工作和明天的安排'),
    rows: [
      row(f('date', '日付', '日期', 'date', 6, { required: true }), f('reporter', '報告者', '报告人', 'user', 6)),
      row(f('today', '今日の業務', '今天的工作', 'multiline', 12, { required: true })),
      row(f('tomorrow', '明日の予定', '明天的安排', 'multiline', 12)),
      row(f('issues', '課題・連絡事項', '问题与联络事项', 'multiline', 12)),
      row(f('hours', '作業時間（時間）', '工作时间（小时）', 'number', 6)),
    ],
    samples: [
      { date: '2026-04-06', today: '見本の棚卸しと作業手順の確認', tomorrow: '棚の表示を整理する', hours: '6.5' },
      { date: '2026-04-07', today: '展示用パネルの配置を確認', issues: '追加の留め具が必要', hours: '7' },
    ],
  },
  {
    id: 'task', name: labels('タスク管理', '任务管理'), icon: '✓',
    description: labels('担当者・期限・進捗をシンプルに', '轻松管理负责人、期限和进度'),
    rows: [
      row(f('task', 'タスク名', '任务名', 'text', 12, { required: true, searchMode: 'name' })),
      row(owner, f('due', '期限', '期限', 'date', 6)),
      row(f('priority', '優先度', '优先级', 'radio', 6, priority),
        f('status', '状態', '状态', 'select', 6, { choices: ['未着手', '進行中', '完了'] })),
      row(f('progress', '進捗（%）', '进度（%）', 'number', 6), f('detail', '詳細', '详情', 'multiline', 6)),
    ],
    samples: [
      { task: '展示会の案内文を作る', due: '2026-04-16', priority: 'opt_1', status: 'opt_2', progress: '60' },
      { task: '予備の備品を確認する', priority: 'opt_2', status: 'opt_1', progress: '0' },
      { task: '印刷見本を受け取る', priority: 'opt_3', status: 'opt_3', progress: '100' },
    ],
  },
  {
    id: 'inventory', name: labels('在庫管理', '库存管理'), icon: '▦',
    description: labels('在庫数と発注点をいつも把握', '随时掌握库存数和订货点'),
    rows: [
      row(f('product', '商品名', '商品名', 'text', 12, { required: true })),
      row(f('sku', '商品コード', '商品编号', 'text', 6),
        f('category', 'カテゴリ', '分类', 'select', 6, { choices: ['食品', '日用品', '備品', '機材', 'その他'] })),
      row(f('quantity', '在庫数', '库存数', 'number', 6, { required: true }), f('unit', '単位', '单位', 'text', 6)),
      row(f('reorder', '発注点', '订货点', 'number', 6), f('location', '保管場所', '存放地点', 'text', 6)),
      row(f('received', '最終入庫日', '最后入库日', 'date', 6)),
    ],
    samples: [
      { product: '見本用の梱包箱', sku: 'BOX-01', category: 'opt_3', quantity: '32', unit: '枚', reorder: '10', location: '棚い', received: '2026-04-03' },
      { product: '展示用の照明', sku: 'LAMP-02', category: 'opt_4', quantity: '4', unit: '台', reorder: '2', location: '棚ろ' },
      { product: '整理用ラベル', sku: 'LABEL-03', category: 'opt_2', quantity: '8', unit: '袋', reorder: '10', location: '棚は' },
    ],
  },
  {
    id: 'inquiry', name: labels('問い合わせ管理', '咨询管理'), icon: '？',
    description: labels('受付から回答までを追える', '跟踪从受理到回复的全过程'),
    rows: [
      row(f('received', '受付日時', '受理时间', 'datetime', 6),
        f('kind', '種別', '类别', 'select', 6, { choices: ['質問', '要望', '不具合', 'その他'] })),
      row(f('contact', 'お名前・会社名', '姓名・公司名', 'text', 6, { required: true }),
        f('email', '連絡先メール', '联系邮箱', 'email', 6)),
      row(f('body', '内容', '内容', 'multiline', 12, { required: true })),
      row(f('status', '対応状態', '处理状态', 'radio', 6, { choices: ['未対応', '対応中', '完了'] }), owner),
      row(f('reply', '回答メモ', '回复备注', 'multiline', 12)),
    ],
    samples: [
      { received: '2026-04-08T10:00:00+09:00', kind: 'opt_1', contact: '架空みなも商店', email: 'minamo@example.invalid', body: '見本品の受け取り時間を知りたい', status: 'opt_3', reply: '午後の受け取り枠を案内した' },
      { kind: 'opt_2', contact: '架空しろつめ企画', body: '案内の文字を少し大きくしてほしい', status: 'opt_1' },
    ],
  },
  {
    id: 'lending', name: labels('備品貸出管理', '物品借出管理'), icon: '↔',
    description: labels('誰が・いつ・何を借りているか', '查看谁在何时借出了什么物品'),
    rows: [
      row(f('item', '備品名', '物品名', 'text', 6, { required: true }),
        f('category', '分類', '分类', 'select', 6, { choices: ['パソコン', 'モニタ', '工具', '周辺機器', 'その他'] })),
      row(f('borrower', '貸出先', '借出给', 'user', 6), f('lent', '貸出日', '借出日', 'date', 6)),
      row(f('due', '返却予定日', '预计归还日', 'date', 6),
        f('returned', '返却済み', '已归还', 'checkbox', 6, { choices: ['返却済み'] })),
      row(notes),
    ],
    samples: [
      { item: '展示用モニタ', category: 'opt_2', lent: '2026-04-08', due: '2026-04-11', notes: '台座も一緒に貸出' },
      { item: '試作用工具セット', category: 'opt_3', lent: '2026-04-01', due: '2026-04-04', returned: '["opt_1"]', notes: '内容物を確認済み' },
    ],
  },
];
