# X-S7 RESULTS (review package summary)
candidate: 2c8f2fa80f23aaf7d43c19c526ce90102255fe54
commits: 478f93b (feat) + 2c8f2fa (fix: OpenAPI contract registration,
  profileFieldHttp reply schemas, migration.test table list)
branch: exceed/x-s7, base main 4a09963 | NOT merged, NOT pushed
migrations: 1 (0118_xs7_profile_fields.sql); journal total 118

## Directed (final candidate)
- packages/db/test/xs7-profile-fields.test.cjs: 11/11 PASS
- test/browser/xs7-profile-fields-ui.test.cjs: 1/1 PASS

## Full run (candidate 478f93b, functionally identical except OpenAPI fix)
- db: 912 tests / 883 pass / 29 fail
- browser: 61 / 54 / 7
- audit-integrity: exit 0, failures 0 (also re-run on 2c8f2fa: exit 0,
  failures 0, sample 25 seed 0.20261123, check1 PASS)

## Failure reconciliation (all 29 db + 7 browser)
- Baseline 5 db {P3-C, P3-D, R6C-C1, R6C-C3, SG-A-19}: present as expected.
- Alignment 5 {W3-04, P4-T5, R5B-04, R5B-08, SG-B-21}: all PASS under the
  alignment recipe on a fresh stack (final2-align-*.log, align-*.log).
- OpenAPI group 5 files (gate1-openapi, B2B-S2-05, W8-07, NB-G02,
  P4-fix C2): root cause = new routes missing from the OpenAPI contract
  (docs-json 500). Fixed in 2c8f2fa; all 5 files re-proven exit 0.
- migration.test.cjs: table list updated in 2c8f2fa + stack env migration
  user corrected to suzubase_migration; PASS.
- X-W5 db (6 tests): stack env missed SUZUBASE_XW5_ALLOW_LOCAL_ENDPOINTS=1;
  PASS after env fix (align-xw5-db.log exit 0).
- sample-guest, j2-public-forms (db): PASS in the 18777-free window with
  TURNSTILE_SITE_KEY=test-site-key (tail2/tail4 logs).
- password-policy (XS3-07, X-S3), hygiene-rollup, r7-calendar-truncation:
  PASS on rerun (reverify-*.log).
- r6b (R6B-13/18): PASS on fresh stack, default recipe (final2 log exit 0).
- r5-search: R5-01 recovered on warmed DB; **R5-14 still FAILS**
  (TimeoutError, mid-build observation) in every recipe tried. Zero code
  intersection with this batch. Left for narrow-review adjudication.
- Browser out-of-baseline 4 {DS-2, J2, A-M01, X-W5}: all PASS on rerun
  (tail-*.log, tail2/tail3 browser-j2 exit 0).

## Net
Out-of-baseline unresolved: exactly 1 test (R5-14), timing-sensitive,
mechanism documented, no intersection with the X-S7 diff.

## P2-1 修复补充包（2026-12-14，主审裁决 REVIEW-VERDICT-XS7-20261214 的 P2-1／P3-1／P3-2／P3-3 处置）

修复提交：本节随附的 fix 提交（profile-fields.ts／schema.ts／xs7-profile-fields.test.cjs），
基准仍为候选 2c8f2fa＋证据 b121ae2 之上的增量；未合 main、未 push、未部署。

### P2-1 assignee 端点 PRIVATE 可见性守卫（已修）
- `ProfileFieldService.resolveWorkflowAssignee` 改走 memberTx 的 viewer：
  字段为 PRIVATE 且调用者既非主体本人亦非租户管理员时，在 assignee-source
  校验之前直接抛裸 NotFoundException —— 与资料面口径对齐（profileFor 对同侪
  过滤 PRIVATE、`fieldById` 对不存在 id 抛 404）：同侪得到的答案与未知字段
  id 不可区分，连字段存在都不披露。PUBLIC 字段、本人、管理员行为不变；
  Directory 管理凭据面未动。
- 拒绝形态取舍：未自创 403 —— 403 会承认字段存在，与「存在不披露」冲突；
  404 是本批既有 PRIVATE 读取点的现行形态（fieldById）。
- 活体用例（新增 XS7-C10b）：同侪读 PRIVATE 已标记字段 assignee → 404；
  本人 → 200 且 assigneeUserId 正确；管理员 → 200；PRIVATE 未标记字段
  同侪 → 404（可见性先于资格校验）、管理员 → 400（原口径）；PUBLIC 已标记
  字段同侪 → 200。三态＋先序关系齐。

### P3-1 disabled 成员负例活体化（已补）
- C3 中原死代码（`setup().catch(() => ({}))` 取 memberC 后 void）删除，
  改为同租户真实成员：provision 后以夹具 SQL 将其停用 —— 注意
  tenant_members 的 disabled_at 与 status 受
  tenant_members_status_access_check（迁移 0096）联动，两列同写
  （status='inactive'，与 0096 回填及生产停用路径口径一致）；随后经活体
  PUT 选择该成员 → 400 且响应体含 profile_value_invalid。

### P3-3 schema 约束漂移（已补）
- packages/db/src/schema.ts 的 userProfileValues 补声明
  check('user_profile_values_single_value_check', ...)，
  表达式与迁移 0118 实文逐字一致：
  num_nonnulls("value_text","value_number","value_date","value_user_id") <= 1
  （od 字节级核对无多余转义）。构建（workspace build）通过。

### P3-2 通过日志归档（已补）
本节日志随证据提交入 exceed-evidence/x-s7/（fixp2-* 前缀）：
- fixp2-r3-directed-db-xs7.log —— 最终树定向 db 12/12 PASS（鲜 API，
  pid 与监听 pid 一致且 cwd 验属，见下「过程注记」）
- fixp2-r2-migration.log —— migration 1/1 PASS、118 applied
- fixp2-r2-audit-integrity.log —— audit-integrity failures 0
- fixp2-directed-browser-xs7.log —— 定向 browser 1/1 PASS
- fixp2-db-full.log —— db 全量对账（见下）
- 其余 fixp2-*.log 为各轮原始记录（含 r1 定向中 C3 夹具首版失败的日志，
  保留不删，机理见下）

### 终验数字（最终树）
- 定向 db：12/12 PASS（11 原用例＋新增 C10b；C3 含活体 disabled 负例）
- 定向 browser：1/1 PASS
- migration：1/1 PASS，journal 118 条（本批仍 1 条 0118，未新增）
- audit-integrity：exit 0、failures 0（sample 25、seed 0.20261123）
- db 全量：925 tests／915 pass／10 fail —— 失败集合恰为已裁定集合：
  基线 5 {P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19}＋对齐 5 {W3-04、P4-T5、
  R5B-04、R5B-08、SG-B-21}（默认配方下如期出现；对齐配方通过记录在
  原审查包在案）。集合外新增：0。R5-14 本轮全量中通过（17.4s）；
  其时序敏感定性不变，裁决所定「部署前安静窗口单跑补证」硬条件
  不在本批处置范围，维持原样。

### 过程注记（如实记）
1. r1 定向 C3 首跑失败：夹具只写 disabled_at 触发
   tenant_members_status_access_check（23514）—— 夹具缺陷、非产品问题；
   按 0096 联动口径修正后 r2/r3 均 12/12。
2. r2 起栈时 stackup 未驱逐 r1 的 API 进程（XS7-P3-1 既有脚本缺陷面），
   r2 实际由 r1 的 API 提供服务；该 API 载入的已是最终产品代码
   （P2-1/schema 修改在 r1 起栈前已落盘构建），且 r2 期间唯一变更是
   测试夹具，故 r2 结果成立；但定向记录另以 r3 鲜 API（启动 pid 与
   3130 监听 pid 读回一致、cwd 验属）重取一份 12/12 为正。
3. 全量轮（r1 驱动内）启动于 C3 夹具修正之前，但 runner 读到
   xs7 测试文件时修正已落盘，故全量日志中 C3/C10b 均为通过；
   定向正记录以 r3 为准，不依赖此时间巧合。
4. 拆栈：API 按确切 PID＋cwd 验属击杀、xs7-pg 容器删除、附件目录
   删除；3130/5130/16551/18777 读回全空。正式实例未碰。
