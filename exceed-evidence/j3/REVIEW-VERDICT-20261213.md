# J3 REVIEW VERDICT — 2026-12-13（独立主审，G5）

- 候选：exceed/j3 @ 691c654（功能 e14c207 ＋ 证据提交），基准 main@e13daa6。
- 简报：J3-CONSTRUCTION-BRIEF-20261213.md，关闭标准 §3.4 十条。
- 审查方式：主审亲读全部新增代码（mcp.ts／mcp-auth.ts／mcp-tools.ts／feature-gates 差分／compose／docs/mcp.md）、亲读全部证据日志原文、在独立 worktree（/tmp/j3rev @ 691c654）自建栈自跑三套定向测试（28 件）、静态对账 29 工具名×注釈全表。施工方自验只作线索，未作判据。
- 状态确认：未合 main（main 仍 e13daa6）、未 push（无远端 j3 分支）、0 迁移（差分零迁移文件；主审自建栈从空库 migrate 实数 116 条）、正式实例未碰。

## 结论：PASS_WITH_FILING

无 P0／P1／P2。新登记 P3 一件（J3-P3-3），承继 filing 三件（J3-P3-1 既存缺陷定性确认、J3-P3-2 测试基盘观察、B2B-P3-4 不销项）。**可合 main**，合流条件见文末。

## §3.4 关闭标准逐条判定

1. **協議適合 — 合。** sdk-probe.log：官方 SDK 客户端 initialize 成功、tools/list 恰 29、get-records 往返、分级拒否以 tool error 返回。seg2 实测 tools/list 恰 29 且 destructive 集合逐件断言（11 件 true、add-records false）；seg1 对读工具注釈断言。主审静态对账：源码抽出 29 工具名与注釈（readOnly／destructive）与简报 §1.3 官方表逐件比对，**零不一致**。
2. **工具実証（読）— 合。** seg1 'read tools agree with their REST equivalents' 用 assert.deepEqual 对 get-app／get-form-fields／get-form-layout／get-records 与 REST 返回逐件对账（源码亲核），search 与 /search/global 同一服务面。主审自跑 seg1 11/11。
3. **工具実証（書）— 合。** seg2 8/8＋seg3 9/9 主审自跑全过；写工具全经既有服务层（records.batchCreate／update／changeLifecycle、workflowRuntime.batch、comments.create、schema.*、spaces.*），无直连 DB。架构写只落草稿（seg3 首件断言发布面不变），发布唯 deploy-app；deploy 直调 AppSchemaService.publish（app-schema.ts:2274），其内 impact 门（重算＋stale digest 冲突＋blocking unknowns 拒发）代码级亲核成立。
4. **凭据行列（負例）— 合。** HTTP 层：无凭据／session JWT／sba1_／sbd1_／伪 sb1_ 全 401（seg1 实测）；mcp-auth 为闭じた対応——只路由 sbo1_／sb1_／sbg1_ 三前缀，其余结构性 401（scim 族未单测、由闭じた対応代码保证，记为观察不另立项）。sb1_ 跨 app 拒否、租户级工具（get-apps／search／空间系）apiTokenAction=null 结构性不可达；OAuth 架构写 oauthForbidden（seg3 实测拒否）；sbg1_ 仅 search（enforceGrade 首段＋seg1 负例）。
5. **分級強制 — 合。** 注釈を無視した直接 call でも enforceGrade が全 call 強制（限流→分级→実行の順、拒否も監査）。seg1 grading negatives（族・結合・action・scope 四軸）＋seg2 双轴 create 欠如拒否＋seg3 manage 欠如拒否，主审自跑全过。
6. **主体拒否の同等性 — 机制合、負例欠如を P3 登记（J3-P3-3）。** mcp-auth 每请求再導出：OAuth は token 行・grant active・client enabled・member 非 disabled＋memberKind='member'＋sessionVersion 不一致で grant 失効まで SessionGuard 同等；sb1_ は verifyApiToken＋ゲスト発行者拒否；system 主体は verify_* が構造的に返さない。ただし「発行者無効化」「ゲスト発行」に対する **MCP 面定向負例が三套件に無い**（REST 側原語には既存覆盖あり）。关闭条件：后续卫生/测试批补 MCP 面两件負例（無効化発行者の sb1_/OAuth で 401、ゲスト発行 sb1_ で 401）。
7. **FeatureGate — 合。** 注册行 { id: 'j3-mcp', factoryState: 'deferred' } 亲核；seg1 实测：工場態 deferred→404（面不存在応答）、available→200、preview→管理者のみ、再 available 復帰。関停でデータ保たれる点は N1-17 既有语义（状態上書き行のみ、凭据・審計に触れない）＋网关側は読取り専用判定で構造保証。
8. **制限事項の明文一致 — 合。** docs/mcp.md 制限節と简报 §3.1「不做」逐項一致（Documentation MCP 相当なし／tools 以外の原语なし／upload 工具なし／ゲスト面なし／stdio 配布なし／schema:write 追加なし）。添付は既存 fileId 参照のみ、未知 id はサービス層検証で明示エラー（docs 明記）。
9. **回帰 — 合。** db 全量 901 測 10 敗＝基線 5 {P3-C, P3-D, R6C-C1, R6C-C3, SG-A-19}＋対齐条件 5 {W3-04, P4-T5, R5B-04, R5B-08, SG-B-21}，与第 4 批同集合（db-full.log 亲读核对）。5 件の対齐単跑 PASS を merge-reverify-*.log 逐件亲读复证（W3-04 5/5、P4-T5 2/2、R5B-04/08 PASS、SG-B-21 24/24 中 PASS；R5B-07 は round1 flake→round2 8/8，与第 4 批同 profile）。browser 59 測 3 敗 {DS-1, Gate 1（基線）, B2G-W6}：B2G-W6 は第 4 批自身の全量跑でも同署名失敗（31.6s、同 locator timeout、browser-b2gw6-rerun.log 亲读）→ 既存・非 J3 新增の定性成立。差分は REST 既存面コードに一切触れていない（11 文件全て新規面＋注册行＋compose＋docs）。
10. **審計完全性 — 合。** executeMcpTool が成功・分级拒否・サービスエラーの全 call を mcp.tool.call で租户審計へ（拒否は denied:true＋result='denied'）。seg1 審計テストは tenant_audit_events を直接查询し ok≥10／denied≥4 を断言（主审自跑通过）；限流拒否も denied 審計付き（専用 describe、limit=3 で 4 件目拒否＋審計断言）。

## 冻结偏离三处裁断（docs/mcp.md 記載）

1. **tools/list 全員 29、分级は call 時強制 — 受領。** 注釈は MCP 仕様上ヒントであり強制はサーバー側が本筋（简报 §2.3 自身明記）。call 時強制でなければ关闭标准 10（拒否の審計）が構造的に成立しない。実装は凍結分级表どおりで、拒否は全件審計に残る。
2. **add-app 落点 AppSchemaService.createApp — 受領（事実亲核済み）。** 简报映射の AppCreationService（app-creation.ts）は Excel/CSV ファイル導入ウィザード（contentBase64＋列定義必須、名前だけでは作れない）であり落点として誤り。createApp（app-schema.ts:710）は REST 作成面そのもので正しい落点。
3. **upload 工具なし — 受領。** 公式 29 件にも upload は無く、简报 §3.1 で工具集合は凍結済み。添付書込は既存 fileId 参照、未知 id は明示エラー。docs 制限節に明記済み。

## J3-P3-1 定性确认（本候选不背账 — 成立）

全体検索 SQL の `split_part(d.doc_key, ':', 2)::uuid` 無守卫 cast は **main@e13daa6 の global-search.ts:227／365 に既存**（主审亲读），J3 差分は当該ファイルに触れていない。発症経路は純 REST（sbg1_ GET /search/global）で MCP 面を経由しない。施工方の純 REST 再現申告（token 文脈 500／session 200）と合わせ、既存缺陷・非本候选引入の定性は成立。修復は exceed/searchfix 独立小批の担当であり本審の範囲外。

## 承继 filing

- **B2B-P3-4 不销项 — 処理正確。** audit-integrity check1 は 17 problem（正式人口 25 抽样、seed 固定、staged 60 除外）で同署名（audit-integrity-tool.log 亲读），他チェック全 PASS、p4-fix-audit-strata 1/1。J3 は記録履歴・審計整合コードに触れておらず、本批で闭じない判断は正しい。
- **J3-P3-2（施工方申告のテスト基盤観察）**：sbb4-browserup.sh の do_wait デッドロック件。製品缺陷に非ず、記録として受領。

## 主审自跑記録

- 独立 worktree /tmp/j3rev @ 691c654、sbj3 栈（PG 15461／API 3030）从空库起栈：migrate 116 条、API／MCP health 双 ok。
- 定向三套件：首跑 27/28——唯一失败 download-file は主审跑位の ATTACHMENT_DIRECTORY 分裂（API と网关子进程で添付ルート不一致）による ENOENT で候補缺陷に非ず；環境を sbj3-env 既定に揃えて seg1 再跑 **11/11**、合計 **28/28** 成立。再跑ログ /tmp/j3rev-seg1-rerun.log（主审側）。
- 评审栈は撤収済み（进程 kill・sbj3-pg 削除・worktree 削除）；主工作树（exceed/searchfix）無干渉。

## 合流条件（第 4 批口径）

合 main 可。合流轮在 main 上复跑 db 全量：失败集合 ⊆ 基線 5＋対齐条件 5、且対齐 5 件附単跑 PASS；browser 失败 ⊆ {DS-1, Gate 1, B2G-W6}。超出此集合的新增失败出现则本裁决自动回开。
