# SuzuBase X-W10 合流窄幅复核裁决（2026-12-14，独立主审）

- 对象：本地分支 exceed/x-w10-merge-20261214（合并 ef131e4＋证据 305ac08），未 push（主审亲核 git ls-remote：远端 main 仍 52fac51a699a4e3e1fed7f9b97ecec1fca316ac1，与对账正本一致）。
- 范围：只裁合并树 2 件集合外失败（G1-09、G2-12）是否可按环境性销账；不重审 X-W10 本体（候选 e42ea8b PASS_WITH_FILING 在案）。
- 主审方式：亲读对账正本全文、X-S7 窄幅复核先例裁决全文（MERGE-REVIEW-XS7-20261214.md）、2 件全量内败原始日志与同树单跑日志、合并 diff（52fac51→ef131e4）全量文件清单及 records.ts／record-query.ts／search.ts／app-schema.ts 全部 hunk、gate2-acl-paths 测试全文与 history 实现代码路径（records.ts history／historySnapshot／findRecord）；亲验远端 main、journal 计数、全量计数。未改合并树代码、未代 push、未动生产栈。
- **结论：2 件全件按环境性销账，合流放行**——但 push 仍受 §4 硬条件约束：该条件未执行、**未被本裁决免除**。

## 1. 已成立部分核对（主审亲验）

- 冲突仅 main.ts 登记表并集一处、9 文件并集算术：合并 diff stat 与对账 §1 逐项一致（app-schema／csv／main.ts／openapi／record-query／records／search／i18n／main.tsx／style.css，另新规 workflow-overview.ts／workflow-diagram.tsx／workflow-overview.tsx 与 xw10 测试文件）。
- 迁移／journal 零变化：合并 diff 文件清单不含 packages/db/migrations 任何文件；config 自检读回 journal count 121、health ok（xw10merge-config-selfcheck.txt）。
- db 全量 946／938／8：败集合主审亲数＝基线 5{P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19}＋W3-04（对齐段复证 PASS）＋集合外 2 件，与对账一致。
- browser 全量 63／60／3＝许可集 {DS-1、Gate 1、B2G-W6}，亲读成立。
- audit-integrity：failures 0，亲读成立。
- X-W10 定向：db 12/12、browser 1/1，亲读成立。
- 对齐 R5B 两轮：attempt 1 为 8 测 7 过、R5B-04 败（'done'!=='pending' 时序断言）；attempt 2 独立 fresh 栈 8/8 PASS——两轮日志俱在，与对账 §4 一致。
- 过程事故（对账 §6：browserup do_wait 楔住以确切 PID 单杀、web pid 文件 subshell 件）：与 X-S7 轮同族既定处置，记录合口径，不立项（同 X-S7 裁决 §3-2）。

## 2. G1-09 —— 环境性销账；**回开条件未触发**

- 签名逐字对照：全量内败于 gate1-auto-number.test.cjs:21（断言止于「响应全 ok」），actual 为 500 internal_error 通用体数组（xw10merge-db-full.log:9450-9452）；编号不变量本身未被触及。与 X-S7 裁决 §2.1 已裁签名（并发作成全 500、断言止于第 21 行）逐字同型。
- X-S7 回开条件原文：「安静窗口或低负载下同签名（并发作成全 500）再现，即回开立项走根因专项。」
- 本轮条件核定：全量运行负载 4–5、多线并行（治理线 browser 全量同窗在跑；对账 §5 记执行期负载 2.2–5.3），明确**非安静窗口、非低负载**。同签名再现发生在回开条件所指条件之外——**回开条件未触发**，本件按环境性销账。
- 同树单跑反证：xw10merge-singlerun-g1-09.log——负载 4.37 起录、fresh DB、worker 停，1/1 PASS（1573ms），且实证完整不变量（20 attempts／20 unique／删后不复用 G-0028）。
- 交集：合并 diff 不触 auto-number 逻辑与记录作成路径（records.ts hunk 仅 calendarMonth＋calendarQuery 字段；record-events.ts 不在 diff 内）。
- 诚实注记：全量期 API 日志快照（xw10merge-api-log-fullrun.log，1396 行）无 timeout／deadlock／连接槽字样，500 的服务端机序未直证（同 X-S7 裁决 §2.1 注记）；但「逐字同型签名＋回开条件外再现＋同树单跑全不变量通过＋零交集」的链条达到先例销账证据标准。
- 遗留条件：X-S7 回开条件继续有效——今后安静／低负载下同签名再现即回开立项，不因本轮销账失效。

## 3. G2-12 —— 环境性销账（主审亲查：代码路径交集为空）

- 失败点核定：gate2-acl-paths.test.cjs:118（Path 6 history 断言 `!JSON.stringify(history).includes('4242')` 为假），全量内 2799ms 败（xw10merge-db-full.log:9464-9470）。同测试内 Path 1–5（list／count／detail／form／related／export／search 对同一 '4242' 的遮蔽断言，均经同一 fieldDecision 机制）在同轮全量内已先行通过，失败孤立于 history 一面。
- 被测代码路径亲查：GET /records/:id/history → RecordsController.history → RecordService.history（records.ts:1375）→ findRecord（:416）＋historySnapshot（:1423）。historySnapshot 的值遮蔽由 AppSchemaService.access＋getFields＋AuthorizationService.fieldDecision／formulaReferences 对 recordEvents.changes 逐 schema 版本过滤决定。
- 候选 diff 实际改动点逐 hunk 亲读：
  - record-query.ts：新增 visibleRecords() 抽出的 visible 谓词与原 scope() 内联四项（tenant／app／deletedAt／recordScope）逐字一致；workflowStatePredicate 系 scope 内联 SQL 原样抽出。history 路径不调用 RecordQueryService（history／findRecord／historySnapshot 均无 query.scope 调用，grep 亲核）。
  - records.ts：hunk 仅三处——import 行、calendarQuery 增 workflowState 字段、calendarMonth 增状态过滤。history／historySnapshot／findRecord 本体零改动。
  - search.ts：仅 SearchService 增可选 workflowState 过滤；history 路径不调用 SearchService（且本测试 Path 5 search 断言同轮已通过）。
  - app-schema.ts：access() 仅增可选参数 missingMessage（默认值 '无权限' 与原硬编码一致）；history 调用不传该参，行为不变。
  - record-events.ts、authorization.ts 不在合并 diff 内。
  - **结论：文件级邻接成立（records.ts 同文件），但断言所经代码路径与 diff 改动点的交集为空——路径级零交集。** 施工线「未下结论」的一件，经亲查裁断为非本批缺陷。
- 同树单跑反证：xw10merge-singlerun-g2-12.log——1/1 PASS（3795ms），日志自带六路径全验打印（list 2、count 2、snapshot masked、related 1/0、export clean、search masked、blind editor 全 404）。
- 历史全量通过：上一合流轮（X-S7 合并树）db 全量内 G2-12 PASS（3410ms，xs7merge-db-full.log:271 主审亲读），同为多线并行负载条件。
- 诚实注记：全量日志未捕获泄漏 payload 本体（assert.ok 无消息），'4242' 究竟经哪个键出现无直证、机序未定，记 P3-1；但「路径级零交集＋同树单跑六路径全验通过＋前轮全量通过＋同轮同测试其余五面遮蔽全过」的链条达到先例销账证据标准。
- 特别回开条件（history 遮蔽属 ACL 安全面，从严）：今后在安静／低负载条件下 G2-12 同断言再败，或任一轮单跑再败，即不得再按 flake 销账——回开按潜在 ACL 泄漏真缺陷立项走根因专项。

## 4. 硬条件（未执行、**未被本裁决免除**）

- 合并树安静窗口单跑 r5-search.test.cjs＋r6b.test.cjs 两文件复证仍为 push 前置，本轮未执行（对账 §5）。本裁决只裁 §2、§3 两件去向，不免除、不销减此条件：专线须在放行后、push 前于安静窗口补跑并留档；任一文件再现失败即 G1-09、G2-12 两项回开（对账 §5 口径）。
- 同理，部署前「全部合流后安静窗口单跑 R5-14 通过并归档」硬门不因本裁决免除（X-S7 裁决 §5 同口径）。

## 5. 放行与 push 后读回要求

- 放行范围：G1-09、G2-12 环境性销账成立，合流序可继续；实际 push 须待 §4 硬条件补跑 PASS 留档后执行。
- push 后双路读回（执行者照例执行并留档）：①远端 main 哈希与本地尖端一致（git ls-remote）；②远端树 meta/_journal.json 121 条连续（本合并迁移零变化，journal 应仍 121）。

## 6. P3 留档注记（均不拦放行）

- P3-1（证据完全性）：G2-12 全量败未捕获泄漏 payload，机序未定。建议后续测试卫生批给该断言加消息（只记携带 '4242' 的键路径、不记值），使再现时可判读。本轮不动代码正确。
- P3-2（观察项）：G1-09 并发 500 已在两轮合流全量（X-S7、X-W10）同签名出现、均在高负载多线并行条件；已立的 API 静默死亡跨线专项初回取证时可顺带留意并发作成 500 的服务端堆栈留痕。是否立项仍以 §2 回开条件为准，不另立项。

## 7. 未审范围声明

未重审 X-W10 本体功能（PASS_WITH_FILING 在案）；未复跑任何套件（证据链已足，循卫生批／X-S7 窄幅复核先例）；未审治理链、J4、J5 等其他批次；未触生产栈与正式实例（/opt/suzubase 全程未动）。
