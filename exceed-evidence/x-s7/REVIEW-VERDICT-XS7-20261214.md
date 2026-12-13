# X-S7 独立主审裁决（2026-12-14）

- 候选：exceed/x-s7 @ 2c8f2fa（证据提交 b121ae2），基准 main 4a09963
- worktree：/root/dev/suzubase-xs7
- 合同：XS7-U08-EVIDENCE-20261213.md 定案（全文读完）＋台账关闭标准 XS7-C1～C14
  （C1–C11 对应定向测试 xs7-profile-fields.test.cjs 的 11 个用例，C12 全量对账，
  C13 audit-integrity，C14 迁移清单同步）
- 审查方式：只读审查＋亲手复跑（定向 db／browser／migration／audit-integrity，
  并发 1，xs7 专用测试栈；验毕已拆栈恢复原状）。未改代码、未合流、未部署。

## 结论：PASS_WITH_FILING

无 P0／P1。P2×1、P3×3 登记在案（见缺陷清单）。
R5-14 按本线口径裁断接受（见专节），不拦本批合流；部署前补证为硬条件。

## 主审亲手复跑结果（不采信施工方自验）

| 项目 | 施工方自验 | 主审复跑 |
| --- | --- | --- |
| 定向 db（xs7-profile-fields 11 件） | 11/11 | **11/11 PASS**（亲手复跑） |
| 定向 browser（xs7 UI 1 件） | 1/1 | 首跑失败（未留全量日志、当时整机负载冲高），即时复跑 **1/1 PASS**；按时序敏感记录，不作代码缺陷 |
| audit-integrity | exit 0 | **exit 0、failures 0**（亲手复跑） |
| migration.test（C14 载体） | PASS（称） | **1/1 PASS、exit 0**（亲手复跑，迁移用户 suzubase_migration、118 条全应用） |
| 栈迁移总数 | journal 118 | stackup 实跑「118 applied」与 journal 一致 |

## C1–C14 逐条判定

- **C1／C2 四类型 创建・写入・读回 — PASS**
  profile-fields.ts validateValue 服务端强制（PUT 路由直调亦经此路径，绕 UI 无效）；
  valueView 按类型渲染，NUMBER 以规范数字字符串读回（测试断言 '123.45'）、
  USER_SELECT 读回官方形 {code, name}。定向测试亲手复跑通过。
- **C3 值校验四负族＋DB check 兜底 — PASS（附 P3-1）**
  文本 >1000、数字非法（含 '1e5'）、日期非法（含 2026-02-30 与格式错）、
  USER_SELECT 非成员／跨租户均为 400 profile_value_invalid；DB 层 field_type
  CHECK 兜底（测试内 RICH_TEXT 直插被拒）。校验在服务端 validateValue 单点收口，
  全部写路径（仅 setValue 一条）必经。P3-1：disabled 成员负例在测试内为死代码
  （见缺陷清单），实现本身有 disabledAt 检查（profile-fields.ts:154-158）。
- **C4 可见性 PRIVATE 双面 — PASS_WITH_FILING（P2-1 交叉引用）**
  profileFor／valuesTx：非本人非管理员时 SQL 层过滤 visibility='PUBLIC'，
  PRIVATE 字段连存在都不出现（测试 C4 三面断言：本人见、管理员见、同侪不见）。
  全仓检索 userProfileValues 读取点仅 profile-fields.ts 与 directory-api.ts 两处：
  搜索／导出／SCIM／CSV 均不触及（grep 全仓亲核）；Directory API 为管理凭据面，
  含 PRIVATE 与合同口径一致（定案明文）。旁路仅 assignee 解析端点一处，记 P2-1。
- **C5 自编辑许可两态 — PASS**
  setValue：非管理员非本人恒 403；本人非管理员且 userEditable=false 时 403；
  管理员恒可写。测试两态＋管理员覆写＋写他人值 403 均断言，复跑通过。
- **C6 type／code 不可变更・稳定错误码 — PASS**
  assertMutableShape 在 strict schema 解析之前拦截 type／fieldType／code，
  恒回 profile_field_type_immutable（400）；updateField 内二次调用。
  测试断言状态码与错误码字面，并验改名后 type 不变。合同定性正确：
  官方无第一手文本、属我方自定口径，docs 与迁移头注均如实标注，未冒充官方对齐。
- **C7 定义面管理员-only — PASS**
  adminTx（租户行锁＋isAdmin＋未 disabled）统一把守定义面全部端点；
  测试断言成员 GET／POST 均 403。
- **C8 归档：引用阻断・确认・保值 — PASS**
  有值未 confirm → 409 profile_field_referenced 并附引用清单（valueCount／
  holderUserIds／workflowAssignee 标记）；confirm 后归档，值行保留
  （测试以 SQL 直查断言 'keep-me' 仍在）；归档字段退出全部读面
  （valuesTx isNull(archivedAt)）且写面拒绝（profile_field_archived）。
- **C9 显示序 定义面与资料面一致 — PASS**
  reorder 要求恰好列全全部 active 字段（集合校验），两面同按
  displayOrder 排序；测试断言两面顺序一致。
- **C10 工作流负责人：资格＋解析原语 — PASS_WITH_FILING（P2-1）**
  资格三重把守：create／update 时非 USER_SELECT 置 workflowAssignee 恒 400
  profile_field_assignee_type；DB CHECK（NOT workflow_assignee OR
  field_type='USER_SELECT'）兜底；解析时再验未归档＋类型＋标记，
  不合格 400 profile_field_not_assignee_source。解析本身正确（测试断言）。
  缺陷在调用方范围，见 P2-1。
- **C11 上限 50／第 51 个必拒 — PASS**
  createField 在 adminTx（租户行 FOR UPDATE 锁）内数 active 数，
  >=50 恒 400 profile_field_limit，无并发竞态缝；测试实建 50 后第 51 个被拒。
- **C12 全量对账（29 db＋7 browser）— PASS（R5-14 除外，见裁断专节）**
  逐项抽核证据日志：基线 5 件在列；对齐 5 件在 final2-align 等日志全过；
  OpenAPI 组 5 件的根因（新路由未登记致 docs-json 500）属实且修复真实——
  openapi.ts diff 亲读，9 条路由全登记含 reply schema；gate1-openapi 复证
  日志 1/1 PASS；migration 表清单同步属实（diff 亲读＋主审复跑 migration
  通过）；X-W5 db 对齐配方 10/10 PASS；r5-search final-default 仅 R5-14 红
  （R5-01 已恢复，与 RESULTS 记述一致）。
- **C13 audit-integrity exit 0 — PASS**（主审复跑 exit 0、failures 0）。
- **C14 迁移清单同步 — PASS_WITH_FILING（P3-2）**
  实质成立：migration.test.cjs 表清单已含 user_profile_fields／
  user_profile_values（diff 亲读），主审复跑 1/1 PASS、118 条迁移自空库
  全应用且可重跑。0118 撞号属实且不止 J1：J1（0118_j1_form_variants）、
  J4（0118_j4_mail_core）同号——journal 为 idx 顺序机制、迁移自空库
  重建可验，renumber（改文件名＋journal idx／tag）在机制上可行，
  属合流序处置，非本候选缺陷。P3-2 为证据归档缺口（见缺陷清单）。

## R5-14 裁断：接受本线口径（不拦合流；部署前安静窗口单跑补证＝部署硬条件）

主审亲核事实：
1. **diff 零交集属实**——git diff --name-only 4a09963..2c8f2fa 全 16 文件
   亲读：profile-fields／directory-api／main／openapi／web 4 文件／docs／
   迁移／schema／3 个测试文件，无 search／indexer／构建路径任何文件；
   R5-14 测的是搜索索引重建的 mid-build 可观测性，无因果路径。
2. **机制属实**——support.cjs:60 全局 AbortSignal.timeout(10000) 亲读；
   失败签名纯 TimeoutError（final2／final-default 两日志亲读）、零断言差异；
   同批 R5-01 在预热 DB 后恢复、final-default 全套仅 R5-14 红。
3. **干净 main 参照通过**在案（J5／卫生批 pristine 对照）；卫生批主审的
   限定成立——pristine 证据强度中等、不能证明安静环境可通过。

裁断：R5-14 不计本批集合外新增，不拦 X-S7（及同签名各批）合流。
**但补证是部署前硬条件：全部合流后、整机安静窗口单跑 R5-14 一次，
通过记录归档后才许部署；未取得该记录前，任何含此未决项的候选不得部署。**
若安静窗口单跑仍失败，定性自动升级，须按真缺陷走根因专项，不得再以
负载 flake 销账。

## 缺陷清单

### P2-1 assignee 解析端点无可见性／主体授权，PRIVATE 值可被同侪读出
GET /users/:userId/custom-fields/:fieldId/assignee 经 memberTx 把守，
任何未 disabled 的成员可对任意主体、任意已标记字段调用；
resolveWorkflowAssignee 不查 field.visibility。当被标记的 USER_SELECT
字段为 PRIVATE 时，同侪可经此端点取得其选中用户 id——即 PRIVATE 字段的
值本体，与 docs/profile-fields.md「PRIVATE 的值只回本人与管理员、
对其他成员连字段存在都不披露（API 亦然）」的合同正面冲突。
C4 的资料面本身无此问题（过滤在 SQL 层），缺口仅此一端点。
处置要求：**部署前修复或经台账裁决改口径**——收紧为管理员／本人／
工作流内部调用，或对解析结果施加与资料面相同的 viewer-relative
可见性规则。不拦本批合流（本批未部署、部署门另有硬条件把守）。

### P3-1 C3 测试中 disabled 成员负例为死代码
xs7-profile-fields.test.cjs C3 内 `setup().catch(() => ({}))` 取 memberC
后仅 void，未构造 disabled 成员、未发出选择请求；实现有检查
（profile-fields.ts:154-158）但无活体用例钉住。建议补一条真负例。

### P3-2 C14 证据归档缺口
RESULTS 记 migration「PASS（env 修正后）」，但已提交证据中仅有修正前
的失败复跑日志（reverify-migration.test.cjs.log，RLS owner 断言失败，
17:36Z），无通过日志归档。本次主审复跑已实证通过（1/1、exit 0），
实质不受影响；证据包须补入通过日志或以本裁决为据注记。

### P3-3 schema.ts 与迁移 SQL 的约束漂移
迁移 0118 对 user_profile_values 有 num_nonnulls<=1 的单值 CHECK
（user_profile_values_single_value_check），drizzle schema.ts 的
userProfileValues 未声明该 check。当前 DB 由迁移建库、约束在位；
后续若以 schema 生成迁移，该约束有被静默丢弃的风险。建议 schema 补齐
声明（或在台账登记为已知漂移）。

### 参考项（不作缺陷）：新留档 P3×3 登记属实
EFFICIENCY-LOG 亲读：XS7-P3-1（stackup 缺精确 PID 端口驱逐）、
XS7-P3-2（fullrun 管道楔住）、XS7-P3-3（新栈 env 差集开工前对账）
三件均属 harness／脚本面，登记内容与现象一致，核实属实，不计本批缺陷。

## 未审范围声明

- 全量 db（912 件）／browser（61 件）套件未由主审整套复跑；C12 判定
  基于证据日志逐项抽核＋关键复证日志亲读，非全量亲跑。
- Web 前端源码（profile-fields.tsx 等）未逐行审；服务端为权威面且
  browser 定向用例已覆盖 UI 行为（本人见 PRIVATE、自编辑关时只读、
  非管理员无定义面），主审复跑通过。
- J1／J4 候选本体不在本审范围；0118 renumber 的实际执行与合流序
  归本线处置，主审仅核机制可行。
- 工作流引擎对解析原语的实际接线不在本批范围（docs 明示本批未接线），
  未审；P2-1 的修复口径若选择「工作流内部调用」路线，须在接线批
  一并复核。
- 真实 kintone 活体行为对照不在本审范围；合同定案依据为
  XS7-U08-EVIDENCE-20261213 的官方第一手取证，其 §5 子点（类型不可
  变更官方未公开）已由本批如实标为我方口径，处理正确。

（裁决人：独立主审，与 X-S7 施工方分离；2026-12-14）
