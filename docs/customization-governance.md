# SuzuBase カスタマイズ管理（治理链）— 自家口径定版

本面是 SuzuBase 自家设计的管理机制，把「定制变更」从无门直行改为可治理的
受控流程。命名与规则均为**自家口径**（SuzuBase 自行定义，不是对任何外部
产品——包括 kintone 官方公布规格——的转述；外部产品在同类主题上的规则只作
参照，本面不冒称官方形态）。设计正本：
`GOVERNANCE-CHAIN-BRIEF-20261214.md`（beyond-kintone-20261209）。

## 1. 定位

治理对象＝应用定制变更：定制资源（JS/CSS）新版本、视图候选、可执行视图
候选、能力声明（capability manifest）。流程五段：申请 → 审查 → 测试 →
批准 → 部署；批准绑定九元组，部署只许部署被批准的候选逐字内容。

- 治理未启用（FeatureGate `xw10-customization-governance` = deferred，或
  租户开关 `governanceEnabled=false`）时，本面整体不可见，既有定制直行面
  行为逐项不变。
- advisory（助言）模式：流程可用但直行面不拦截。
- mandatory（强制）模式：拦截直行面的 upload / patch / reorder /
  visibility / remove；**rollback（紧急回退）与 emergency_disable（紧急
  停用）永不拦截**。被拦截的直行尝试写独立审计
  （`customization.direct_apply_denied_governance`，走 B2-G 已定口径）。
- 应用级豁免：被豁免应用在 mandatory 下仍可直行，授予/撤销均入审计。

## 2. 状态机（自定命名，10 态）

| 状态（代码） | 表示名（ja） | 含义 |
| --- | --- | --- |
| DRAFT | 下書き | 申请人编辑中 |
| SUBMITTED | 申請済み | 已提交、待审查受理 |
| IN_REVIEW | 審査中 | 审查进行中 |
| REVIEW_PASSED | 審査通過 | 审查通过、待测试 |
| TEST_PASSED | テスト通過 | 测试通过、待批准 |
| APPROVED | 承認済み | 已批准、待部署 |
| DEPLOYED | 反映済み | 已部署（终局） |
| RETURNED | 差戻し | 被审查/批准退回（可修正重提） |
| REJECTED | 却下 | 被否决（终局） |
| WITHDRAWN | 取下げ | 申请人撤回（终局） |

迁移 T1–T14（自家口径）：T1 提交（DRAFT→SUBMITTED，冻结构成与摘要）；
T2 受理（→IN_REVIEW）；T3 审查通过（→REVIEW_PASSED，写审查决定）；
T4 审查差戻（→RETURNED）；T5 审查却下（→REJECTED）；T6 修正再提交
（RETURNED→SUBMITTED，决定轮次 +1）；T7 测试执行（申请人本人、隔离执行、
写测试回执）；T8 测试通过（→TEST_PASSED）；T9 批准（→APPROVED，九元组
绑定）；T10 批准差戻/却下（→RETURNED/REJECTED）；T11 批准失効（基线或
回执失效→自动回 IN_REVIEW 并置 attention_reason）；T12 部署（申请人本人、
回执当场重验、→DEPLOYED）；T13 撤回（非终局→WITHDRAWN）；T14 基线漂移
回退（REVIEW_PASSED/TEST_PASSED/APPROVED 且 base_app_version 漂移→回
IN_REVIEW、新决定轮次、置 attention_reason）。

漂移（T11/T14）在治理动作与详情读取时惰性评估触发（无后台扫描器）。

## 3. 九元组批准绑定

批准在批准瞬间冻结九元组，部署时逐元重验，任一不等即拒（409）：
application_id、base_app_version、candidate_set_digest、artifact_digest
（单版本项＝该版本摘要；多项/非版本项＝candidate_set_digest）、
customization_version_ref（版本项＝`resourceId:version` 自然键；非版本项
＝candidate_set_digest）、required_capabilities_digest、
capability_manifest_digest、test_receipt_digest、config_digest。

- `base_app_version`：仓内无覆盖「定制资源＋视图＋ACL」的单一计数器，
  本批定为对影响面配置（定制资源现行版本与摘要、已发布视图配置、ACL
  角色行）的规范化 sha256 摘要折叠 bigint，只做相等比较（自家口径）。
- `config_digest`：sha256（已发布应用配置层＋candidate_set_digest 的
  规范化载荷）；批准与部署时同法重算，旧回执无法通过。
- 测试回执不可复用：部署（T12）时对回执全项当场重验。

## 4. 变更对象四类与划界

| 类 | 载荷 | 部署落地 |
| --- | --- | --- |
| CUSTOMIZATION_VERSION | 资源＋确切版本号 | 按 rollback 同法设为现行版本 |
| VIEW | 视图候选规范化快照 jsonb（view_candidate_ref）＋digest | 合并进已发布 app_versions.view_configuration |
| EXECUTABLE_VIEW | 同上（视图内含 custom 可执行内容时归此类） | 同上 |
| CAPABILITY | 能力声明 manifest（五类声明＋network_egress 域名清单） | 记录声明为现行 manifest（无代码执行） |

划界：普通视图配置变更**不是**治理对象（走既有视图保存面，API 400 拒绝
以 VIEW 类提交不含可执行内容的视图）；视图含 custom 可执行内容时归
EXECUTABLE_VIEW。能力声明五类：record_read / record_write /
network_egress（附域名清单）/ external_notify / dom_custom。

## 5. 角色与前置

- 审查人/批准人＝租户级角色池（reviewer_pool / approver_pool），成员须为
  租户管理员或被列入池；**审查人 ≠ 批准人**（同一申请内，含小规模模式）。
- mandatory 启用前置：审查池与批准池均非空、两池存在互不重叠成员（独立
  授权路径）、租户开关已开；advisory 启用无此要求。
- 测试执行者与部署执行者限申请人本人。
- 同一应用同时只许一张「已提交未终局」申请（409 并指明占用单号）；
  撤回/终局后释放。

## 6. 不可变与审计

审查/批准决定与测试回执一经写入不可更新、不可删除（数据库触发器强制）。
治理动作审计 13 个（§3.9 登记表）＋基线漂移自有动作
`customization_governance.baseline_changed`。通知申请人/批准人不走站内
通知管线，以审计＋申请的 attention_reason 承接（审查包注明）。

## 7. 模板

治理模板（版本化）：绑定确切版本；追加新版本不影响在途申请；退役禁新用、
不影响在途。模板版本内容＝默认构成与默认能力声明。

## 8. 与既有面的关系

- 与图面批（X-W10 本体）仅在 feature-gates.ts 登记表条目级相交，互不充抵。
- FeatureGate：`xw10-customization-governance`，工厂态 deferred。
- 12-22 配信的 kintone 定制管理新规格与本面的差分核对为后续小单（不阻塞
  本批）；本面命名与规则按自家口径先行。
