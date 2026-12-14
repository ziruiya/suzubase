# J4 返工（P2×9＋P3-1）窄幅復審裁決 — 2026-12-14

- 候选：exceed/j4 @ 1ce82a2（代码 37a49e7＋证据 1ce82a2，基线 dd2f5ac），worktree /root/dev/suzubase-j4
- 审查者：独立主审（施工方と分離）。只审不改・不合 main・不部署。
- 依据：前審裁決 REVIEW-VERDICT-J4-20261214.md（P2×9＋P3×3 の原登記口径）、
  返工証拠包 P2-REWORK-20261214.md 全文、返工 diff（dd2f5ac..37a49e7、9 files）全文亲读、
  rework-*.log 全件亲読、主审自起 fresh 隔离栈での定向套件亲跑。

## 結論：PASS_WITH_FILING

P0／P1／新規 P2 なし。P3 留档 1 件（裁断①の注記）。
**J4 の合流前置（P2×9＋P3-1）は本審をもって全清**とする。ただし本裁決は合流批准
ではない（合流自体は合流序の管轄。0118–0121 の renumber（予期 0122–0125）と
C17 系列証拠ファイルの合流時入仓は機械事項として残る）。
部署硬門（全合流後・安静窗口 R5-14 単跑）は本審に影響されない。

## 主审亲验サマリ（施工方自験の不採用事項）

- 主审が sbj4c2 配方で fresh 隔离栈を自起（空库・**121 遷移**適用を実数確認・
  API/MCP health ok）し、`j4-mail-sharing.test.cjs` を亲跑 →
  **tests 21／pass 20／fail 0**（子項 20 件全過。ファイル級の 1 件は子項完了後に
  桩 server が事件循環を保持して残存する既知形態＝P3-2 で、主审側でも再現し
  timeout 収割で終了）。施工方ログ（sbj4-j4-rework-run2.log、20/20）とも一致。
  審査後に栈は拆浄（3050/3051/5195/18777/15481 全空、sbj4-pg 削除）。
- 返工 diff 全文を亲読し、各 P2 の実装が簡報原文どおりであることをコードで確認
  （下記逐件）。自查 2 件は主审が独立に再検算：mail controller の装饰器 **54 件**と
  openapi 契約の method 条目 **54 件**が二法で一致（/docs-json 618 路径中の mail
  54 路由・零欠落の主張と整合）；`new MailSharingService(` の手動構築点は
  mail-pull.ts:365 の 1 箇所のみで、constructor 署名は本 diff で不変（grep 亲跑）。

## P2×9＋P3-1 逐件判定（全件：閉）

| # | 判定 | 主审根拠 |
|---|---|---|
| P2-1 | **閉** | サービス層：createApplication／createAccount／createItemDef が租户 Tx 内で件数検査し安定コード（mail_application_limit／mail_account_limit／mail_item_def_limit、HTTP 400・固定文）で拒否（diff 亲読）。DB 層：遷移 0121 の BEFORE INSERT trigger（3 表）が pg_advisory_xact_lock で範囲を直列化し、例外文がちょうど安定コード、service の run() が asMailLimitError で同形に復元（亲読）。定向ケース（5/5/20 通過・6/6/21 件目拒否・**直插 SQL の trigger 拒否**含む）を主审亲跑で PASS 確認。 |
| P2-2 | **閉** | mail-pull の fetch 範囲が `${lastUid+1}:${lastUid+200}`（MAX_PULL_PER_CYCLE=200）に変更され、カーソルは保存分のみ前進（diff 亲読）。205 件ケース（1 周期目 200 件・last_uid=200、2 周期目残 5 件・205、無損失・無重複）を主审亲跑で PASS 確認。 |
| P2-3 | **閉** | 旧 /test を廃し /test-imap・/test-smtp の分離探针に置換（controller＋openapi 両方に登録、diff 亲読）。失敗は HTTP 400 {code: mail_connection_failed, probe, category∈auth/connection/tls/other, 固定文} で、原文 message を返す経路は消滅。分類は classifyMailPullError の再利用＋SMTP 側コード（EAUTH／ECONNECTION／ESOCKET）拡張（亲読）。定向ケース（誤パスワード→auth・本文に AUTHENTICATIONFAILED を含まない断言、死ポート→両探针 connection）を主审亲跑で PASS 確認。 |
| P2-4 | **閉** | upsertGrant が設定時に包含関係を検証（edit/delete に view 無し、send に view+edit 無しは mail_grant_inconsistent で拒否し無変更、diff 亲読）。saveDraft／updateDraft／stageAttachment は edit 把关へ是正、sendMessage（両経路）・replyMessage は requireSend（view+edit+send）へ。定向ケース（level 9/8/2 は設定時エラー、3 は下書き可・送信拒否、11 は送信可・ごみ箱拒否、グループ 15 不変）を主审亲跑で PASS 確認。 |
| P2-5 | **閉**（式样は裁断①） | executeTransfer 成功 Tx 内（phase 3）で対象ごとに `#/records/<appId>/<recordId>` を 1 行ずつスレッドメモへ追記（既存行保持、diff 亲読）。手動転記ケースのメモ含有断言を主审亲跑で PASS 確認。 |
| P2-6 | **閉** | 新規監査アクションの書込点を diff で全件亲読：sort_rule／transfer_config／folder 各 created・updated（renamed）・deleted、thread.restored（件数付き）、thread.viewed、draft.created／updated／deleted、thread.exported（件数付き）、grant.deleted（主体付き）、transfer.executed（成否・手動自動とも）、sort.applied・thread.purged（worker・system actor）。docs/mail-sharing.md に §7 対応表（公式モジュール対応、Customer／System は該当なし＋理由）を亲読。API 側 16 件を歩く定向ケース＋worker 側ケースを主审亲跑で PASS 確認。 |
| P2-7 | **閉** | listRecordMail がレコード実在検証（他アプリ／削除済は 404）→メール型フィールド値（小文字化・重複除去）を収集→from/to/cc が触れる全スレッドの全メッセージ（触れたものを matched で標示）を呼出者の view 権限で絞って返す（diff 亲読）。応答 schema（emailAddresses／threads）も openapi 側に反映。Web の RecordMailPanel（転記一覧＋スレッドツリー＋作成差し込み口、宛先プリフィル）を mail.tsx diff で確認。定向ケース（Alice@Example.Test の正規化・履歴連携・非接触返信のツリー含有）を主审亲跑で PASS 確認。 |
| P2-8 | **閉** | threadListQuery に担当者・確認者・緊急度（1–3）・項目（itemDefId＋itemValue、スカラー／配列両形）・期間（lastAt）・本文（bodyText ILIKE・LIKE 轉義付き）の 6 维度を追加し、一覧と CSV が共有 threadConditions() を使用（diff 亲読＝同口径成立）。定向ケース（各维度の一致／不一致の対照）を主审亲跑で PASS 確認。 |
| P2-9 | **閉** | processMailPull が保存ありの場合に runAutoTransfers の後 notifyNewMail を実行：管理者＋view 付与保持者（直接／グループ経由、無効化メンバー除外）へ MAIL_NEW_MAIL を通知センターへ落库、insertMailNotification の (message, recipient) 重複除去と租户のメール通知設定連動を確認（diff 亲読）。worker 側定向ケース（管理者と view 付与メンバーの両方に新着行）を主审亲跑で PASS 確認。 |
| P3-1 | **閉** | formatAddress が表示名を落としアドレスのみ・小文字化に変更（from／to／cc 共通、diff 亲読）。転記先レコードの from 値がちょうど alice@example.test である断言を主审亲跑で PASS 確認。§2.5 凍結表と一致。 |

## 全量・周辺の対账（主审亲読）

- db 全量（rework-db-full.log）：929／917／12。12 件を逐名帰属——基線 5
  （P3-C・P3-D・R6C-C1・R6C-C3・SG-A-19）＋対齐 5（W3-04・P4-T5・R5B-04・
  R5B-08・SG-B-21）＋文件級 2（j4-mail-sharing＝子項 20/20 全過後の残存形態、
  sample-guest＝18777 桩ポート占有で 98ms 死、同栈単跑 6/6 PASS を
  rework-rerun-sample-guest.log で亲読）。**登記集外の失敗ゼロ**。migration は
  F1 修复どおり套件内 PASS。
- browser 全量（rework-browser-full.log）：61／57／4＝許可集 {DS-1, Gate 1,
  B2G-W6}＋集合外 N4 の 1 件（裁断②）。browserup の do_wait 楔死は J1-S4-8
  既知同族・確切 PID 処置で、証拠の効力に影響なし。
- audit-integrity（rework-audit-integrity.log）：exit 0、9/9 検 PASS、failures 0
  を亲読。Web typecheck exit 0。
- 遷移口径：本树 0118–0121・journal 121 件・主审の fresh 適用でも 121 を実数。
  0121 は trigger のみの追加で既存表の変更なし。合流時 renumber（予期 0122–0125）
  は合流序の管轄で本審の欠陥としない。C17 系列証拠の未追跡ファイルが合流証拠
  提交で一括入仓される安排は、包の申告どおり登記するに留める。

## 裁断① P2-5 record URL 式样 → 採用を確認（注記付き）

`#/records/<appId>/<recordId>` を**採用として確認**する。判据：
1. 簡報 §2.5／C8 の要件は「転記 URL のメモへの回写」であり、URL の形そのものは
   凍結されていない。本製品にはレコード URL の既成約定が**存在しない**（主审が
   Web 全体の hash 利用を亲查：hash は招待・SAML・通知ディープリンクの
   `#key=value` 形のみで、パス型ルーティングは無い。記録画面への遷移は
   MailTarget 等の状態オブジェクトで運ばれる）。したがって本式样は流用ではなく
   **新規約定の制定**であり、appId と recordId の両方を含む形は一意な所在標識
   として十分である。
2. ただし証拠包の根拠文（「`#/mail/...` in MailTarget links が製品の約定」）は
   **不正確**である——MailTarget は型であって URL ではなく、`#/mail/...` という
   リンクは製品内に存在しない（P3-R1 として留档）。
3. 実務上の性質：現状この文字列は Web で解決可能なディープリンクではなく
   メモ上の所在標識である。将来 hash ルーティングを実装する場合は本式样を
   そのまま実装側の正とすることを推奨する（本批の閉鎖には影響しない）。

## 裁断② browser 集合外 N4 → 環境性として銷账

- 失敗原文（rework-browser-full.log 亲読）：n4-surfaces.test.cjs:62、
  偏好の読み戻しで `"" !== "12h"`（再入場直後に保存済み時刻形式が空で返る
  レース）、12.9s。同栈単跑（rework-rerun-browser-n4.log）は PASS・exit 0。
- 交集亲查：本 diff が触れるのはメール機能と i18n のメール文言 4 件のみで、
  偏好の保存／読戻し経路には一切触れていない。C17 の browser 全量では N4 は
  通過していた（失敗は許可集 3 件のみ）。
- 判定：保存の非同期反映を待たない読み戻しレースという既知の browser 套件
  タイミング形態であり、**環境性として銷账**する。安静窗口で同署名が再現した
  場合は偏好永続化側の実欠陥として回开すること（留档条件）。

## 裁断③ R5B 対齐件の失敗項移動 → 対齐口径は仍成立

三輪の原文を亲読した：
1. populated 対齐復跑（rework-rerun-align-r5b.log）：R5B-04・R5B-08 が失敗
   （これが対齐集としての登記どおりの姿）。
2. fresh 対齐復跑（rework-rerun2-align-r5b-fresh.log）：R5B-04・R5B-08 は
   PASS し、代わりに R5B-02 がパイプラインのタイミング断言
   （1.9s 時点で failed 予期が processing）で失敗。
3. 同栈再跑（rework-rerun3-align-r5b.log）：**8/8 全過**・exit 0。

失敗項が輪ごとに移動し、同栈再跑で全過する挙動は、R5B のパイプライン
タイミング断言が負荷感受性であることの実証であり、W3-04 で確定した
「人口×窗口」機序と同族である。本 diff は添付・検索のコード経路に一切
触れていない。よって：
- **対齐口径（対齐集＝基線 5＋対齐 5 の登記と配方復証による処置）は仍成立**。
- R5B-02 の一過性失敗は同型 flake として本裁断で銷账し、登記集の新規成员
  とはしない（再跑 8/8 が附証）。安静窗口で同署名が再現した場合は回开する
  こと（留档条件）。

## 裁断④ API 静默死亡の第二次復発 → 専項を立てる。ただし J4 合流は拦しない

事実（包＋ログ亲読）：本批の初回全量（08:25 開始）は db 段階の約 1 分で
API プロセス（pid 1366152）が消失し、ログは処理済みエラーの途中で終了、
以後は ECONNREFUSED の級聯で 831 結果／726 失敗となり執行者が中止・留档
した（rework-db-full-aborted1.log を主审も亲読、ECONNREFUSED の級聯形態を
確認）。発生窓は X-S7 線の stackup＋build と重なり、他 2 線の套件も並行
していた。再跑は 5 秒間隔の API 看門を付け、db 段階を通じて API の生存・
応答を全サンプルで確認し完走した。ポート 3050 を参照する他線スクリプトは
無く（grep 申告）、テスト側が API を殺す経路も無い。OOM の記録は本機に
無く、根因は**未証のまま**である。

定性と処置：
- これは X-S7 合流輪の P3-3（stackup#2 API 静默死亡・根因未定・「安静条件
  下再現即升級」）と**同一署名の第二次復発**である。今回も多線並行負荷下で
  あって安静条件ではないが、同一署名が 2 回観測され、かつ全量証拠を丸ごと
  毀損する（726 件級聯）損害形態である以上、P3 留档のまま観察を続ける
  段階は過ぎたと判断する。**跨線の試験環境専項として立項すること**：
  範囲は (a) 次回発生時の証拠保全（カーネル／cgroup の OOM・終了記録、
  プロセス終了コード、dmesg の採取手順）、(b) API プロセスの死活監視と
  死因の切り分け（シグナル・メモリ・同時並行負荷との相関）、(c) 結論が
  出るまでの全量実行時の看門常設化。
- **J4 合流は拦しない**。根拠：本 diff は API のプロセス生命周期・起動・
  資源管理のコードに一切触れておらず、再跑（看門付き）は完走し本審の
  亲跑でも API は正常であった。毀損されたのは初回全量の証拠であって
  製品の挙動ではなく、再跑証拠で置換済みである。環境側の未定根因を本批の
  合流前置にすると、無関係な全批が同じ理由で止まる。
- ただし専項の初回取証は、**部署硬門 R5-14 の安静窗口単跑より前に**完了
  させること。R5-14 実行中に同署名が出れば硬門の証拠自体が毀損するためで、
  これは R5-14 側の実施条件であり、J4 の合流前置ではない。

## 欠陥清単

### P3（留档）
- **P3-R1** 転記 URL 式样の根拠文の不正確さ：証拠包が根拠とした
  「`#/mail/...` リンク約定」は製品内に存在せず、式样は新規約定の制定が
  正しい記述である（裁断①）。あわせて、当該 URL は現状ディープリンクと
  して解決可能でないことを docs 側に一言注記することを推奨する。

新規 P0／P1／P2：なし。前審 P3-2（j4 ファイル残存形態）・P3-3（出廠状態
4 種）は本批の範囲外として前審どおり留档（P3-2 の形態は主审亲跑でも
再現・確認済み）。

## 未審範囲（明示）

- J4 本体の再審（C1–C17 の原判定は前審裁決が正）。
- Web 画面の目視検証（RecordMailPanel 等は diff 亲読まで。実機表示は未実施）。
- 実在 IMAP/SMTP サーバ対向（桩対向のみ。零接口が仕様）。
- 合流時の renumber 実施結果、C17 証拠ファイルの入仓結果（合流序の管轄）。
- R5-14 安静窗口単跑（部署硬門、本審対象外）。
- API 静默死亡の根因そのもの（裁断④の専項の管轄）。

## 結び

返工 10 件（P2×9＋P3-1）は全件、簡報原文どおりの実装で閉じられ、主审の
亲跑・亲読で実証された。合流前置は全清である。四件の裁断は上記のとおり：
URL 式样は新規約定として採用（根拠文の不正確さのみ P3 留档）、N4 は環境性
銷账、R5B 対齐口径は維持、API 静默死亡は専項立項・ただし J4 合流は
拦しない。以上をもって **PASS_WITH_FILING** とする。本裁決は合流批准
ではない。
