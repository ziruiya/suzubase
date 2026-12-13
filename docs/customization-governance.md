# SuzuBase カスタマイズ管理（治理链）— 自家口径定版

本面是 SuzuBase 自家设计的管理机制，把「定制变更」从无门直行改为可治理的
受控流程。命名与规则均为**自家口径**（SuzuBase 自行定义，不是对任何外部
产品——包括 kintone 官方公布规格——的转述；外部产品在同类主题上的规则只作
参照，本面不冒称官方形态）。设计正本：
`GOVERNANCE-CHAIN-BRIEF-20261214.md`（beyond-kintone-20261209），本面与简报
§4／§6 及代码本体逐项对齐（返工 GOV-D4 对齐表见审查包）。

## 1. 定位

治理对象＝应用定制变更：定制资源（JS/CSS）新版本、可执行视图候选、能力
声明（capability manifest），以及它们的组合。流程五段：申请 → 审查 →
测试 → 批准 → 部署；批准绑定九元组（§3），部署只许部署被批准的候选逐字
内容。

- 双条件开放：FeatureGate `xw10-customization-governance`（工厂态
  deferred）对调用者可用，**且**租户开关 `governance_enabled` 为开时，
  治理面才存在；任一不成立，治理各面一律按不存在应答（404），既有定制
  直行面行为逐项不变。治理设定面本身只要求门可用（否则无从开启租户
  开关）。
- advisory（助言）模式：治理流程可用，但直行面不拦截。
- mandatory（强制）模式：直行面的 upload（作成）／update（PATCH）／
  reorder／delete 四处在服务端被拦截（403），被拒尝试以直行动作本名
  （如 `app.customization_resource.upload`）写入审计，
  `detail.result = 'denied'`、`detail.reason =
  'customization_governance_mandatory'`。**rollback（紧急回退）与
  emergency_disable（紧急停用）永不拦截**（紧急处置优先）。
- 应用级豁免：治理管理员可对单个应用登记豁免（必填理由），被豁免应用在
  mandatory 下仍可直行；授予／撤销均以 `policy_changed` 审计承接。

## 2. 状态机（自定命名，10 态）

申请单据状态全集（代码 `CUSTOMIZATION_REQUEST_STATUSES`，与简报 §4.1
逐字一致；终局状态无出边，未列迁移一律拒绝——封闭集合）：

| 状态（代码） | 定名（日） | 定名（中） | 含义 | 终局 |
| --- | --- | --- | --- | --- |
| DRAFT | 下書き | 草稿 | 申请人编辑中；候选可增删改、顺序可调 | 否 |
| IN_REVIEW | 審査中 | 审查中 | 已提交、待审查决定；候选冻结（改候选须先撤回或被差戻し） | 否 |
| CHANGES_REQUESTED | 差戻し | 退回修改 | 审查或批准环节退回，附必填理由；申请人修改后可重新提交（轮次 +1） | 否 |
| REJECTED | 却下 | 驳回 | 审查或批准驳回，附必填理由；本单终局，改内容须新建申请 | 是 |
| REVIEW_PASSED | 審査通過 | 审查通过 | 审查 PASS 已落决定记录；待测试回执 | 否 |
| TEST_PASSED | テスト完了 | 测试完成 | 有效测试回执（result=PASSED 且摘要与现行候选一致）已绑定；待批准 | 否 |
| APPROVED | 承認済み | 已批准 | 批准决定已落九元组绑定；待部署（部署为独立显式动作） | 否 |
| DEPLOYED | 適用済み | 已部署 | 部署成功且部署记录落盘；本单终局 | 是 |
| WITHDRAWN | 取下げ | 已撤回 | 申请人撤回（终局状态前任意时点可撤）；本单终局 | 是 |
| APPROVAL_INVALIDATED | 承認失効 | 批准失效 | 已批准后发生失効事由；须回审查环节重走（转 IN_REVIEW 须由申请人重新提交，轮次 +1） | 否 |

迁移 T1–T14（简报 §4.2 原表；全部服务端校验，不许仅靠画面置灰）：

| # | 自 → 至 | 触发者 | 动作 | 守卫（任一不过即拒绝并返回原因） |
| --- | --- | --- | --- | --- |
| T1 | （无）→ DRAFT | 申请人 | 作成（手写或选模板版本生成） | 目标应用的应用管理员；同应用「已提交未终局」单唯一（DRAFT 不计） |
| T2 | DRAFT → IN_REVIEW | 申请人 | 提交 | 候选非空；每项 digest 可验；选模板者绑定版本存在且未被删；capability manifest 已声明（或空清单） |
| T3 | IN_REVIEW → REVIEW_PASSED | 审查人 | 审查 PASS | 审查人≠申请人；本轮无既有审查决定 |
| T4 | IN_REVIEW → CHANGES_REQUESTED | 审查人 | 差戻し | 审查人≠申请人；理由必填 |
| T5 | IN_REVIEW → REJECTED | 审查人 | 却下 | 审查人≠申请人；理由必填 |
| T6 | CHANGES_REQUESTED → IN_REVIEW | 申请人 | 重新提交 | 轮次 +1；候选可已变更（旧轮决定只作历史，不再有效） |
| T7 | REVIEW_PASSED → TEST_PASSED | 申请人（执行测试） | 登记测试回执 | 回执 result=PASSED、isolation_attestation 全项 true、candidate_set_digest 与现行候选一致、config_digest 与 testrun 绑实 |
| T8 | TEST_PASSED → APPROVED | 批准人 | 批准 | 标准模式：批准人≠审查人且≠申请人；小规模模式：批准人可＝审查人、仍≠申请人；九元组当场组装并落快照 |
| T9 | TEST_PASSED → CHANGES_REQUESTED / REJECTED | 批准人 | 差戻し／却下 | 批准人资格同 T8；理由必填；落 kind=APPROVAL 决定 |
| T10 | APPROVED → DEPLOYED | 申请人 | 部署（独立显式动作） | 部署时重验九元组＋証跡＋当前基线全过；部署内容与批准候选逐项一致 |
| T11 | APPROVED → APPROVAL_INVALIDATED | 系统（事件驱动） | 失効 | 失効事由任一成立（§7-2）；落 approval_invalidated 审计并通知申请人与原批准人（通知形态见 §6） |
| T12 | APPROVAL_INVALIDATED → IN_REVIEW | 申请人 | 重新提交 | 轮次 +1；旧批准决定只作历史；须重走审查→测试（原回执不可复用） |
| T13 | DRAFT／IN_REVIEW／CHANGES_REQUESTED／REVIEW_PASSED／TEST_PASSED／APPROVED → WITHDRAWN | 申请人 | 撤回 | APPROVED 后撤回＝放弃部署，批准决定保留为历史、不产生部署 |
| T14 | REVIEW_PASSED／TEST_PASSED → IN_REVIEW | 系统（事件驱动） | 基线变化回退 | 审查通过后目标应用发生影响自定义代码的配置变化：置 attention_reason 并回退重审；証跡须重跑（回 TEST 前须新回执） |

实现注记：T11／T14 为惰性评估——在治理动作或详情读取加载申请时比对
基线摘要，命中即在该调用内完成迁移并落审计，无后台扫描器。T14 触发时
开启新决定轮次并把申请的基线重锚到当前基线（否则回退会无限重复）；
T11 另有部署路径触发形态：部署时重验不过（§7-5）先落
`deployment_failed` 审计、再置失効并落 `approval_invalidated`，调用返回
失効后的申请与逐项重验报告（不抛错，以免迁移被事务回滚）。

## 3. 九元组批准绑定

批准（kind=APPROVAL、decision=APPROVE）瞬间在决定行上冻结九元组，部署时
逐元重验，任一不等即拒。九元组以 `customization_decisions` 的 binding
列与行本身组成（简报 §3.4）：

| # | 元 | 落点 |
| --- | --- | --- |
| 1 | tenant_id | 决定行 tenant_id |
| 2 | app_id | 申请主表 app_id（决定行经 request_id 关联，部署快照中冗余落值校验） |
| 3 | customization_version_ref | binding_customization_version_ref：单件版本项＝`resourceId:version` 自然键；其余（多项／非版本项）＝candidate_set_digest |
| 4 | artifact_digest | binding_artifact_digest：单件＝该项 artifact_digest；多项＝candidate_set_digest |
| 5 | capability_manifest_digest | binding_capability_manifest_digest：构成含 manifest 项时取该项摘要，否则为空清单摘要常量 |
| 6 | base_app_version | 决定行 base_app_version（批准时刻基线快照） |
| 7 | review_decision_id | binding_review_decision_id（本轮审查 PASS 决定 id） |
| 8 | approval_decision_id | 批准决定行自身的 id |
| 9 | test_receipt_id | binding_test_receipt_id（本轮有效回执 id） |

- 既有定制版本行无代理 id，故第 3 元用自然键 `resourceId:version`
  （我方扩展口径，本面明示）。部署记录的 binding_snapshot 落九元组全文
  （含 candidate_set_digest 附记），revalidation_result 落逐项重验结果。
- `base_app_version`：仓内无覆盖「定制资源＋视图＋ACL」的单一计数器，
  本批定为对影响面配置（定制资源现行版本与摘要、已发布视图配置、ACL
  角色行、publishedSchemaVersion）的规范化 sha256 摘要折叠 bigint，只做
  相等比较（自家口径）。
- `config_digest`（回执绑定，不属九元组）：sha256（已发布应用配置层
  ＋candidate_set_digest 的规范化载荷）；批准与部署时同法重算，旧回执
  无法通过。测试回执与决定轮次绑定，跨轮不可复用。

## 4. 变更对象四类与划界

申请类型（request_type，申请级）四类：

| 类型 | 含义 | 构成项约束 |
| --- | --- | --- |
| JS_CSS | 定制资源（JS/CSS）版本变更 | 只许 CUSTOMIZATION_VERSION 项 |
| CUSTOM_VIEW | 可执行视图变更 | 只许 CUSTOM_VIEW_CANDIDATE 项，且每项必须含可执行内容 |
| CAPABILITY | 能力声明变更 | 只许 CAPABILITY_MANIFEST 项 |
| BUNDLED | 组合变更 | 构成项可混合 |

构成项（item kind，构成级）三类与部署落地：

| 构成项 | 载荷 | 部署落地 |
| --- | --- | --- |
| CUSTOMIZATION_VERSION | 资源 id＋确切版本号（摘要取版本行 sha256） | 按 rollback 同法把该版本内容设为现行（生成新版本行） |
| CUSTOM_VIEW_CANDIDATE | 视图候选规范化快照 jsonb（view_candidate_ref）＋digest | 按视图 id 合并进已发布 app_versions.view_configuration |
| CAPABILITY_MANIFEST | 能力声明 manifest（五类声明） | 声明为批准内容记录于绑定快照（无代码执行面） |

划界：普通视图配置（列宽／顺序／普通筛选）**不是**治理对象——以
CUSTOM_VIEW 提交不含可执行内容的视图在提交时被 400 拒绝；视图为
custom 类型或含 customHtml／customJs／html／js 载荷时判可执行、归
CUSTOM_VIEW。能力声明五类：record_read / record_write / network_egress
（附域名清单）/ external_notify / dom_custom。

## 5. 角色与分离（服务端强制）

主体口径：申请人＝目标应用的应用管理员；审查人／批准人＝租户级角色池
（reviewer_pool／approver_pool，治理管理员维护，指派变更以
policy_changed 审计承接，在途单已落决定不受指派变更影响）。

- 审查／批准接口校验 decider≠applicant，违反返回 403 并以该决定动作名
  记审计尝试（detail.result='denied'）；标准模式（STANDARD）另校验
  approver≠reviewer；小规模模式（SMALL_TENANT）批准人可＝审查人、仍
  ≠申请人。
- 测试执行者（T7）与部署执行者（T10）限申请人本人。
- 模板作成／版本追加／退役、治理策略变更、豁免授予／撤销限租户管理员；
  治理各读取面（设定、豁免清单、租户级申请一覧、模板）对治理角色
  （租户管理员或任一池成员）开放；申请详情对申请人、同应用应用管理员
  与治理角色开放；一般成员对全部治理面不可见（画面与 API 双查，关闭
  标准 13 的 browser 权限矩阵测试在案）。
- mandatory 启用前置校验（保存时逐项列出，不过即拒绝）：租户有效成员
  ≥2、审查池非空、批准池非空、存在独立批准路径（标准模式＝两池有互不
  重叠成员；小规模模式＝两池各有成员且有效成员 ≥2）。advisory 启用无
  此要求。

## 6. 不可变与审计

审查／批准决定、测试回执、部署记录、模板版本一经写入不可更新、不可
删除（数据库不可变触发器强制）。

治理审计动作登记（简报 §3.9，写入既有 tenant_audit_events）13 个：
`customization_governance.request_created`、
`customization_governance.request_submitted`、
`customization_governance.request_withdrawn`、
`customization_governance.review_decided`、
`customization_governance.approval_decided`、
`customization_governance.approval_invalidated`、
`customization_governance.test_receipt_issued`、
`customization_governance.deployment_executed`、
`customization_governance.deployment_failed`、
`customization_governance.policy_changed`、
`customization_governance.template_created`、
`customization_governance.template_version_created`、
`customization_governance.template_retired`。另有自有动作 1 个：
`customization_governance.baseline_changed`（T14 基线回退专用名，不折入
其他动作）。分离规则违反的尝试以对应决定动作名＋`detail.result =
'denied'` 记录；mandatory 直行拦截的拒绝以直行动作本名＋denied 记录
（见 §1）。失効等通知未走站内通知管线，以审计＋申请的 attention_reason
承接。

## 7. 模板

治理模板（版本化）：作成时绑定确切版本；追加新版本不影响在途申请；
退役禁新选、不影响在途（绑定版本永不删除，引用不悬空）。模板版本内容
＝能力声明＋构成快照（items_snapshot），摘要自动计算。选模板创建的申请
仍从 DRAFT 起全链审查，不得跳步。

## 8. 隔离等价性：机制与证据边界

T7 的隔离执行在本产品内的实际形态（代码实况）：申请人提交六项隔离
核实（不写生产记录／不持生产密钥／通知默认阻断／Webhook 阻断或测试
目标／权限仅限隔离环境／部署为独立动作），任一 false 则回执不得签发
（400）；服务端对候选逐项重验摘要（版本行 sha256、视图候选摘要、
manifest 摘要），并以与直行面同一禁止集（eval／Function／动态导入、
CSS 可执行构造、2MB 上限、控制字符）＋语法检查复核候选内容，全过才把
第七项「内容与候选一致」（contentMatchesCandidate）由服务端置真并签发
回执——该项不接受申请人自报。批准与部署时按 candidate_set_digest 与
config_digest 重验回执，摘要漂移即判无效。

证据边界（明文）：「生产零写入／不持生产密钥／零外发」是执行环境本身
的属性——隔离执行栈与生产是分离的数据库、进程与凭据，回执签发路径内
没有任何生产连接。本面与回执只证明：候选内容在隔离栈内按与直行面同
一标准被复核、且摘要绑定成立；不单独证明生产环境未被触碰（该项由部署
拓扑与环境凭据隔离担保，属运维面事实）。等价性用例（直行面拒绝的候选
在治理测试中同样 FAILED、直行面接受的候选同样 PASSED）与逐动作审计
读回用例在定向测试在案。

## 9. 与既有面的关系

- 与图面批（X-W10 本体）仅在 feature-gates.ts 登记表条目级相交，互不
  充抵。
- FeatureGate：`xw10-customization-governance`，工厂态 deferred。
- 12-22 配信的 kintone 定制管理新规格与本面的差分核对为后续小单（不
  阻塞本批）；本面命名与规则按自家口径先行。
