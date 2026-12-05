import { createContext, useContext, useState, type ReactNode } from 'react';
import type { FieldType } from '@suzubase/shared-types';

type Language = 'ja' | 'zh';
const messages = {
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
  numericArguments: ['関数の引数には数値を指定します。桁数は −100〜100 の整数です。', '函数接受数字参数。位数须为 −100 至 100 的整数。'],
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
  linkUrl: ['リンク URL', '链接地址'],
  addLink: ['リンクを追加', '添加链接'],
  unnamedField: ['名前のない項目', '未命名字段'],
} as const;

export const componentNames = {
  text: ['文字入力', '单行文本'], multiline: ['複数行の文字入力', '多行文本'],
  number: ['数字', '数字'], radio: ['ラジオボタン', '单选按钮'], checkbox: ['チェックボックス', '复选框'],
  select: ['ドロップダウン', '下拉选择'], multiselect: ['複数選択', '多选'], date: ['日付', '日期'],
  time: ['時刻', '时间'], datetime: ['日時', '日期时间'], url: ['リンク', '链接'], phone: ['電話番号', '电话号码'],
  email: ['メールアドレス', '邮箱'], autoNumber: ['自動採番', '自动编号'], attachment: ['ファイル', '附件'],
  user: ['担当者', '负责人'], organization: ['組織選択', '组织选择'], group: ['グループ選択', '用户组选择'],
  richText: ['リッチテキスト', '富文本'], calculation: ['計算', '计算'], lookup: ['ルックアップ', '查找引用'],
  table: ['明細表', '明细表'], related: ['関連レコード', '关联记录'], layout: ['レイアウト', '布局'],
  label: ['見出し', '标题'], separator: ['罫線', '分隔线'], blank: ['スペース', '空白'],
  groupLayout: ['グループ', '分组'],
} satisfies Record<FieldType | 'label' | 'separator' | 'blank' | 'groupLayout', [string, string]>;

export const componentCategories = {
  common: ['よく使う', '常用'], input: ['入力', '输入'], selection: ['選択', '选择'],
  integration: ['連携', '关联'], layout: ['レイアウト', '布局'], system: ['システム', '系统'],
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

export type Translate = (key: keyof typeof messages) => string;

export function useLanguage() {
  const locale = useContext(Locale);
  return { ...locale, t: (key: keyof typeof messages) => messages[key][locale.language === 'ja' ? 0 : 1] };
}

export function LanguageSwitcher() {
  const { language, choose, t } = useLanguage();
  return <label>{t('language')} <select value={language} onChange={(event) => choose(event.target.value === 'zh' ? 'zh' : 'ja')}>
    <option value="ja">日本語</option>
    <option value="zh">中文</option>
  </select></label>;
}
