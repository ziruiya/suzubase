'use strict';
const { runJourney } = require('./journey.cjs');
runJourney({
  id: 't2-sales',
  appName: '営業商談P2',
  fields: [
    { component: 'common-text', name: '会社名', defaultName: '文字入力' },
    { component: 'common-date', name: '商談日', defaultName: '日付' },
    { component: 'common-select', name: '確度', defaultName: '選択肢', options: ['高', '中', '低'] },
    { component: 'common-user', name: '担当営業', defaultName: '担当者' },
    { component: 'common-multiline', name: '商談メモ', defaultName: '文章' },
  ],
  values: { '会社名': 'テスト商事', '商談日': '2027-01-10', '確度': '高', '担当営業': 'COLLEAGUE', '商談メモ': '初回訪問' },
  readback: 'テスト商事',
});
