'use strict';
const { runJourney } = require('./journey.cjs');
runJourney({
  id: 't4-retail-stock',
  appName: '在庫管理P4',
  fields: [
    { component: 'common-text', name: '品名', defaultName: '文字入力' },
    { component: 'common-date', name: '入出庫日', defaultName: '日付' },
    { component: 'common-select', name: '区分', defaultName: '選択肢', options: ['入庫', '出庫', '棚卸'] },
    { component: 'common-user', name: '担当', defaultName: '担当者' },
    { component: 'common-multiline', name: '数量メモ', defaultName: '文章' },
  ],
  values: { '品名': 'テスト商品A', '入出庫日': '2027-01-10', '区分': '入庫', '担当': 'COLLEAGUE', '数量メモ': '10個入庫' },
  readback: 'テスト商品A',
});
