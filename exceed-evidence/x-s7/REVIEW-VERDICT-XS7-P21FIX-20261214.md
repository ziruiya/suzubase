# X-S7 P2-1 窄幅复核裁决（2026-12-14）

候选：exceed/x-s7 @ f956894（修复 3 文件）＋证据提交 c353ff5
基准：2c8f2fa＋b121ae2 之上增量；worktree /root/dev/suzubase-xs7
复核对象：REVIEW-VERDICT-XS7-20261214.md 的 P2-1（assignee 端点 PRIVATE
可见性缺口）修复，及顺带 P3-1、P3-3。只审不改、未合流、未部署。

## 结论：PASS

**P2-1 关闭。** X-S7 可排合流（0118 顺延 renumber 按合流序，本裁决
不裁合流序）。部署前硬条件维持不变：R5-14 安静窗口单跑补证
（主审裁决原条），与本修复无关、不因本 PASS 免除。

## 逐条判定

### 1. 修复亲验（代码）— PASS
- diff 仅 3 文件（profile-fields.ts 13 行、schema.ts +3、测试 60 行），
  与申报一致（git show f956894 亲读全文）。
- resolveWorkflowAssignee 改走 memberTx 的 viewer（memberTx 自
  tenant_members 行派生 isAdmin、disabled 成员先行 403），守卫：
  `field.visibility === 'PRIVATE' && !viewer.isAdmin &&
  context.userId !== subjectUserId` → 裸 NotFoundException。
- 先序亲证：fieldById（未知 id 同样抛裸 NotFoundException、响应
  不可区分）→ 可见性守卫 → assignee-source 校验（400）。同侪对
  PRIVATE 字段无论已标记/未标记都只得 404，连存在都不披露。
- 本人（context.userId === subjectUserId）与管理员（isAdmin）
  路径不受影响；visibility 枚举仅 PUBLIC/PRIVATE 两值
  （z.enum 亲读），无第三形态遗漏；PUBLIC 行为不变。

### 2. 口径核议（404 vs 403）— 接受
- 资料面亲核属实：profileFor/valuesTx 对非本人非管理员以 SQL
  `visibility = 'PUBLIC'` 过滤，PRIVATE 字段根本不出现；
  fieldById 对未知 id 抛裸 404。修复取 404 与全站 PRIVATE 拒绝
  形态一致，未自创第二种形态。403 会承认字段存在、与合同
  「连存在都不披露」冲突，取舍成立。

### 3. 活体用例 C10b 亲跑 — PASS
- 主审自起栈（xs7-stackup.sh 正法，构建当前提交树）：迁移
  118 条自空库全量应用；API pid 4149326 与 3130 监听 pid 一致、
  cwd 验属本 worktree；dist 编译产物含守卫原文（grep 亲核）。
- 亲跑定向套件 xs7-profile-fields.test.cjs：**12/12 PASS**
  （含 C10b 三态＋先序＋PUBLIC 对照、C3 活体 disabled 负例），
  与申报 r3 正记录 12/12 一致。验毕按确切 PID 拆栈、端口读回全空。

### 4. 顺带两件 — 均关闭
- P3-1：C3 死代码已删，改同租户真实成员活体负例——夹具按迁移
  0096 的 tenant_members_status_access_check 联动两列同写
  （disabled_at + status='inactive'），经活体 PUT 选择 →
  400 且响应体含 profile_value_invalid（测试原文亲读＋主审
  亲跑 C3 通过，非静态断言）。**P3-1 关闭。**
- P3-3：字节级亲比——迁移 0118 第 76 行约束表达式
  `num_nonnulls("value_text","value_number","value_date","value_user_id") <= 1`
  与 schema.ts 第 174 行 check 声明（TS 转义还原后）逐字相等，
  约束名 user_profile_values_single_value_check 两边一致。
  **P3-3 关闭。**

### 5. 数字对账 — 一致
- migration：journal 亲数 118 条、末条 idx 117 =
  0118_xs7_profile_fields；主审起栈时 118 条自空库应用成功；
  fixp2-r2-migration.log 1/1 PASS 亲读。
- audit-integrity：主审亲跑 exit 0、8 检 PASS、failures 0。
- db 全量（fixp2-db-full.log 亲读）：925/915/10，失败名单逐件
  核名恰为已裁定集合 {P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19、
  W3-04、P4-T5、R5B-04、R5B-08、SG-B-21}，集合外新增 0，
  xs7 用例零失败。

### 6. 同类扫齐 — 无第二处
- 全仓 grep：resolveWorkflowAssignee 仅 profile-fields.ts 定义
  与同文件控制器路由一处（openapi 登记为契约面）；userProfileValues
  的读写在 API 层仅 profile-fields.ts 一文件（含 Directory 管理
  凭据面，属既定设计、本批未动）。其余文件中的 assignee 属工作流
  记录域概念，不读 profile 值。fieldReferences 等 fieldById 调用
  点均为 adminTx（管理员面）。无同型缺口。

## 注记（P3 级留档，非本批引入、不拦合流）
- setValue 写路径：同侪对他人字段 PUT 时先 fieldById 后授权，
  已存在字段回 403、未知 id 回 404——凭已知的字段 UUID 可区分
  存在性（不披露任何值，且对 PUBLIC/PRIVATE 一视同仁）。此为
  本批之前既有形态、主审原扫面已将其排除在 P2-1（值披露）
  范围外；本复核登记备查，是否统一为 404 由本线台账择期议。

## 未审范围声明
- browser 定向（申报 1/1 PASS）未亲跑：本修复为纯服务端守卫，
  C10b 活体在 db 定向套件内以真实 HTTP 完成，UI 面无变更。
- db 全量未亲跑（925 件）：失败集合以 fixp2-db-full.log 逐件
  核名对账，非全量亲跑。
- 工作流引擎对解析原语的实际接线不在本批（未接线），未审；
  接线批须复核内部调用口径（原裁决未审范围同条）。

（裁决人：独立主审，与 X-S7 施工方分离；2026-12-14）
