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
} satisfies Record<(typeof formulaFunctions)[number], LocalizedDescription>;

export const formulaOperatorPresentation = {
  '+': { symbol: '+', zh: '加', ja: '足す', descZh: '把数字相加', descJa: '数字を足す' },
  '-': { symbol: '−', zh: '减', ja: '引く', descZh: '从前一个数字减去后一个', descJa: '前の数字から後の数字を引く' },
  '*': { symbol: '×', zh: '乘', ja: '掛ける', descZh: '把数字相乘', descJa: '数字を掛ける' },
  '/': { symbol: '÷', zh: '除', ja: '割る', descZh: '用前一个数字除以后一个', descJa: '前の数字を後の数字で割る' },
  '&': { symbol: '&', zh: '拼接', ja: 'つなげる', descZh: '把文字接起来', descJa: '文字をつなげる' },
} satisfies Record<(typeof formulaOperators)[number], LocalizedDescription & { symbol: string }>;
