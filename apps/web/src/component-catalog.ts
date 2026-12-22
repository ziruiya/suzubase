import { generateUniqueCode } from '@suzubase/shared-types';
export { generateUniqueCode };
import type { FieldAttributes, FieldOption, FieldType, LayoutElement } from '@suzubase/shared-types';
import type { Field } from './api';
import { componentNames, type componentCategories, type Language } from './i18n';

export type CategoryKey = keyof typeof componentCategories;

export interface ComponentDefinition {
  id: string;
  category: CategoryKey;
  type: FieldType;
  layoutKind?: LayoutElement['kind'];
  preset?: 'money' | 'address' | 'single-check';
  icon: string;
  name: { ja: string; zh: string };
  description: { ja: string; zh: string };
  requiresConfiguration?: boolean;
}

export const componentCatalog: readonly ComponentDefinition[] = [
  // よく使う（9）— CORE-B4 (§5.1/§2.4): calculation leads the common group.
  {
    id: 'common-calculation',
    category: 'common',
    type: 'calculation',
    icon: '＝',
    name: { ja: '計算', zh: '自动计算' },
    description: { ja: '単価×数量や合計など、他の項目の値から自動で答えを出します', zh: '根据其他字段的值自动算出金额、合计或日期差' },
  },
  {
    id: 'common-text',
    category: 'common',
    type: 'text',
    icon: 'Aa',
    name: { ja: '文字入力', zh: '单行文本' },
    description: { ja: '名前や件名など、1行の短い文字を入力するときに使います', zh: '用于输入姓名、标题等简短的单行文字' },
  },
  {
    id: 'common-multiline',
    category: 'common',
    type: 'multiline',
    icon: '¶',
    name: { ja: '文章', zh: '多行文本' },
    description: { ja: '備考や問い合わせ内容など、複数行の文章を書くときに使います', zh: '用于输入备注、说明等较长的多行文字' },
  },
  {
    id: 'common-number',
    category: 'common',
    type: 'number',
    icon: '#',
    name: { ja: '数字', zh: '数字' },
    description: { ja: '個数や回数など、計算や集計に使う数値を入力するときに使います', zh: '用于输入数量、次数等可参与计算或统计的数字' },
  },
  {
    id: 'common-date',
    category: 'common',
    type: 'date',
    icon: '📅',
    name: { ja: '日付', zh: '日期' },
    description: { ja: '契約日や締切日など、カレンダーから日付を選ぶときに使います', zh: '用于选择合同日期、截止日期等年月日' },
  },
  {
    id: 'common-select',
    category: 'common',
    type: 'select',
    icon: '▾',
    name: { ja: '選択肢', zh: '下拉选择' },
    description: { ja: '決まった候補から1つをすっきり選んでほしいときに使います', zh: '用于从固定候选项中选择其中一项' },
  },
  {
    id: 'common-check',
    category: 'common',
    type: 'checkbox',
    preset: 'single-check',
    icon: '☑',
    name: { ja: 'チェック', zh: '勾选框' },
    description: { ja: '確認済みや同意など、チェックを入れて記録したいときに使います', zh: '用于确认、同意等勾选状态记录' },
  },
  {
    id: 'common-attachment',
    category: 'common',
    type: 'attachment',
    icon: '📎',
    name: { ja: 'ファイル', zh: '附件' },
    description: { ja: '写真や書類などのファイルを添付して保存したいときに使います', zh: '用于上传照片、文档或表格等文件' },
  },
  {
    id: 'common-user',
    category: 'common',
    type: 'user',
    icon: '👤',
    name: { ja: '担当者', zh: '负责人' },
    description: { ja: '社内のメンバーや担当者名簿から人を選ぶときに使います', zh: '用于从团队成员中选择负责人或经办人' },
  },

  // 入力（9）
  {
    id: 'input-time',
    category: 'input',
    type: 'time',
    icon: '🕒',
    name: { ja: '時刻', zh: '时间' },
    description: { ja: '開始時刻や終了時刻など、時間の入力にぴったりです', zh: '用于记录开始时间、预约时刻等时分秒' },
  },
  {
    id: 'input-datetime',
    category: 'input',
    type: 'datetime',
    icon: '🗓',
    name: { ja: '日時', zh: '日期时间' },
    description: { ja: '受付日時や面談予定など、日付と時刻をまとめて記録します', zh: '用于同时记录具体日期和时刻，如接待或会议时间' },
  },
  {
    id: 'input-phone',
    category: 'input',
    type: 'phone',
    icon: '📞',
    name: { ja: '電話番号', zh: '电话号码' },
    description: { ja: '連絡先の電話番号や内線番号を入力するときに使います', zh: '用于填写联系电话或分机号码' },
  },
  {
    id: 'input-email',
    category: 'input',
    type: 'email',
    icon: '✉',
    name: { ja: 'メール', zh: '邮箱' },
    description: { ja: 'メールアドレスを正しい形式で入力してほしいときに使います', zh: '用于填写电子邮箱地址' },
  },
  {
    id: 'input-url',
    category: 'input',
    type: 'url',
    icon: '🔗',
    name: { ja: 'リンク', zh: '链接' },
    description: { ja: 'ウェブサイトや社内資料のアドレスを貼るときに使います', zh: '用于保存网页地址或在线文档链接' },
  },
  {
    id: 'input-money',
    category: 'input',
    type: 'number',
    preset: 'money',
    icon: '¥',
    name: { ja: 'お金', zh: '金额' },
    description: { ja: '単価や売上など、通貨記号や桁区切りつきで金額を入力します', zh: '用于填写单价、金额等，自动带有货币符号和千位分隔' },
  },
  {
    id: 'input-address',
    category: 'input',
    type: 'text',
    preset: 'address',
    icon: '📍',
    name: { ja: '住所', zh: '地址' },
    description: { ja: '所在地や配送先などの住所をわかりやすく入力するときに使います', zh: '用于填写所在地、收货地址等联系地址' },
  },
  {
    id: 'input-organization',
    category: 'input',
    type: 'organization',
    icon: '🏢',
    name: { ja: '組織・部署', zh: '组织・部门' },
    description: { ja: '担当部署やチームなど、組織の一覧から選ぶときに使います', zh: '用于从组织架构中选择所属部门或团队' },
  },
  {
    id: 'input-richText',
    category: 'input',
    type: 'richText',
    icon: '✎',
    name: { ja: '書式メモ', zh: '富文本' },
    description: { ja: '太字や箇条書きを使って読みやすく文章を整えたいときに使います', zh: '支持加粗、列表和链接，适合编写格式清晰的说明或纪要' },
  },

  // 選択（5）
  {
    id: 'selection-select',
    category: 'selection',
    type: 'select',
    icon: '▾',
    name: { ja: '選択肢（単一）', zh: '下拉单选' },
    description: { ja: '候補がたくさんあるときに、リストを開いて1つ選びます', zh: '候选项较多时，通过下拉菜单从中选择一项' },
  },
  {
    id: 'selection-radio',
    category: 'selection',
    type: 'radio',
    icon: '◉',
    name: { ja: '選択肢（ボタン）', zh: '单选按钮' },
    description: { ja: 'すべての候補を画面に並べて、1つだけすぐ選べます', zh: '将所有选项直接平铺显示，点击即可单选' },
  },
  {
    id: 'selection-checkbox',
    category: 'selection',
    type: 'checkbox',
    icon: '☑',
    name: { ja: 'チェックボックス', zh: '复选框' },
    description: { ja: '当てはまるものをいくつでもチェックして選べます', zh: '可以同时勾选多个符合条件的选项' },
  },
  {
    id: 'selection-multiselect',
    category: 'selection',
    type: 'multiselect',
    icon: '☰',
    name: { ja: '複数選択リスト', zh: '多选列表' },
    description: { ja: 'タグや分類など、複数の項目をコンパクトに選べます', zh: '适合标签或分类较多时紧凑地选择多个选项' },
  },

  {
    id: 'selection-group',
    category: 'selection',
    type: 'group',
    icon: '◎',
    name: { ja: componentNames.group[0], zh: componentNames.group[1] },
    description: { ja: '担当チームなど、登録済みのユーザーグループを選ぶときに使います', zh: '用于从已注册的用户组中选择负责团队等' },
  },
  // 連携（3）
  {
    id: 'integration-lookup',
    category: 'integration',
    type: 'lookup',
    requiresConfiguration: true,
    icon: '🔍',
    name: { ja: '他アプリ参照', zh: '引用其他应用' },
    description: { ja: '顧客名簿など別のアプリから情報を引き写したいときに使います', zh: '从客户库等其他应用中查找并自动带入相关资料' },
  },
  {
    id: 'integration-related',
    category: 'integration',
    type: 'related',
    requiresConfiguration: true,
    icon: '⇄',
    name: { ja: '関連レコード', zh: '关联记录' },
    description: { ja: '同じ顧客の商談履歴など、別アプリの一覧をここに表示します', zh: '在当前表单中自动展示其他应用中相关的记录列表' },
  },
  // レイアウト（4）
  {
    id: 'layout-group',
    category: 'layout',
    type: 'layout',
    layoutKind: 'group',
    icon: '▢',
    name: { ja: 'グループ', zh: '分组框' },
    description: { ja: '関連する項目をひとまとまりの枠で囲んで見やすくします', zh: '把相关字段归拢在同一个区域，让表单结构更清晰' },
  },
  {
    id: 'layout-label',
    category: 'layout',
    type: 'layout',
    layoutKind: 'label',
    icon: 'T',
    name: { ja: 'ラベル', zh: '文字说明' },
    description: { ja: 'セクションの見出しや入力時の注意書きを表示します', zh: '用于在表单中放置小标题或填写提示语' },
  },
  {
    id: 'layout-separator',
    category: 'layout',
    type: 'layout',
    layoutKind: 'separator',
    icon: '—',
    name: { ja: '区切り線', zh: '分隔线' },
    description: { ja: '画面の区切れ目に横線を引いて、入力エリアを分けます', zh: '插入一条横线，把不同的信息区域清晰隔开' },
  },
  {
    id: 'layout-blank',
    category: 'layout',
    type: 'layout',
    layoutKind: 'blank',
    icon: '␣',
    name: { ja: '空白', zh: '留白' },
    description: { ja: '行の中に余白を作って、隣の項目の位置や幅を整えます', zh: '在同行中占出一块空白位置，方便对齐布局' },
  },

  // システム（2）
  {
    id: 'system-autoNumber',
    category: 'system',
    type: 'autoNumber',
    icon: '№',
    name: { ja: '自動採番', zh: '自动编号' },
    description: { ja: '見積番号や申請番号など、連番を自動で発行したいときに使います', zh: '在保存记录时自动生成不重复的流水号或单据号' },
  },
  {
    id: 'system-table',
    category: 'system',
    type: 'table',
    icon: '⊞',
    name: { ja: '明細表', zh: '明细表' },
    description: { ja: '商品の内訳や経費の明細など、行を増やしながら入力するときに使います', zh: '支持动态增删行，适合录入订单商品明细或报销条目' },
  },
];

export const categoryOrder: readonly CategoryKey[] = ['common', 'input', 'selection', 'integration', 'layout', 'system'];

export function generateUniqueName(base: string, existingNames: Iterable<string>): string {
  const taken = new Set(existingNames);
  if (!taken.has(base)) return base;
  let counter = 2;
  while (taken.has(`${base} ${counter}`)) counter += 1;
  return `${base} ${counter}`;
}

export function parseOptionLines(text: string): { labels: string[]; duplicates: string[]; skippedEmpty: number } {
  const labels: string[] = [];
  const seen = new Set<string>();
  const duplicates: string[] = [];
  let skippedEmpty = 0;
  for (const raw of text.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n')) {
    const label = raw.trim();
    if (!label) { skippedEmpty += 1; continue; }
    if (seen.has(label)) {
      if (!duplicates.includes(label)) duplicates.push(label);
      continue;
    }
    seen.add(label);
    labels.push(label);
  }
  return { labels, duplicates, skippedEmpty };
}

const quickAddTypeIds = [
  'common-text', 'common-multiline', 'common-number', 'common-calculation', 'common-date',
  'input-time', 'input-datetime', 'common-select', 'selection-radio',
  'selection-checkbox', 'selection-multiselect', 'common-check', 'common-user',
  'input-phone', 'input-email', 'input-url', 'input-money', 'input-address',
  'common-attachment',
] as const;

export const quickAddTypes: readonly ComponentDefinition[] = quickAddTypeIds
  .map((id) => componentCatalog.find((item) => item.id === id))
  .filter((item): item is ComponentDefinition => !!item);

const quickAddSuggestions: readonly (readonly [RegExp, string])[] = [
  [/日時/, 'input-datetime'],
  [/日付|締切|期限/, 'common-date'],
  [/時刻|時間/, 'input-time'],
  [/担当/, 'common-user'],
  [/電話/, 'input-phone'],
  [/メール/, 'input-email'],
  [/住所/, 'input-address'],
  [/単価/, 'common-number'],
  [/金額|料金|価格|費用|売上/, 'input-money'],
  [/数量|個数|件数/, 'common-number'],
  [/備考|メモ|内容|詳細/, 'common-multiline'],
  [/メニュー|種類|区分|種別|カテゴリ|分類/, 'common-select'],
];

/** Visible-before-submit type suggestion for the quick-add bar: the caller
 * shows the suggested type in the type selector, and the user can override
 * it before pressing Enter. Returns undefined when no keyword matches. */
export function suggestQuickAddType(name: string): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  for (const [pattern, id] of quickAddSuggestions) {
    if (pattern.test(trimmed)) return id;
  }
  return undefined;
}

export function generateOptionValue(existingValues: Iterable<string>): string {
  const taken = new Set(existingValues);
  let counter = 1;
  while (taken.has(`opt_${counter}`)) counter += 1;
  return `opt_${counter}`;
}

export function defaultOptionsForItem(item: ComponentDefinition, language: Language): Omit<FieldOption, 'disabled'>[] {
  if (item.preset === 'single-check') {
    return [{ value: 'checked', label: language === 'ja' ? 'はい' : '是' }];
  }
  return [
    { value: 'opt_1', label: language === 'ja' ? '選択肢1' : '选项1' },
    { value: 'opt_2', label: language === 'ja' ? '選択肢2' : '选项2' },
    { value: 'opt_3', label: language === 'ja' ? '選択肢3' : '选项3' },
  ];
}

export function buildNewFieldPayload(
  item: ComponentDefinition,
  existingFields: Field[],
  language: Language,
): Record<string, unknown> {
  const name = generateUniqueName(item.name[language], existingFields.map((f) => f.name));
  const codePrefix = item.preset ?? item.layoutKind ?? item.type;
  const code = generateUniqueCode(codePrefix, existingFields.map((f) => f.code));
  const base: Record<string, unknown> = {
    name,
    code,
    type: item.type,
    required: false,
  };

  if (item.type === 'select' || item.type === 'radio' || item.type === 'checkbox' || item.type === 'multiselect') {
    base.options = defaultOptionsForItem(item, language);
  }
  if (item.preset === 'money') {
    const attributes: FieldAttributes = {
      decimalPlaces: 0,
      thousandsSeparator: true,
      unit: { symbol: '¥', position: 'prefix' },
    };
    base.attributes = attributes;
  }
  if (item.preset === 'address') {
    const attributes: FieldAttributes = { maxLength: 500 };
    base.attributes = attributes;
  }
  if (item.type === 'calculation') {
    // CORE-B4: a new calculation field starts unconfigured — the payload
    // carries NO formula key at all, so the field is stored without a
    // formula. (An explicit null is rejected by the field-create schema,
    // and the old constant-0 prefill must never pose as a configured
    // formula: the editor shows "not set yet" and the publish guard
    // refuses to publish until a real formula exists.)
  }
  if (item.type === 'layout') {
    const kind = item.layoutKind ?? 'label';
    base.layoutElement = kind === 'separator' || kind === 'blank' ? { kind } : { kind, text: name };
  }
  if (item.type === 'autoNumber') {
    base.autoNumber = {
      prefix: 'NO-',
      scopeFieldId: null,
      nextValue: '1',
      padding: 4,
      enabled: true,
    };
  }
  if (item.type === 'table') {
    base.table = {
      minRows: 0,
      maxRows: 20,
      addRows: true,
      deleteRows: true,
      reorderRows: true,
      fields: [{
        fieldId: crypto.randomUUID(),
        name: language === 'ja' ? '項目1' : '列1',
        code: 'col_1',
        type: 'text',
        required: false,
        uniqueValue: false,
        options: [],
        formula: null,
      }],
    };
  }
  return base;
}

/** CORE-B3 (S5): whether a field may be duplicated from its settings.
 * Table / lookup / related configurations embed other fields' identities
 * (child columns, copy targets), and a group header owns its member rows,
 * so those four are excluded rather than cloned into a corrupt state;
 * every other type duplicates through the ordinary create payload. */
export function isDuplicableField(field: Field): boolean {
  if (field.type === 'table' || field.type === 'lookup' || field.type === 'related') return false;
  if (field.type === 'layout' && field.layoutElement?.kind === 'group') return false;
  return true;
}

/** CORE-B3 (S5): the create payload that clones an existing field next to
 * itself. Settings carry over (options, attributes, formula, auto-number
 * configuration, search mode); identity does not -- a fresh unique code
 * and a copy-marked unique name -- and uniqueValue is dropped: a clone
 * that also claimed uniqueness would collide with the original's existing
 * values when published. Formula tokens keep referencing the original
 * fields, which is the copy semantics an author expects. */
export function buildDuplicatePayload(
  source: Field,
  existingFields: Field[],
  copySuffix: string,
): Record<string, unknown> {
  const clone = <T,>(value: T): T => structuredClone(value);
  const payload: Record<string, unknown> = {
    name: generateUniqueName(source.name + copySuffix, existingFields.map((f) => f.name)),
    code: generateUniqueCode(source.code, existingFields.map((f) => f.code)),
    type: source.type,
    required: source.required,
    uniqueValue: false,
  };
  if (source.options?.length) payload.options = clone(source.options);
  if (source.attributes) payload.attributes = clone(source.attributes);
  if (source.formula) payload.formula = clone(source.formula);
  if (source.layoutElement) payload.layoutElement = clone(source.layoutElement);
  if (source.autoNumber) payload.autoNumber = clone(source.autoNumber);
  if (source.searchMode) payload.searchMode = source.searchMode;
  return payload;
}
