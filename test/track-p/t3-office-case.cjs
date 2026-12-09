'use strict';
const { runJourney } = require('./journey.cjs');
runJourney({
  id: 't3-office-case',
  appName: '案件管理P3',
  fields: [
    { component: 'common-text', name: '依頼者', defaultName: '文字入力' },
    { component: 'common-date', name: '受付日', defaultName: '日付' },
    { component: 'common-select', name: '案件種別', defaultName: '選択肢', options: ['相談', '契約', '訴訟'] },
    { component: 'common-user', name: null, defaultName: '担当者' },
    { component: 'common-multiline', name: '進捗メモ', defaultName: '文章' },
  ],
  values: { '依頼者': '依頼テスト花子', '受付日': '2027-01-10', '案件種別': '相談', '担当者': 'COLLEAGUE', '進捗メモ': '受付済み' },
  readback: '依頼テスト花子',
});
