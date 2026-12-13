# J-GOV 治理链审查包 — REVIEW-PACKAGE（收尾人组包）

- 候选：**459839d**（分支 exceed/governance，基准 main 4a09963；迁移 0124–0126，本树迁移总数 120 条）
- 合同：GOVERNANCE-CHAIN-BRIEF-20261214（关闭标准 16 条；§10 未决点按推荐值定案）
- 组包日期：2026-12-14（收尾人接手；原执行者提交后无回报离线）

## 总结论：**候选不可直接合流**——3 项确定性缺陷（D1/D2/D3）＋docs 缺陷（D4）

治理功能本体质量过关：本批定向测试 13/13 在干净独占栈上复跑 PASS；对齐 5 件按配方复证全 PASS；audit-integrity 9/9 PASS；browser 失败集经复跑收敛为许可集。但本批引入 **3 项确定性回归**（见缺陷节），按本线口径属集合外新增失败，须返工后再审。三项均为小修（注册/接线/清单类），非设计问题。

## 范围盘点（对简报 §2/§3）

- diff：16 文件、+3426/−4。主体 `apps/api/src/customization-governance.ts`（1740 行）、Web 面 315 行、docs 110 行、定向测试 617 行。
- 新表 **10 张**：简报 9 张全在（settings／change_requests／request_items／decisions／test_receipts／deployments／templates／template_versions／capability_manifests）＋ §10-1 定案的应用级豁免表 customization_governance_app_exemptions（有定案依据，非超范围）。
- 迁移 0124（3 表＋豁免表）／0125（3 表）／0126（3 表）；部分唯一索引（同应用未终局单唯一）、部署成功唯一、同轮同 kind 决定唯一均落 DB 约束；决定/回执/部署/模板版本四表有不可变触发器。
- FeatureGate `xw10-customization-governance` 工厂态 deferred 已登记（feature-gates.ts 条目级，未动图面批条目）。
- 状态机：**代码**状态字面与简报 §4 一致（DRAFT／IN_REVIEW／CHANGES_REQUESTED／REJECTED／REVIEW_PASSED／TEST_PASSED／APPROVED／DEPLOYED／WITHDRAWN／APPROVAL_INVALIDATED 全在）；请求类型 JS_CSS／CUSTOM_VIEW／CAPABILITY／BUNDLED 与构成项三类均按简报枚举。
- 九元组：decisions 表落 binding 五列＋tenant_id／app_id／base_app_version／本行 id 组成简报九元（见适配注记 A1）。
- mandatory 拦截接线在 customization.ts 的 upload／update／reorder／delete 四处服务端校验；rollback／emergency_disable 未挂拦截（符合简报）。

## 关闭标准 16 条逐项对照

| # | 标准 | 结论 | 证据 |
|---|---|---|---|
| 1 | 状态机全迁移 T1–T14＋封闭集合 | **达标（功能面）** | 定向 13 测含全链正例、未列迁移拒绝（rerun-directed-gov.log）；docs 迁移编号与简报不一致记 D4 |
| 2 | 角色分离服务端强制 | **达标** | 定向测 3/4（标准模式四负例＋小规模合法路径）；模式切换审计在实现内 |
| 3 | 九元组绑定与失効 | **达标** | 定向测 2（部署逐元重验）＋测 6（T14 回退、T11 失効四事由中的基线事由实测）；适配 A1 |
| 4 | 审 A 部署 B 不可能 | **达标** | 定向测 2 部署内容与批准 digest 逐项相等；部署重验代码（revalidation 分项结果落 deployments） |
| 5 | 测试証跡硬门 | **达标** | 定向测 5（FAILED 回执／隔离核实缺项均拒批准）；回执与轮次绑定（receipts.round） |
| 6 | 隔离等价性 | **部分** | 机制面达标（attestation 七项＋configDigest 绑定，内容一致项由服务端验 digest 后置真，见 A3）；本收尾未做独立活体演示（生产零写入等以测试租户合成数据为界） |
| 7 | 模板语义 | **达标** | 定向测 10（绑定确切版本、新版本不影响在途、退役禁新选不影响在途、选模板仍全链审查） |
| 8 | 四类对象与划界 | **达标** | 定向测 11（普通视图配置不入链／可执行视图判 CUSTOM_VIEW）＋测 12（CAPABILITY／BUNDLED 全链）＋测 2（JS_CSS 全链） |
| 9 | mandatory 拦截 | **达标** | 定向测 7（直行拦截＋rollback/emergency 正例＋豁免逐应用解除） |
| 10 | 紧急停用独立性 | **达标（正例）** | 定向测 7 内 emergency 不依赖申请链；「以紧急名义部署未审查候选」负例由部署须 APPROVED 状态的结构性约束覆盖，未单测 |
| 11 | 审计全覆盖 | **部分** | §3.9 的 13 个动作名在实现中全登记（代码 grep 核对）＋多 1 个自有动作 baseline_changed（对应 §7-3「只记审计」）；不可变触发器实查在位；但 13 动作逐个触发读回未在本收尾逐项演示（定向测覆盖主要动作） |
| 12 | 并发与唯一性 | **达标** | 定向测 9（第二张未终局单被拒并指明占用单）；DB 唯一索引三处实查；部署 succeeded 唯一索引在位 |
| 13 | 权限矩阵负例集 | **部分** | API 层：定向测 3/4/13 覆盖核心负例与一般成员不可见；§6 全矩阵逐 × 演示与治理面的 browser 测试未做（本批无 browser 定向文件） |
| 14 | 回归零新增 | **未达** | D1/D2/D3 三项确定性新增失败（见缺陷节）；其余失败经独占复跑全部定性为双 fullrun 撞车＋高负载伪影（见终验数字） |
| 15 | docs | **未达** | D4：docs 状态表/迁移编号/九元组表述与简报 §4 及代码本体多处不一致；自家口径标注与「不冒称官方」表述在位、12-22 差分核对有登记 |
| 16 | FeatureGate 双条件 | **达标** | 定向测 1（deferred 全面不可见＋租户开关第二条件两向负例） |

## 终验数字（独占复跑定案口径）

- **定向（本批）**：13/13 PASS（rerun-directed-gov.log；前任 gov-test3 亦 13/13，存 predecessor-directed-test3.log）。
- **db 全量**：两轮 fullrun 因撞车污染（见效率日志），数字不作定案：run B 914 测／849 过／35 败。**定案以独占逐文件复跑为准**：集合外失败全部逐件复跑——除 D1/D2/D3 族外全 PASS（b2b-seg1、b2g-seg2、gate1-auto-number、hygiene-rollup、r7-w2o4、r5-search〔二跑〕、r6b、r6c-hardening、r7-calendar、b2a-seg3 均 exit 0）。
- **对齐 5 件**：配方复证全 PASS——W3-04 5/5、P4-T5 2/2、R5B 8/8、SG-B-21 文件 24/24（rerun-align-*.log）。
- **基线 5 件**（P3-C、P3-D、R6C-C1、C3、SG-A-19）：全量轮内按基线败，口径不变（注：R6C-C1/C3 不在 r6c-hardening 文件内，该文件 6/6 另行 PASS）。
- **browser 全量**：run B 60 测／54 过／6 败＝许可集 {DS-1、Gate 1、B2G-W6}＋{A-M02、B4-UI、N4}；后三者与 run A 的集合外 {R2} 逐件独占复跑全 PASS（rerun-browser-*.log）→ 定案失败集＝许可集。
- **audit-integrity**：9/9 PASS、failures 0（样本 25、seed 0.20261123；fullrun-audit-integrity.log 与 rerun-audit-integrity.log 两轮一致）。
- **迁移计数**：本树 120 条（stackup 自空库迁移读回 120；0124–0126 为本批 3 条）。

## 缺陷（返工项，本收尾只记录不修）

- **GOV-D1（阻断）OpenAPI 契约缺登记 → /docs-json 恒 500**。新治理路由未在 openapi 契约表登记，文档端点抛 `Missing OpenAPI contract for get /tenant/customization-governance/status`（defect 证据见 API 日志与 rerun-gate1-openapi.log）。确定性连带失败 6 测：GF-11、B8-NB-G02、P4-fix C2、B2-D W8-07、B2B-S2-05、XS3-07（后者 fetch /docs-json 后 Object.keys(undefined)）。修法：为全部新路由补契约登记后逐件复跑此 6 测。
- **GOV-D2（阻断）migration.test 预期表清单未更新**。migration.test.cjs 的迁移后全表清单断言未含本批 10 张新表 → 确定性失败（rerun-migration.log，diff 恰为 +10 表）。迁移本体自空库可跑（stackup 实证），属测试清单漏更。修法：补清单后复跑。
- **GOV-D3（阻断）McpModule 未注册 CustomizationGovernanceService → MCP 网关进程无法启动**。本批给 CustomizationService 加了必填构造参数（拦截钩子），主模块（main.ts）已注册，但独立网关模块 McpModule 未注册 → Nest DI 抛 UnknownDependenciesException，`apps/api/dist/mcp.js` 启动即死（defect-mcp-gateway-startup.log 为手工复现原文）。连带 J3 seg1/2/3 三文件全部测试确定性失败（网关 60 秒未起）。修法：McpModule 补注册（或给治理服务以网关侧等价装配）后复跑 J3 三文件。
- **GOV-D4（docs）docs/customization-governance.md 与简报 §4 及代码本体不一致**：①状态表自创 SUBMITTED／RETURNED 两名、漏 APPROVAL_INVALIDATED／CHANGES_REQUESTED（代码用的是简报名）；②迁移编号 T1–T14 语义与简报 §4.2 逐条错位；③§3 九元组列的是另一组 digest 族名称（candidate_set_digest／required_capabilities_digest／test_receipt_digest／config_digest），与 decisions 表实际 binding 列不符；④§5 称「审查人≠批准人（含小规模模式）」与简报 §6 及代码（小规模可同人、测 4 实证）矛盾；⑤§4 对象表用构成项名代请求类型名。修法：docs 按简报 §4 原表与代码实况重写对齐。

## 适配注记（已披露、收尾人认可不算缺陷）

- **A1 九元组版本位**：既有定制版本行无代理 id，binding_customization_version_ref 存自然键 `resourceId:version`（BUNDLED 时按简报 §3.4 以 candidate_set_digest 代入）；迁移注释已明示依据。
- **A2 base_app_version**：仓内无覆盖「定制＋视图＋ACL」的单一计数器，实现以影响面配置的规范化 sha256 折叠 bigint、只做相等比较；docs 已明示自家口径。
- **A3 attestation 内容一致项**：isolation_attestation 七项中 contentMatchesCandidate 由服务端在验 digest 一致后置真（非申请人自报），其余六项申请人勾选＋服务端全真校验。
- **A4 通知承接**：失効等通知未走站内通知管线，以审计＋attention_reason 承接（docs §6 明示）；简报 §7-2 的「通知申请人与原批准人」以此形态达成，是否须补真通知由主审裁。

## 过程注记

- 前任执行者 00:35 提交 459839d 后随即启动了自己的 fullrun（run A，STAMP 15:35:26Z）并在运行中离线；收尾人接手时未见其进程，另启 fullrun（run B，STAMP 15:37:25Z），两轮在同一栈/同一证据路径上重叠，互污日志与失败集（run A 的 db 日志被 run B 覆写丢失，run A 的 browser/audit 结果由收尾人覆写前读回留记）。本包定案数字全部来自事后独占逐件复跑，不采信两轮 fullrun 的原始失败集。详见 EFFICIENCY-LOG。
