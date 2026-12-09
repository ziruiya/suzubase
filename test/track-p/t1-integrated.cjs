'use strict';
const { runJourney } = require('./journey-integrated.cjs');
runJourney({
  id: 't1-store-reservation-integrated',
  appName: '店舗予約INT',
  fields: [
    { component: 'common-text', name: '氏名', defaultName: '文字入力' },
    { component: 'input-datetime', name: '予約日時', defaultName: '日時', expand: '入力' },
    { component: 'common-select', name: 'メニュー', defaultName: '選択肢', options: ['カット', 'カラー', 'パーマ'] },
    { component: 'common-user', name: '担当スタッフ', defaultName: '担当者' },
    { component: 'common-multiline', name: '備考', defaultName: '文章' },
  ],
  values: { '氏名': '予約テスト太郎', '予約日時': '2027-01-10T10:00', 'メニュー': 'カット', '担当スタッフ': 'COLLEAGUE', '備考': '初回テスト' },
  readback: '予約テスト太郎',
});
