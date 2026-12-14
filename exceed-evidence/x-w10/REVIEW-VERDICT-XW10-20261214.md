# X-W10 主审裁决 — REVIEW-VERDICT-XW10-20261214

- 候选：`exceed/x-w10 @ e42ea8b`（父 4a09963），worktree `/root/dev/suzubase-xw10`
- 合同：XW10-CONSTRUCTION-BRIEF-20261213.md（全文亲读）
- 审查方式：全量 diff 16 文件逐文件亲读；定向套件亲手起栈复跑；全量数字以 seg3 日志原文逐项核对；pristine 对照日志原文亲读。
- **结论：PASS_WITH_FILING**（附两项 filing：裁断点 ① 合同解释留档、裁断点 ② 硬合流条件）

## 主审亲手复跑记录（自有栈：PG 16561／API 3125／web 5196／桩 18782，复跑后已拆净）

- 起栈：build ok、migrate-from-empty ok、journal 读回 **117**（与基线一致、本批 0 迁移）。
- db 定向五件（xw10-workflow-overview＋batch2f-workflow＋gate2-workflow-definition/repair/runtime）：**12/12 pass、0 fail**。
- browser 定向件（batch2f-workflow-diagram，含 X-W10 扩展段）：**1/1 pass**。
- audit-integrity（sample 25、seed 0.20261123）：**failures 0**（本次人口下 8 检全 PASS，见 P3-2 注记）。

## §8 十条逐条判定

| # | 条款 | 判定 | 依据 |
|---|---|---|---|
| 1 | 门 deferred 面不存在 | PASS | 定向 db 亲手复跑：工厂态下管理员＋成员端点同为 404 且响应体 deepEqual；browser：启用前 `.workflow-overview` 计数 0。既有三面回归由 gate2 三件＋batch2f db/browser 亲手复跑全过覆盖。服务端门判定先于一切数据查询（workflow-overview.ts 代码亲读：`isUsable` 在事务首行）。 |
| 2 | 门 preview 管理员限定 | PASS | `isUsable` 语义亲读（feature-gates.ts:130-136：available→true、deferred→false、preview→仅非 guest 管理员成员）；定向测试 preview 下成员 404 同体、管理员 200、门态切换后租户审计 `feature-gate.state.update` 行数＝3，亲手复跑通过。 |
| 3 | 门 available 成员口径 | PASS | 定向测试：无应用 ACL 的 outsider 404 同体、guest（真实邀请接受流）404 同体、有 view 权成员 200，亲手复跑通过；guest 在服务层另有显式拒绝（memberKind 判定）。 |
| 4 | 只出已发布图 | PASS | `currentWorkflow` 仅取 `status='published'` 最新版（workflow-graph.ts:26-31 代码亲读）；定向测试：草稿改名后总览响应 deepEqual 不变、发布后 version 1→2 且新名出现，亲手复跑通过。数据出口全量盘点：overview 相关仅 workflow-overview.ts（唯一端点）、openapi.ts（仅 GET 登记）、main.ts（注册），Web 侧仅 workflow-overview.tsx＋main.tsx，无第二出口。 |
| 5 | 点状态筛选联动 | PASS（附裁断 ① 注记） | browser 亲手复跑：选视图后点节点，真实请求同时带 `view`＋`workflowState=review`，交集结果断言（Included 记录消失/恢复）；同节点重点・Space・tap 三路解除；db 定向同 code 列表结果集相等断言在钉版集合内成立（见裁断 ①）。 |
| 6 | 滞留件数口径 | PASS（按裁断 ① 口径） | 实现亲读：count＝`visibleRecords` 权限合成 ∩ `record_workflow_state` 钉当前已发布 workflowId+version 按 stateId 聚合、0 件补齐。定向测试覆盖权限负例（creator-only ACL：他人记录不入成员 count）、0 件状态 count＝0 不隐藏、发布新版后旧记录 count 归 0・新记录入新版 count，亲手复跑通过。字面口径冲突按裁断 ① 处置。 |
| 7 | 定名与凡例 | PASS | i18n 新增 8 键日中双语齐备（diff 亲读，定名与 §3 一致）；browser 断言凡例 li＝6 且与图中样式对应，亲手复跑通过；「差戻し遷移／退回迁移」在 i18n 与 docs 双落。 |
| 8 | 只读性 | PASS | 新增端点仅 `@Get('overview')`（代码亲读），OpenAPI 仅登记 GET；总览面板无写控件（workflow-overview.tsx 亲读：仅节点筛选开关与清除钮，网络仅 GET 拉取，404 即隐藏并清筛选）；workflow-settings 不在本批 diff 内；B2F browser 的 designer preview 场景亲手复跑全过。 |
| 9 | 回归 | PASS_WITH_FILING | 定向五件＋browser 定向件＋audit-integrity 亲手复跑全过（见卷首）。全量数字经 seg3 日志原文核对与审查包逐项一致：db 902/886/16，失败集＝基线 5{P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19}＋对齐 5{W3-04、P4-T5、R5B-04、R5B-08、SG-B-21}＋文件级中止 2{j2-public-forms、sample-guest}（18777 他线桩占用，按既有口径记账）＋窄幅销账 2{HYG-B2D-1、R7-K，各单跑 ×2 PASS，日志亲核}＋未定 2{R5-14、R6B-18，见裁断 ②}；browser 60/56/4＝许可集{DS-1、Gate 1、B2G-W6}＋DS-4（窄幅单跑 ×2 PASS，日志亲核）。对齐 5 件正规配方复证日志亲核全 PASS。journal 117 亲手读回、diff 无迁移文件，本批 0 迁移证实。 |
| 10 | docs 落盘 | PASS | docs/workflow-overview.md 亲读：§3.1/3.2/3.3 全表收录；明文「SuzuBase 自家产品定义（我方即定义方）…不声称与 kintone 官方名称对应」；§6 三态表全文；首段明文「总览筛选选中态 ≠ 单条记录的当前状态」；「滞留件数与验收对账」节即裁断 ① 的留档载体。 |

## 裁断点 ① C6 滞留件数口径 —— 接受 §7 口径（合同解释留档）

**接受。** 依据：

1. 条文冲突属实。§7（API 与数据正本节）定义：「`count` = 调用者记录读权限范围内、`record_workflow_state` 钉住该已发布版本且 stateId＝该状态的记录数」。§8-6 字面：「逐状态 count 与『以该状态 code 筛选的列表总数（同一主体）』逐一相等」。既有列表 code 谓词（B2-F 交付，父版原文与候选抽出的 `workflowStatePredicate` 逐字等价，diff 亲核）＝`records.status = code AND EXISTS(record_workflow_state 行)`——**不钉版本、跨版本**。
2. 不可恒等有构造证明：记录钉旧版 v1 的状态 code＝start；发布 v2 后，该记录按 §7 不入 v2 的 count，但其 status 列仍为 start 且 EXISTS 成立，列表 code 筛选仍返回它——两数必然不等。候选定向测试已实证此形态（发布 v2 后全状态 count 归 0、旧记录仍在；钉版集合内相等断言成立），主审亲手复跑通过。
3. 取舍正当：§7 是定义性条款（端点形状冻结同节），§8-6 是验收操作条款；两者冲突时以定义节为准。且 §7 钉版口径与 §8-4「只出已发布图」自洽，字面 §8-6 反而会把旧版滞留混入已发布图总览。
4. 披露充分：docs「滞留件数与验收对账」节明文限定对账集合为「同一调用者可见、且钉在当前已发布版本的记录」，并明示既有列表谓词仍按 B2-F code 口径、可返回旧版记录。

**Filing 条件**：本裁断作为 §8-6 的合同解释，随合流证据一并入仓留档。若主线日后要求列表谓词版本化，属 B2-F 既有面变更，另行起案，不在本批范围、不得在本批合流时顺带改动。

## 裁断点 ② R5-14／R6B-18 未销账 —— 接受负载 flake 销账，附硬合流条件

**接受销账，附硬合流条件（见下）。** 依据（均为主审亲核，非采信施工方自述）：

1. 代码路径交集亲核：
   - R6B-18（r6b.test.cjs:664）测 bulk-delete 租约执行器（300 记录分片执行中夺租约）。候选 16 文件无一涉及 bulk-delete／automation 执行路径——**零交集**。
   - R5-14（r5-search.test.cjs:614）测 `/search/admin/{rebuild,sync,status}` 索引构建管理面（1200 行投影构建的观测与失败保旧代）。候选对 search.ts 的改动在记录搜索查询路径（SearchService 新增可选 workflowState；未传时 where 合成与改前等价），不经索引构建／管理面——**代码路径无交集**（文件级同名，见 P3-1）。
2. pristine 对照亲读：`exceed-evidence/hygiene/adjud-pristine.log` 原文——pristine main 4a09963、同栈同 env 下 R5-14 TimeoutError 13.8s（r5-search.test.cjs:614）、R6B-18 TimeoutError 51.9s（r6b.test.cjs:664），与候选轮同签名、零断言失败（窄幅 3+3 跑的日志亦亲核：全 TimeoutError、AssertionError 计数 0）。卫生批主审已核该对照方法成立。证据强度按其裁决记为中等（每项 n=1、负载未受控）——足以证明失败非候选引入，**不足以证明两项在安静环境可通过**，故须下款补强，不免除。
3. 两项均为时序敏感测试：R5-14 测试自注构建须「staying inside the test client's 10s request timeout」；R6B-18 须在分片执行窗口内完成夺租约屏障。本轮各轮尝试期间整机 load 15–26（多线并行）。

**硬合流条件（复证不过不得合流）**：合流时在**合并树**上、安静窗口（低负载）单跑 `packages/db/test/r5-search.test.cjs` 与 `packages/db/test/r6b.test.cjs` 两文件复证，两项须全过且通过记录留档入合流证据；任一再现 TimeoutError 或断言失败，合流中止、两项回开另行处置，不得再次以 flake 销账。此条件不因 pristine 对照而免除。

## 缺陷清单

- P0／P1／P2：**无**。
- P3-1（证据措辞）：审查包 §5 称 R5-14 与候选「路径无交集」——文件级不严谨（候选改动 search.ts 与该测试同文件），代码路径级成立，不影响裁断 ②。建议证据文书今后区分文件级／路径级表述。
- P3-2（自验数字口径）：审查包称 audit-integrity「9 检全 PASS」——主审复跑为 8 检 failures 0。差异源于第 9 检（migration audit trail exists for sampled jobs）为人口条件检，复跑人口无导入作业故未触发，非工具或候选缺陷。引用该数字时应注明人口条件。

## 未审范围声明

- 全量 db（902）／browser（60）未亲手复跑：仅定向套件＋audit-integrity 亲手复跑；全量数字以 seg3 日志原文逐项核对为准。
- 审查包所引「2026-12-13 前序合流全量 13 败清单不含 R5-14／R6B-18」未独立复核该轮原文，属施工方引据；裁断 ② 不单独依赖此项（以 pristine 对照＋路径交集亲核为据）。
- 正式实例 /opt/suzubase 全程未碰；未合流、未 push、未部署（主审纪律）。审查栈复跑后已拆净（API／桩／vite 按确切 PID 处置、xw10r-pg 容器已删、四端口读回全空）。
- J5 第 1 波审查包中同一对未定项由另一主审独立审，本裁决独立作出、未与其协调。
