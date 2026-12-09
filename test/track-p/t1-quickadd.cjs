'use strict';
const { runJourney } = require('./journey-quickadd.cjs');
runJourney({
  id: 't1-store-reservation-quickadd',
  appName: '店舗予約QA',
  fields: [
    { name: '氏名', quickType: 'common-text' },
    { name: '予約日時', quickType: 'input-datetime' },
    { name: 'メニュー', quickType: 'common-select', options: ['カット', 'カラー', 'パーマ'] },
    { name: '担当スタッフ', quickType: 'common-user' },
    { name: '備考', quickType: 'common-multiline' },
  ],
  values: { '氏名': '予約テスト太郎', '予約日時': '2027-01-10T10:00', 'メニュー': 'カット', '担当スタッフ': 'COLLEAGUE', '備考': '初回テスト' },
  readback: '予約テスト太郎',
});
