import type { formulaFunctions, formulaOperators } from './fields';

type LocalizedDescription = { zh: string; ja: string; descZh: string; descJa: string };

export const formulaFunctionPresentation = {
  SUM: { zh: '求和', ja: '合計', descZh: '把几个数字加起来', descJa: '数字を合計する' },
  AVERAGE: { zh: '平均', ja: '平均', descZh: '求几个数字的平均值', descJa: '数字の平均' },
  MAX: { zh: '最大值', ja: '最大', descZh: '取最大的一个', descJa: 'いちばん大きい値' },
  MIN: { zh: '最小值', ja: '最小', descZh: '取最小的一个', descJa: 'いちばん小さい値' },
  COUNT: { zh: '计数', ja: '件数', descZh: '数一共有几个', descJa: '件数を数える' },
  ROUND: { zh: '四舍五入', ja: '四捨五入', descZh: '按指定位数四舍五入', descJa: '指定した桁で四捨五入' },
  ROUNDUP: { zh: '向上取整', ja: '切り上げ', descZh: '往大里凑整', descJa: '指定した桁で切り上げ' },
  ROUNDDOWN: { zh: '向下取整', ja: '切り捨て', descZh: '往小里凑整', descJa: '指定した桁で切り捨て' },
  ABS: { zh: '绝对值', ja: '絶対値', descZh: '去掉负号，变成正数', descJa: 'マイナスを取る' },
  IF: { zh: '如果', ja: 'もし〜なら', descZh: '根据条件选择真值或假值', descJa: '条件に応じて真の場合と偽の場合の値を切り替える' },
  IFS: { zh: '多条件判断', ja: '条件で切り替え', descZh: '返回第一个成立条件对应的值', descJa: '最初に成立した条件に対応する値を返す' },
  AND: { zh: '并且', ja: 'すべて満たす', descZh: '判断所有条件是否都成立', descJa: 'すべての条件が成立するかを調べる' },
  OR: { zh: '或者', ja: 'いずれか満たす', descZh: '判断是否至少有一个条件成立', descJa: 'いずれかの条件が成立するかを調べる' },
  NOT: { zh: '取反', ja: '〜でない', descZh: '把真变成假，把假变成真', descJa: '真と偽を反転する' },
  CONCAT: { zh: '拼接文字', ja: '文字をつなげる', descZh: '把多个值按顺序拼成文字', descJa: '複数の値を順番につないで文字列にする' },
  LEFT: { zh: '取左侧文字', ja: '左から取り出す', descZh: '从左侧取指定个数的字符', descJa: '左から指定した文字数を取り出す' },
  RIGHT: { zh: '取右侧文字', ja: '右から取り出す', descZh: '从右侧取指定个数的字符', descJa: '右から指定した文字数を取り出す' },
  MID: { zh: '取中间文字', ja: '途中から取り出す', descZh: '从指定位置起取指定个数的字符', descJa: '指定した位置から必要な文字数を取り出す' },
  LEN: { zh: '文字长度', ja: '文字の長さ', descZh: '计算文字包含的 Unicode 码点数', descJa: '文字列の Unicode コードポイント数を数える' },
  CONTAINS: { zh: '包含文字', ja: '文字を含むか', descZh: '判断文字是否包含指定的内容', descJa: '指定した文字列が含まれるかを調べる' },
  TODAY: { zh: '今天', ja: '今日', descZh: '取得服务器本地日期', descJa: 'サーバーの現地時刻で今日の日付を取得する' },
  DATE: { zh: '构造日期', ja: '日付を作る', descZh: '用年、月、日构造日期', descJa: '年・月・日から日付を作る' },
  YEAR: { zh: '年', ja: '年を取り出す', descZh: '取出日期中的年份', descJa: '日付から年を取り出す' },
  MONTH: { zh: '月', ja: '月を取り出す', descZh: '取出日期中的月份', descJa: '日付から月を取り出す' },
  DAY: { zh: '日', ja: '日を取り出す', descZh: '取出日期中的日号', descJa: '日付から日を取り出す' },
  DATEDIF: { zh: '日期差', ja: '日数の差', descZh: '计算结束日期减去开始日期的天数', descJa: '終了日から開始日を引いた日数を求める' },
} satisfies Record<(typeof formulaFunctions)[number], LocalizedDescription>;

export const formulaOperatorPresentation = {
  '+': { symbol: '+', zh: '加', ja: '足す', descZh: '把数字相加', descJa: '数字を足す' },
  '-': { symbol: '−', zh: '减', ja: '引く', descZh: '从前一个数字减去后一个', descJa: '前の数字から後の数字を引く' },
  '*': { symbol: '×', zh: '乘', ja: '掛ける', descZh: '把数字相乘', descJa: '数字を掛ける' },
  '/': { symbol: '÷', zh: '除', ja: '割る', descZh: '用前一个数字除以后一个', descJa: '前の数字を後の数字で割る' },
  '&': { symbol: '&', zh: '拼接', ja: 'つなげる', descZh: '把文字接起来', descJa: '文字をつなげる' },
  '=': { symbol: '=', zh: '等于', ja: '等しい', descZh: '判断两个值是否相等', descJa: '2 つの値が等しいかを調べる' },
  '!=': { symbol: '≠', zh: '不等于', ja: '等しくない', descZh: '判断两个值是否不同', descJa: '2 つの値が異なるかを調べる' },
  '<': { symbol: '<', zh: '小于', ja: 'より小さい', descZh: '判断前一个值是否小于后一个', descJa: '前の値が後の値より小さいかを調べる' },
  '<=': { symbol: '≤', zh: '小于等于', ja: '以下', descZh: '判断前一个值是否小于或等于后一个', descJa: '前の値が後の値以下かを調べる' },
  '>': { symbol: '>', zh: '大于', ja: 'より大きい', descZh: '判断前一个值是否大于后一个', descJa: '前の値が後の値より大きいかを調べる' },
  '>=': { symbol: '≥', zh: '大于等于', ja: '以上', descZh: '判断前一个值是否大于或等于后一个', descJa: '前の値が後の値以上かを調べる' },
} satisfies Record<(typeof formulaOperators)[number], LocalizedDescription & { symbol: string }>;
