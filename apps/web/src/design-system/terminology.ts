/* SuzuBase terminology — R3 §3.5 full table (B0 deliverable).
   Japanese is the fixed baseline; zh follows the same decisions.
   Rules: every new UI string goes through the i18n dictionary (R3 §6.5);
   batches B1–B7 migrate existing surfaces term by term, and the
   integration gate re-checks the whole site against this table. */

export interface TermEntry { from: string; to: string; note?: string }

/** Renamed terms: current wording → fixed wording (R3 §3.5 excerpt, complete). */
export const RENAMED_TERMS: TermEntry[] = [
  { from: '管理者ログイン', to: 'ログイン' },
  { from: '公開サンプル', to: '公開デモ' },
  { from: 'サンプルに入る', to: 'デモを体験する' },
  { from: 'ピープル', to: 'メンバー', note: '画面の定位は「組織のメンバー一覧」（R3 §2.8）' },
  { from: '条件検索', to: '詳細検索' },
  { from: '一致', to: '検索方法（部分一致／完全一致／前方一致）', note: '裸の「一致」は禁止。検索方法は完全な意味ラベルで示す（R3 §2.7）' },
  { from: 'アプリの管理番号', to: 'アプリコード', note: '自動生成・詳細設定でのみ変更（R3 §2.4）' },
  { from: '新規レコードとして再利用', to: 'このレコードを複製' },
  { from: 'スレッド要約', to: 'スレッドの要約', note: '表示時はデータ取扱いの一文を併記（R3 §2.3）' },
  { from: 'アプリ通知（整幅ボタン）', to: 'アプリの通知設定', note: '鈴アイコンボタン＋tooltip に収納（R3 §2.5）' },
  { from: '読み込み中…（裸テキスト）', to: 'Skeleton／Spinner', note: '局部小加载のみ Spinner＋「読み込み中」可（R3 §3.4）' },
];

/** Fixed labels and placeholders decided page by page in R3 §1–§2. */
export const FIXED_LABELS: TermEntry[] = [
  { from: '（全局搜索占位）', to: 'アプリ・レコード・コメントを検索', note: 'R3 §1.2' },
  { from: '（应用内快速搜索占位）', to: 'キーワードで検索', note: 'R3 §2.5' },
  { from: '（记录列表主按钮）', to: 'レコードを追加', note: 'R3 §2.5' },
  { from: '（空间创建入口）', to: 'スペースを作成', note: '権限がある場合のみ表示（R3 §1.2）' },
  { from: '（应用创建入口）', to: 'アプリを作成', note: '作成権限がある場合のみ表示（R3 §2.3）' },
  { from: '（通知全读按钮）', to: 'すべて既読', note: '作用範囲＝当前ユーザーの全未読通知を明示（R3 §2.8）' },
];

/** kintone-familiar terms kept unchanged (R3 §3.5). */
export const RETAINED_TERMS: string[] = ['アプリ', 'レコード', 'スペース', '一覧', 'ポータル'];
