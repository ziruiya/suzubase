# GOV-D4 docs 互核表（返工证据，2026-12-14）

`docs/customization-governance.md` 返工重写后，逐项与简报
GOVERNANCE-CHAIN-BRIEF-20261214 §4/§6 及代码字面互核结果。

| # | docs 断言 | 正本 | 核对 |
| --- | --- | --- | --- |
| 1 | 状态全集 10 态及代码名（DRAFT…APPROVAL_INVALIDATED） | 代码 CUSTOMIZATION_REQUEST_STATUSES＋schema CHECK 约束 | 逐字一致 ✓ |
| 2 | 状态日名：TEST_PASSED＝テスト完了、DEPLOYED＝適用済み、CHANGES_REQUESTED＝差戻し、APPROVAL_INVALIDATED＝承認失効 | 简报 §4.1 定名表 | 一致（旧文 テスト通過／反映済み 已纠）✓ |
| 3 | 迁移 T1–T14 编号、自→至、触发者、守卫 | 简报 §4.2 原表 | 逐行一致（旧文编号全错位已重排）✓ |
| 4 | T11/T14 惰性评估（加载时比对、无后台扫描器）；T14 开新轮＋基线重锚；T11 部署路径形态（先 deployment_failed、再失効、返回 201 带报告） | 代码 applyDrift／deploy | 一致 ✓ |
| 5 | 九元组九元与落点（binding_customization_version_ref 等列名） | 代码 approve 组装＋decisions 表 binding 列＋schema | 一致（旧文 application_id／required_capabilities_digest 等虚构列名已删）✓ |
| 6 | config_digest 属回执侧概念、不在九元组内；定义为 sha256（已发布配置层＋candidate_set_digest） | 代码 computeConfigDigest | 一致 ✓ |
| 7 | base_app_version 为影响面配置摘要折叠 bigint、只做相等比较 | 代码 computeBaseAppVersion＋简报 §3.4 A2 | 一致 ✓ |
| 8 | 申请类型四值 JS_CSS／CUSTOM_VIEW／CAPABILITY／BUNDLED 与构成项三值分层表述 | 代码 REQUEST_TYPES／ITEM_KINDS＋schema CHECK | 一致（旧文以构成项名代申请类型已纠）✓ |
| 9 | 普通视图非治理对象、可执行判定（custom 类型或 customHtml/customJs/html/js 载荷）、提交时 400 | 代码 viewCandidateIsExecutable／submit | 一致 ✓ |
| 10 | mandatory 拦截面四处 upload／update(PATCH)／reorder／delete；rollback 与 emergency_disable 永不拦截 | 代码 customization.ts 四处 assert＋两处豁免注释 | 一致（旧文多写 visibility/remove 已纠）✓ |
| 11 | 被拒尝试以直行动作本名＋detail.result='denied'＋reason='customization_governance_mandatory' 记审计（无独立 denied 动作名） | 代码 customization-governance.ts assertDirectCustomizationAllowed | 一致（旧文虚构 customization.direct_apply_denied_governance 已删）✓ |
| 12 | 标准模式批准人≠审查人且≠申请人；小规模模式批准人可＝审查人、仍≠申请人 | 代码 approve 分支＋简报 §6 | 一致（旧文「含小规模模式审查人≠批准人」反写已纠）✓ |
| 13 | 角色池为租户级（reviewer_pool／approver_pool）；测试（T7）与部署（T10）限申请人 | 代码 settings 行＋runTest／deploy 的 requireApplicant | 一致 ✓ |
| 14 | mandatory 前置校验四项（成员 ≥2、两池非空、独立批准路径；小规模变体口径） | 代码 precheck | 一致 ✓ |
| 15 | 审计动作登记 13 个动作名＋自有 baseline_changed 1 个 | 代码 AUDIT 常量全集＋applyDrift | 逐名一致 ✓ |
| 16 | 决定／回执／部署／模板版本不可变（DB 触发器） | 迁移 0124 触发器 | 一致 ✓ |
| 17 | 通知以审计＋attention_reason 承接（A4） | 代码 setAttention／简报 §10 裁定 | 一致 ✓ |
| 18 | 隔离等价性机制面（六项申请人核实＋第七项服务端置真）与证据边界注记（环境属性靠拓扑担保、回执不单独证明生产未触碰） | 代码 runTest＋返工条 6 用例 | 一致；边界注记为本返工新增明文 ✓ |
| 19 | 「自家口径、不冒称官方」表述与 12-22 差分核对登记保留 | 旧文＋简报 §1 | 保留 ✓ |
