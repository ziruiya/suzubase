import { createContext, useContext, useState, type ReactNode } from 'react';
import type { FieldDefinition, FieldType } from '@suzubase/shared-types';

export type Language = 'ja' | 'zh';
const messages = {
  entryCreate: ['新しいアプリ', '新建应用'],
  entryHeading: ['どんなアプリを作りますか？', '想做一个什么样的应用？'],
  entryIntro: ['空白から始めるか、用途に合うテンプレートを選んでください。', '可以从空白开始，也可以选择适合用途的模板。'],
  entryBlank: ['空白から作る', '从空白开始'],
  entryCancel: ['キャンセル', '取消'],
  entrySamples: ['サンプルデータも入れる（あとから消せます）', '同时放入示例数据（之后可以删）'],
  entrySubmit: ['このテンプレートで作る', '用这个模板创建'],
  entryLoading: ['読み込み中…', '正在加载…'],
  entryCreating: ['アプリを作成中…', '正在创建应用…'],
  entryLoadError: ['テンプレートを読み込めませんでした。', '无法加载模板。'],
  entryCreateError: ['アプリを作成できませんでした。もう一度お試しください。', '无法创建应用，请重试。'],
  entryRetry: ['再読み込み', '重新加载'],
  entryImport: ['ファイルから作る', '从文件创建'],
  renameApp: ['アプリ名を変更', '修改应用名称'],
  renameAppSave: ['名前を保存', '保存名称'],
  columnTotals: ['明細の列合計', '明细列合计'],
  language: ['言語', '语言'],
  layout: ['フォームのレイアウト', '表单布局'],
  layoutHelp: ['項目をドラッグして並べ替えます。行の移動には行のハンドルを使います。', '拖动字段调整布局，拖动行手柄移动整行。'],
  desktop: ['パソコンでプレビュー', '电脑预览'],
  mobile: ['スマートフォンでプレビュー', '手机预览'],
  editLayout: ['レイアウト編集に戻る', '返回布局编辑'],
  undo: ['元に戻す', '撤销'],
  redo: ['やり直す', '重做'],
  saving: ['保存中…', '保存中…'],
  saved: ['保存済み', '已保存'],
  failed: ['保存できませんでした。再試行できます。', '保存失败，可以重试。'],
  retry: ['再試行', '重试'],
  dragging: ['ドラッグ中…', '拖拽中…'],
  drop: ['ここに追加', '添加到这里'],
  dragRow: ['行を移動', '移动整行'],
  dragGroup: ['グループを移動', '移动分组'],
  row: ['行', '行'],
  resize: ['項目の幅を調整', '调整字段宽度'],
  width3: ['4分の1幅', '四分之一宽'],
  width4: ['3分の1幅', '三分之一宽'],
  width6: ['半分の幅', '半宽'],
  width8: ['3分の2幅', '三分之二宽'],
  width9: ['4分の3幅', '四分之三宽'],
  width12: ['全幅', '全宽'],
  spill: ['行に収まらない項目を次の行に移しました。', '超出行宽的字段已移到下一行。'],
  rowLimit: ['行数が上限の500行を超えています。', '布局超出了 500 行的上限。'],
  widthLimit: ['項目が行の幅に収まりません。', '字段的总宽度超过了行宽。'],
  up: ['上へ移動', '上移'],
  down: ['下へ移動', '下移'],
  previousRow: ['前の行へ移動', '移到上一行'],
  nextRow: ['次の行へ移動', '移到下一行'],
  group: ['グループ', '分组'],
  joinGroup: ['グループに追加', '加入分组'],
  leaveGroup: ['グループから外す', '移出分组'],
  chooseGroup: ['グループを選ぶ', '选择分组'],
  formula: ['計算式', '公式'],
  optionalFormula: ['計算式（任意）', '公式（可选）'],
  formulaHelp: ['演算する値を先に並べ、最後に演算子を入れます。例：2、3、＋。', '先放入参与运算的值，再放运算符。例如：2、3、＋。'],
  functions: ['関数', '函数'],
  fields: ['項目', '字段'],
  operators: ['演算子', '运算符'],
  number: ['数値', '数字'],
  text: ['文字列', '文字'],
  add: ['挿入', '插入'],
  remove: ['選択したトークンを削除', '删除选中的令牌'],
  reset: ['計算式を消去', '清空公式'],
  argument: ['引数', '参数'],
  addArgument: ['引数を追加', '添加参数'],
  removeArgument: ['引数を削除', '删除参数'],
  expression: ['計算式の末尾', '公式末尾'],
  invalidFormula: ['計算式を確認してください。使用できない項目や不完全な計算が含まれています。', '请检查公式，其中可能包含不可用字段或不完整的运算。'],
  emptyTable: ['行がありません', '暂无明细行'],
  fetchLookup: ['最新の情報を取得', '获取最新信息'],
  chooseOption: ['選択してください', '请选择'],
  loadingOptions: ['読み込み中…', '加载中…'],
  inactiveOption: ['（無効な選択肢）', '（已停用的选项）'],
  camera: ['写真を撮る', '拍照'],
  formatting: ['書式設定', '格式设置'],
  paragraph: ['段落', '段落'],
  bold: ['太字', '加粗'],
  bullets: ['箇条書き', '项目符号'],
  numberedList: ['番号付きリスト', '编号列表'],
  linkUrl: ['リンク先アドレス', '链接地址'],
  addLink: ['リンクを追加', '添加链接'],
  unnamedField: ['名前のない項目', '未命名字段'],

  // DS-2 designer top bar & actions
  designerTitle: ['フォーム設計', '表单设计'],
  backToRecords: ['レコード一覧に戻る', '返回记录列表'],
  unpublishedNotice: ['未公開の変更があります', '有尚未发布的修改'],
  allPublishedNotice: ['公開中の内容と一致しています', '已与线上版本一致'],
  publishApp: ['公開する', '发布应用'],
  publishedNotice: ['変更を公開しました。', '修改已发布生效。'],
  publishConflictNotice: ['公開前に確認が必要な項目があります。下の案内をご確認ください。', '发布前有需要确认的内容，请查看下方说明。'],
  restorePreviousLayout: ['前回の画面配置に戻す', '恢复上一次界面布局'],
  restoredPreviousLayout: ['前回の画面配置と一覧設定を復元しました。', '已恢复上一次的界面布局和列表设置。'],
  migrationLabel: ['既存データの扱い', '已有数据的处理方式'],
  migrationDefault: ['互換性のない変更は止める（安全）', '遇到不兼容变更时阻止发布（安全）'],
  migrationCompatible: ['互換性のある値だけ引き継ぐ', '仅保留兼容的数据'],
  migrationClearOptional: ['引き継げない任意項目の値を空にして記録を残す', '清空不兼容的可选数据并保留记录'],
  workflowFallbackLabel: ['進行中の申請の担当者を管理者に引き継ぐ', '将进行中的审批转交管理员池'],
  publishReportSummary: ['公開時の確認結果', '发布检查结果'],

  // Component panel
  componentPanelTitle: ['パーツ一覧', '组件面板'],
  componentSearchPlaceholder: ['パーツを検索…', '搜索组件…'],
  componentSearchLabel: ['パーツを検索', '搜索组件'],
  noComponentsFound: ['該当するパーツがありません', '没有找到匹配的组件'],
  emptyCanvasHint: ['左のパーツをここにドラッグするか、クリックして項目を追加してください。', '将左侧组件拖到这里，或点击左侧组件直接添加。'],
  addComponentHint: ['クリックで末尾に追加／ドラッグで好きな位置に配置', '点击添加到末尾，或拖入画布指定位置'],
  addingField: ['追加中…', '正在添加…'],

  // Property panel (unselected)
  propertyPanelTitle: ['項目の設定', '属性设置'],
  appInfoHeading: ['アプリ情報', '应用信息'],
  appNameLabel: ['アプリ名', '应用名称'],
  appDescriptionLabel: ['説明', '应用说明'],
  appNoDescription: ['説明はまだ設定されていません。', '暂未填写应用说明。'],
  howToPickTitle: ['パーツの選び方', '如何选择组件'],
  howToPickIntro: ['入力したい内容に合わせて、左のパーツから選んでください。', '根据需要收集的信息，从左侧挑选最合适的组件：'],
  howToPickText: ['短い文字は「文字入力」、長い文章やメモは「文章」、装飾つきは「書式メモ」が向いています。', '简短内容用「单行文本」，长段文字用「多行文本」，需要排版用「富文本」。'],
  howToPickChoice: ['1つだけ選ぶなら「選択肢（単一）」や「選択肢（ボタン）」、複数選ぶなら「チェックボックス」を使います。', '单项选择用「下拉单选」或「单选按钮」，多项勾选用「复选框」或「多选列表」。'],
  howToPickNumber: ['件数や数量は「数字」、金額や単価は「お金」、自動計算したいときは「計算」を選びます。', '数量用「数字」，金额自动带货币符号用「金额」，需要自动算结果用「自动计算」。'],
  howToPickLink: ['別アプリの情報を引くときは「他アプリ参照」、関連する一覧を出すときは「関連レコード」、明細行を増やすときは「明細表」を使います。', '引用其他应用资料用「引用其他应用」，展示关联列表用「关联记录」，需要多行明细用「明细表」。'],

  // Property panel (3-tier)
  tierBasic: ['基本設定', '基本设置'],
  tierAdvanced: ['詳細設定', '高级设置'],
  tierDelete: ['削除', '删除'],
  fieldNameLabel: ['項目名', '字段名称'],
  requiredLabel: ['入力を必須にする', '设为必填'],
  showInListLabel: ['一覧に表示する', '在列表中显示'],
  showInListDefaultName: ['一覧', '默认列表'],
  presentationLabel: ['表示形式', '显示方式'],
  optionsHeading: ['選択肢', '选项内容'],
  optionLabelPlaceholder: ['選択肢の表示名', '选项显示名称'],
  addOptionBtn: ['選択肢を追加', '添加选项'],
  deactivateOption: ['無効にする', '停用'],
  reactivateOption: ['有効に戻す', '重新启用'],
  optionDeactivatedTag: ['無効', '已停用'],
  removeNewOption: ['取り消す', '移除'],
  displayTextLabel: ['表示する文字', '显示文字'],
  decimalPlacesLabel: ['小数点以下の桁数', '小数位数'],
  saveFieldBtn: ['設定を保存', '保存设置'],
  saveAndAddBtn: ['設定を完了して追加', '完成配置并添加'],
  savedFieldNotice: ['項目の設定を保存しました。', '字段设置已保存。'],
  discardPendingBtn: ['配置をやめる', '取消添加'],
  pendingConfigureNote: ['参照先のアプリと照合する項目を選んで保存すると、この位置に追加されます。', '请选择关联的应用和匹配字段并保存，即可完成添加。'],

  // Advanced settings
  managementNumberLabel: ['管理番号（自動）', '管理编号（自动）'],
  managementNumberHelp: ['システムが自動で割り当てた識別番号です（変更不可）。', '由系统自动分配的内部识别编号（不可修改）。'],
  defaultValueLabel: ['初期値', '默认值'],
  defaultMultiHelp: ['初期状態で選択する選択肢を選んでください。', '勾选默认选中的选项。'],
  defaultNowLabel: ['登録時の日時を自動で入れる', '默认使用填写时的日期/时间'],
  minLengthLabel: ['最小文字数', '最少字数'],
  maxLengthLabel: ['最大文字数', '最多字数'],
  minValueLabel: ['最小値', '最小值'],
  maxValueLabel: ['最大値', '最大值'],
  roundingModeLabel: ['端数処理', '舍入方式'],
  roundingHalfUp: ['四捨五入', '四舍五入'],
  roundingFloor: ['切り捨て', '向下取整'],
  roundingCeil: ['切り上げ', '向上取整'],
  thousandsSeparatorLabel: ['3桁ごとにカンマで区切る', '使用千位分隔符'],
  unitSymbolLabel: ['単位の記号', '单位符号'],
  unitPositionLabel: ['単位の位置', '单位位置'],
  unitPrefix: ['数字の前（例：¥100）', '数字前（如：¥100）'],
  unitSuffix: ['数字の後（例：100円）', '数字后（如：100元）'],
  displayFormatLabel: ['表示形式', '显示格式'],
  formatPlain: ['そのままの数', '普通数字'],
  formatGrouped: ['カンマ区切り', '千位分隔数字'],
  formatDate: ['日付', '日期'],
  formatDatetime: ['日時', '日期时间'],
  formatTime: ['時刻', '时间'],
  formatDurationHm: ['時間（時:分）', '时长（时:分）'],
  formatDurationDhm: ['時間（日・時:分）', '时长（天·时:分）'],
  hideFormulaLabel: ['入力画面で計算式の内容を隠す', '在表单中隐藏计算过程'],
  arrangementLabel: ['選択肢の並べ方', '选项排列方式'],
  arrangementHorizontal: ['横並び', '横向排列'],
  arrangementVertical: ['縦並び', '纵向排列'],
  thumbnailSizeLabel: ['画像の縮小表示サイズ', '图片缩略图大小'],
  thumbnailDefault: ['標準', '标准'],
  hideNameLabel: ['フォーム上で項目名を隠す', '在表单中隐藏字段名'],
  uniqueValueLabel: ['他のレコードと重複を許さない', '不允许与其他记录重复'],
  searchModeLabel: ['検索での扱い', '搜索用途'],
  searchModeNone: ['指定なし', '不指定'],
  searchModeName: ['名前・名称として使う', '作为名称/标题'],
  searchModeKana: ['フリガナとして使う', '作为拼音/假名'],
  searchModeCustomerId: ['顧客番号として使う', '作为客户编号'],
  selectorCandidatesLabel: ['選択できる候補を絞る（未選択なら全員が対象）', '限定可选人员/部门（不选则全部可选）'],
  selectorLoading: ['候補を読み込み中…', '正在加载可选项…'],
  selectorUnavailable: ['利用できない候補', '已停用的候选项'],

  // AutoNumber settings
  autoNumberPrefixLabel: ['先頭につける文字（接頭辞）', '编号前缀'],
  autoNumberNextLabel: ['次の開始番号', '下一个起始序号'],
  autoNumberPaddingLabel: ['数字の桁数（0埋め）', '数字位数（补零）'],
  autoNumberScopeLabel: ['番号を分ける基準項目', '按指定字段分开编号'],
  autoNumberScopeApp: ['アプリ全体で連番にする', '整个应用统一编号'],
  autoNumberEnabledLabel: ['自動採番を有効にする', '启用自动编号'],
  autoNumberImmutableNote: ['すでに採番設定が決まっているため、開始番号などのルールは作成後に変更できません。', '自动编号规则已创建，起始编号和格式创建后不可更改。'],

  // Delete confirmation & impact
  deleteFieldBtn: ['この項目を削除', '删除此字段'],
  deleteConfirmTitle: ['本当に削除しますか？', '确认删除该字段吗？'],
  deleteConfirmBtn: ['削除を確定する', '确认删除'],
  deleteCancelBtn: ['キャンセル', '取消'],
  deleteCheckingImpact: ['影響範囲を確認中…', '正在检查影响范围…'],
  deleteImpactRecords: ['このアプリには現在登録されているデータがあります。公開するとこの項目に入っていたデータも削除されます。', '当前应用中已有记录数据。删除并发布后，该字段中的已有数据也会一并删除。'],
  deleteImpactNoRecords: ['現在登録されているデータはありません。', '当前应用中暂无已录入的记录数据。'],
  deleteImpactFormula: ['計算式の中でこの項目を参照している項目があります。', '有自动计算字段的公式正在使用该字段。'],
  deleteImpactLookup: ['他アプリ参照の設定でこの項目を使っています。', '有「引用其他应用」配置正在使用该字段。'],
  deleteImpactRelated: ['関連レコードの表示条件でこの項目を使っています。', '有「关联记录」配置正在使用该字段。'],
  deleteImpactView: ['一覧の表示列・絞り込み・並び替えでこの項目を使っています。', '有列表视图的显示列、筛选或排序正在使用该字段。'],
  deleteImpactGroup: ['このグループ内に配置されている項目はグループから外れます。', '该分组内的字段将会移出分组。'],
  deleteRecordCountPrefix: ['現在の登録件数：', '当前记录总数：'],
  deleteRecordCountUnit: ['件', '条'],

  // Lookup / Related / Reference / Conditions / Subtable localization
  lookupTitle: ['他アプリ参照の設定', '引用其他应用设置'],
  lookupTargetApp: ['参照元のアプリ', '引用的目标应用'],
  lookupSelectApp: ['アプリを選んでください', '请选择应用'],
  lookupTargetKey: ['照合に使う相手側の項目（重複禁止）', '对方用于匹配的字段（需禁止重复）'],
  lookupSelectKey: ['照合キーを選んでください', '请选择匹配字段'],
  lookupRequiresUnique: ['重複禁止が必要', '需先设为禁止重复'],
  lookupLocalKey: ['このアプリ側の照合項目', '当前应用的匹配字段'],
  lookupSelectLocalKey: ['対応する項目を選んでください', '请选择对应字段'],
  lookupCopyNote: ['取り込んだ項目の値は読み取り専用として保存されます。', '引用的字段值将以只读快照方式保存在当前记录中。'],
  lookupCopyFrom: ['コピー元の項目', '源应用字段'],
  lookupSelectSource: ['コピー元を選択', '选择源字段'],
  lookupCopyTo: ['このアプリの保存先項目', '当前应用保存字段'],
  lookupSelectTarget: ['保存先を選択', '选择目标字段'],
  lookupRemoveCopy: ['行を削除', '删除此行'],
  lookupAddCopy: ['コピー項目を追加', '添加引用字段'],
  lookupNoOtherApps: ['参照できる他のアプリがありません。先に別アプリを作成してください。', '暂无可引用的其他应用，请先创建另一个应用。'],

  relatedTitle: ['関連レコードの設定', '关联记录设置'],
  relatedLocalField: ['このアプリの照合項目', '当前应用的匹配字段'],
  relatedTargetApp: ['関連づけるアプリ', '关联的目标应用'],
  relatedTargetField: ['相手アプリの照合項目', '目标应用的匹配字段'],
  relatedSelectField: ['項目を選んでください', '请选择字段'],
  relatedPageSize: ['1ページの表示件数', '每页显示条数'],

  referenceDisplayTitle: ['参照結果の表示設定', '引用结果显示设置'],
  referenceDisplayFields: ['表示する項目', '要显示的字段'],
  referenceSortField: ['並び順の基準', '排序依据'],
  referenceSortRecordNo: ['レコード番号', '记录编号'],
  referenceSortDirection: ['並び順', '排序方向'],
  referenceSortAsc: ['昇順（小さい順）', '升序'],
  referenceSortDesc: ['降順（大きい順）', '降序'],

  conditionsLegend: ['絞り込み条件（すべてに一致）', '筛选条件（需全部满足）'],
  conditionField: ['項目', '字段'],
  conditionMissingField: ['削除された項目', '已移除的字段'],
  conditionOperator: ['条件', '条件'],
  conditionValue: ['値', '值'],
  conditionRemove: ['条件を削除', '删除条件'],
  conditionAdd: ['条件を追加', '添加条件'],
  condEq: ['次の値と等しい', '等于'],
  condNe: ['次の値と等しくない', '不等于'],
  condEmpty: ['空である', '为空'],
  condNonempty: ['空でない', '不为空'],
  condCurrentUser: ['ログイン中のユーザー', '当前登录人'],
  condCurrentUserGroup: ['ログイン中ユーザーの所属組織・グループ', '当前登录人所属分组'],

  subtableTitle: ['明細表の設定', '明细表设置'],
  subtableNote: ['明細表の中では、文字・数字・日付・選択肢・計算などの項目を複数行で入力できます。', '明细表支持在每条记录内动态填写多行明细，可用于订单条目、报销清单等场景。'],
  subtableMinRows: ['最小行数', '最少行数'],
  subtableMaxRows: ['最大行数', '最多行数'],
  subtableAddRows: ['行の追加を許可', '允许新增行'],
  subtableDeleteRows: ['行の削除を許可', '允许删除行'],
  subtableReorderRows: ['行の並べ替えを許可', '允许调整行顺序'],
  subtableChildFallback: ['明細項目', '明细列'],
  subtableChildName: ['列名', '列名称'],
  subtableChildType: ['種類', '列类型'],
  subtableChildRequired: ['必須', '必填'],
  subtableChildUnique: ['この明細表内で重複禁止', '同一条记录内禁止重复'],
  subtableRemoveChild: ['列を削除', '删除列'],
  subtableAddChild: ['列を追加', '添加列'],
} as const;

export const componentNames = {
  text: ['文字入力', '单行文本'],
  multiline: ['文章', '多行文本'],
  number: ['数字', '数字'],
  radio: ['選択肢（ボタン）', '单选按钮'],
  checkbox: ['チェックボックス', '复选框'],
  select: ['選択肢（単一）', '下拉单选'],
  multiselect: ['複数選択リスト', '多选列表'],
  date: ['日付', '日期'],
  time: ['時刻', '时间'],
  datetime: ['日時', '日期时间'],
  url: ['リンク', '链接'],
  phone: ['電話番号', '电话号码'],
  email: ['メール', '邮箱'],
  autoNumber: ['自動採番', '自动编号'],
  attachment: ['ファイル', '附件'],
  user: ['担当者', '负责人'],
  organization: ['組織・部署', '组织・部门'],
  group: ['グループ選択', '用户组选择'],
  richText: ['書式メモ', '富文本'],
  calculation: ['計算', '自动计算'],
  lookup: ['他アプリ参照', '引用其他应用'],
  table: ['明細表', '明细表'],
  related: ['関連レコード', '关联记录'],
  layout: ['レイアウト', '布局'],
  label: ['ラベル', '文字说明'],
  separator: ['区切り線', '分隔线'],
  blank: ['空白', '留白'],
  groupLayout: ['グループ', '分组框'],
} satisfies Record<FieldType | 'label' | 'separator' | 'blank' | 'groupLayout', [string, string]>;

export const componentCategories = {
  common: ['よく使う', '常用'],
  input: ['入力', '输入'],
  selection: ['選択', '选择'],
  integration: ['連携', '关联'],
  layout: ['レイアウト', '布局'],
  system: ['システム', '系统'],
} as const;

const preference = 'suzubase.language';
function initialLanguage(): Language {
  try { return localStorage.getItem(preference) === 'zh' ? 'zh' : 'ja'; }
  catch { return 'ja'; }
}
const Locale = createContext<{ language: Language; choose: (language: Language) => void }>({
  language: 'ja', choose: () => undefined,
});

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setLanguage] = useState(initialLanguage);
  return <Locale.Provider value={{ language, choose: (next) => {
    setLanguage(next);
    try { localStorage.setItem(preference, next); } catch { /* Storage may be unavailable. */ }
  } }}>{children}</Locale.Provider>;
}

export type MessageKey = keyof typeof messages;
export type Translate = (key: MessageKey) => string;

export function useLanguage() {
  const locale = useContext(Locale);
  return { ...locale, t: (key: MessageKey) => messages[key][locale.language === 'ja' ? 0 : 1] };
}

export function LanguageSwitcher() {
  const { language, choose, t } = useLanguage();
  return <label>{t('language')} <select value={language} onChange={(event) => choose(event.target.value === 'zh' ? 'zh' : 'ja')}>
    <option value="ja">日本語</option>
    <option value="zh">中文</option>
  </select></label>;
}

export function localizedField<T extends FieldDefinition>(field: T, language: Language): T {
  const label = field.attributes?.labels?.[language];
  if (!label && !field.table) return field;
  return {
    ...field,
    ...(label && {
      name: label,
      ...(field.layoutElement?.kind === 'group' && { layoutElement: { ...field.layoutElement, text: label } }),
    }),
    ...(field.table && { table: { ...field.table, fields: field.table.fields.map((child) => ({
      ...child, name: child.attributes?.labels?.[language] ?? child.name,
    })) } }),
  };
}
