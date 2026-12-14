# REVIEW-VERDICT-J5-GUARD-20261214 — J5W1-P2-1 补守卫批窄幅主审裁决

- 候选：分支 `exceed/j5-guard` @ e0a782c（基线 52fac51；实现 b56860e＋证据 e0a782c），worktree `/root/dev/suzubase-j5g`。
- 主审方式（独立，与施工方分离）：亲读证据正本 GUARD-P21-20261214.md、实现 diff 全文（connectors.ts +34/−1、j5-connectors.test.cjs +81）、publish() 本体与全部版本解析路径、自起审查专用栈（自有 PG 容器/端口，migrate-from-empty 121 条）亲跑 j5-connectors 全文件与 J5-8/J5-6 单跑、audit-integrity 于自有人口库活跑。未改候选代码、未合流、未 push、未部署、未碰正式实例；审查栈已拆净。
- **总裁决：PASS_WITH_FILING**——守卫实现与计数口径成立，**J5W1-P2-1 可销项**；附带裁断 G1-09 环境性销账（回开条件未触发）、R5B-07 登记观察（附升级条件）；R5-14 仅确认事实、部署硬门不变。本裁决不构成合流/部署批准。

## 1. 守卫实现亲核（逐项成立）

- **参照唯一落点成立**：主审自行 grep 复核——全仓对 `connector_connections` 的 `.delete(` 仅一处（connectors.ts remove() 内、守卫之后）；connectors 的 `@Delete` 路由仅一条；迁移中唯一的 `connection_id` 列为 0113_xw5 的 `external_apps.connection_id`，FK 指向 `external_connections`（X-W5 概念），与 J5 连接无关。引擎读取连接参照的路径为 `action.connector?.connectionId`（automation.ts:3641 执行、:1019 校验），与守卫查询的 jsonb 路径 `elem->'connector'->>'connectionId'` 及三类 CONNECTOR_* 动作集合逐字一致（与 countConnectorStepsThisMonth 的既有写法同型）。automation_runs/run_actions 的历史记录经 rule version 联结，不构成对 connection 行的活参照，删除不破坏历史。
- **守卫位置与失败语义成立**：守卫在 guarded()（gate＋租户管理员）与 load()（存在性）之后、删除与审计写入之前，同一事务内计数；命中抛 ConflictException（HTTP 409、`CONNECTOR_CONNECTION_IN_USE`＋去重后的 referencingRuleIds），事务回滚、连接与审计均无写入。租户域正确：计数按 context.tenantId 限定、跨该租户全部 app 的规则（连接本身为租户级，口径相称）。

## 2. 计数口径亲核（本批关键点——成立）

- **主张①「旧版本仍 published」属实**：亲读 publish()（automation.ts:809-867）——只把目标版本 draft→published 并推进 `rules.current_version`，**不触碰旧版本 status**；且 publish 后旧版本的 cadence/date 计划被以 'version-superseded' 失效化。
- **主张②「不多不少」成立**：全部执行/计划路径解析版本一律走 `version = current_version` 联结（automation.ts:791、827、1167、1502、2024 等，含 status='published' 的两处亦同时带 current_version 联结），被取代版本永不被执行；草稿是用户正在编辑的工作态，其参照可经「改草稿／发布替代版／归档规则」三条正规路径解除（J5-8 全程实测）。归档规则在全部执行查询中被 archivedAt 过滤，排除正确。current_version 为 NULL（从未发布）时只有草稿计数，亦正确。
- **反例构造与 §3.2 解释口径**：被取代版本 actions_json 中仍含 connectionId 时，按本口径可删。主审裁定这**符合** §3.2 本意，解释口径如下——§3.2 的「参照中」指**シナリオ的现行参照**：草稿（编辑工作态）与当前发布版本（执行态）。被取代版本是不可变的历史快照：不能执行（所有路径以 current_version 为唯一解析口径）、也不能再发布（publish() 对 status='published' 抛 immutable），其残留的 connectionId 不构成现行参照；且它重新生效的唯一路径是复制为新草稿，而草稿被守卫计数，无缺口。反之若按 status 计数，任何一次改版发布后连接将永久不可删，与简报「解除参照后可删」的可用性要求直接矛盾，守卫本身会制造死锁。故计数口径 `status='draft' OR (status='published' AND version = current_version)`（且规则未归档）为 §3.2 的正确落地。

## 3. 亲验自验项（范围明示）

- **J5-8 亲跑通过**：主审自起栈亲跑 j5-connectors 全文件，J5-8 PASS（五态：未参照 200／草稿参照 409＋code 与 referencingRuleIds 精确／发布后 409／替代草稿未发布仍 409、发布后 200／归档后 200、收尾列表为空）；测试断言本体经亲读为实质断言（非空转）。J5-8 在两次全文件运行及一次单独运行中均 PASS。
- **j5-connectors 全文件**：主审两次全文件运行均为 7/8——失败项先后为 J5-5/J5-6 的环境性事项（首轮为审查栈 Entra 桩 env 未齐、补齐后 J5-5 转 PASS；次轮 J5-6 的 rate_limited 场景败于桩全局 mode 的用例间干扰，该条单独运行 PASS）。施工方自报 8/8 与此不矛盾：差异全部定位于审查栈 env 复原过程与桩的全局可变状态，非候选代码路径（本批 diff 不触执行/分类路径）。此项记为审查环境注记，不作缺陷。
- **audit-integrity 活跑**：主审于自有人口库活跑 exit 0、JSON failures=0，与施工方主张一致（样本域为审查栈人口，规模小于施工方全量人口库，结论限于「检查通过、无失败项」）。

## 4. 附带裁断（先核交集：本批 diff 仅 connectors.ts 删除路径＋j5 测试文件，与两件被测代码路径文件级、代码路径级均无交集）

- **G1-09：环境性销账，「回开条件未触发」成立。** 本轮全量内败签名亲核（j5guard-db-full.log）：并发请求全 500 internal_error、断言止于 gate1-auto-number.test.cjs:21 响应行、编号不变量未触及——与 X-S7/X-W10 两先例已裁签名逐字同型。X-S7 回开条件为「安静窗口或低负载下同签名再现」；本轮全量期间整机负载 4–5、多线并行（主审巡查期实测负载 2.7–5.3 同域），明确非安静窗、非低负载，同签名再现发生在回开条件所指条件之外。同树单跑 PASS（j5guard-single-g1-09.log 亲核）。回开条件本身继续有效。
- **R5B-07：登记观察（不按环境性径行销账、不立真缺陷），附升级条件。** 对齐轮败签名亲核（j5guard-rerun-align-r5b.log）：`file_extractions_pk` 唯一约束冲突、2171ms 快速败；同文件在 worker 在跑的对齐条件下单跑 8/8 全过（j5guard-single-r5b.log 亲核，R5B-07 本体 4279ms PASS）。本件不在对齐登记集 {R5B-04, R5B-08} 内，且签名（claim 竞争下唯一约束冲突直接冒出为错误）存在「claim 路径未吸收 23505 竞败」的潜在竞态解释，不能与纯环境噪声等同视之；但单发、对齐条件复跑全绿、与本批无交集，亦不足以立真缺陷。故定性**登记观察（P3 级留档）**，升级条件：此后任一轮对齐/全量中以同签名（file_extractions_pk 冲突）再败，即升级为真缺陷立项，查 claim 路径对唯一约束冲突的吸收处理。

## 5. R5-14 事实确认（不裁断）

亲核施工方单跑日志（j5guard-single-r5-14.log）：单跑 13/14，R5-14 本体纯 TimeoutError（14382ms）；施工方记单跑窗口整机 1 分钟负载冲至 11.13、非安静窗口。本审不作通过/失败判定。**部署硬门不变**：全部合流后最终 main 安静窗口单跑 R5-14 通过并归档之前不得部署（且 API 静默死亡专项初回取证须先于该单跑，按既定部署前清单）。

## 6. 缺陷分级与销项

- 本批缺陷：P0/P1/P2 均无新增；P3 留档 2 件——① R5B-07 登记观察（§4，附升级条件）；② 审查环境注记（§3，桩全局 mode 干扰属既有测试基建性质、非本批引入，不作本批缺陷，仅记）。
- **J5W1-P2-1：可销项。** 合同 §3.2 守卫已按冻结设计落地，计数口径经主审亲核成立（§2 解释口径入档），定向用例 J5-8 亲跑通过。
