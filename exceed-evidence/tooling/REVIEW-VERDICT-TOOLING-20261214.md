# REVIEW VERDICT — Tooling batch 2026-12-14 (exceed/tooling-20261214 @ 51fd634)

Reviewer: independent main reviewer (main session dispatch), 2026-12-14.
Candidate: branch `exceed/tooling-20261214` @ `51fd634`, baseline `52fac51`,
worktree `/root/dev/suzubase-tool`. Scope confirmed by diff: tests, scripts,
docs and evidence only — zero product-code changes vs 52fac51.

## 总裁决：PASS_WITH_FILING

五项逐项亲验全部成立，无 P0/P1/P2 归本批。留档：P2×1（基线定性裁断的
产品缺陷，立项修复，不归本批）、P3×2（见下）。本裁决不构成合流/部署批准。

## 五项逐项判定

### ① J1-S4-8 browserup do_wait 根治 — 成立
- 主审全数核查 /root/dev 现存 browserup 脚本 17 个：全部为新式样
  `nohup bash -c 'cd … && exec taskset … vite …' > log 2>&1 < /dev/null &`
  ＋`echo $! > web.pid`，全部含 exec 链；旧式样 `(cd … && nohup … &)` 零残留。
- harness Rule 4 已入 `docs/merge-verification-harness.md`（含 (a) 固定式样
  与 (b) 谓词式样）；`sbb4-fullrun-j1.sh` 的 `test_runner_alive` 与证据描述
  一致（/proc/<pid>/exe 为 node 且状态非 Z 才计数）。
- 主审活体亲跑（sbtool 栈，`bash sbtool-browserup.sh 2>&1 | tail`，即原会
  楔死的调用形态）：2 秒返回、PIPE rc=0；pid 文件 2647909 即真实 vite 进程
  （exe=/opt/node24/bin/node、PPID 1、完全脱离），web HTTP 200。

### ② env 漂移统一 — 成立（附 P3 注记 1）
- 主审独立再审计：受审 env 文件内 SITEVERIFY 导出全部为 18777；
  `suzubase_migrator` 零残留；SITE_KEY 除诊断脚本 xs7-envcheck.sh（按设计
  排除）外全部 env 文件齐备；`.bak-tooling-20261214` 备份共 99 个实存。
- Rule 3 口令对（只比 sha256、未读明文）主审抽样 7 对全 MATCH：
  sbxw5/sbxw5m/sbxw5r（d65b62234c）、sbhyg（903029b6dc）、sb3c、sbn4、
  xm1s-merge（5c8cac1e83）。
- **P3 注记 1**：受审集合之外有一处后来者——`j5gr-env.sh`（2026-12-14
  12:25 由 J5 守卫复核栈在本批审计快照之后新建）带 SITEVERIFY 18784，
  与该栈自有桩端口一致。「zero remain」是审计时点快照、非持续保证；
  建议把审计脚本（tooling-repro/audit_env.py）沉入仓内 harness 供各线
  建栈时复跑。仅留档，不拦本批。

### ③ X-W5 定位器 — 成立
- diff 亲读：三处断言＋検証点击全部收进
  `page.locator('div.panel').filter({ hasText: 'Stub Items' })`，根因注释
  在码（页级 status 行与面板徽章同存致 strict 双命中）。
- 主审在自起栈亲跑：xw5-external-apps 1/1 pass，EXIT=0，文件进程自退。

### ④ j4 桩挂死 patch — 成立
- 根因与 patch 内容亲核：`exceed-evidence/tooling/j4-mail-sharing-hang-fix.patch`
  即所述修复（顶层 test.after 以 closeAllConnections＋close 关 world.imap/
  world.smtp；bulkImap 补 closeAllConnections），与根因（桩全文件无人关闭、
  无 after 钩子）对症。
- before/after 日志亲核：before 为文件级挂死（254 s、
  'Promise resolution is still pending but the event loop has already
  resolved'）；after 为 20/20、duration 67,067 ms、完整 summary、自退。
- 合流义务登记属实：NEXT-BATCH-LEDGER.md:743 明记「J4 合流必须叠加
  j4-mail-sharing-hang-fix.patch」。最终实证在 J4 合流叠加 patch 时落地，
  义务已挂账。

### ⑤ J1R-P3-1 构造点清零 — 成立
- diff 亲读：恰 8 处无门 AppSchemaService 构造（7 文件，与证据表逐行
  对应）全部改为 `new AppSchemaService(authorization, new
  FeatureGateService())` 生产同口径。
- 全仓 grep：测试内无门构造零残留；7 文件均不引用 getPublished／
  FormVariant 路径（与「够不到」的穷举结论一致）。
- 主审抽跑改动文件 2 个（含双构造点的 r2-charts）：16/16 pass，EXIT=0。

### 对账（证据链核对）
- 对齐 5 配方复证 39/39（rerun-aligned5.log）；browser 全量 63/60/3，
  失败恰为许可集 {DS-1, Gate 1, B2G-W6}（browser-full.log）；
  audit-integrity failures 0、EXIT=0（audit-integrity.log）。均与证据一致。

## 基线定性裁断：(a) 产品行为缺陷 — 立项修复（P2），测试期望不改

**现象**：P3-C date-relative B1（p3-c-date-relative.test.cjs:855）与 P3-D
wave3 appendix-4 item 4（p3-d-wave3.test.cjs:448）同轴确定性失败：
adoption 把按时执行的 run 终局标为 LATE。主审在候选树（产品代码与
52fac51 逐字节相同，两测试文件均不在本批改动集）亲跑复现：两文件
22/24，恰此二项。

**代码级根拠**：
1. 冻结要求（P3-D wave3 appendix-4 item 4）：adoption 的迟到须按 run 的
   开始时刻判定、不得按恢复时刻。产品已按此实现——`apps/api/src/
   automation.ts:2296` 与 :2322（insert 竞态分支）：
   `runLate = existingRun.startedAt − plan.dueAt > graceMs`。
2. 缺陷在 run 的开始时刻本身：processDateRelativePlan 创建 run 的
   insert（automation.ts 约 :2300）不写 startedAt，落
   `packages/db/src/schema.ts:1028` 的 `startedAt … defaultNow()`——
   即 DB 墙钟。而同一 pass 的全部调度判定（due 选取、:2261 的 lateMs、
   MISSED）都以引擎的权威时间 `now`（可注入）为准。adoption 比较的
   是两个不同时间系。
3. 主审复现取证（同轮 DB 实查）：失败场景行 due_at =
   2026-12-10T00:00Z，run started_at = 2026-12-14T04:34:05Z（主审亲跑
   的真实时刻），start − due = **+4 天 04:34**，远超 15 分钟宽限；
   而场景内 run 始于 due 后 5 分钟。plan 被终局标 LATE 与测试断言
   SUCCEEDED / late=0 的差距完全由此产生。
4. 测试无错：两测试编码的正是冻结要求原文；run 由引擎在场景时刻
   自行创建，测试只回卷 plan 行——测试无法、也不应越过产品接口去
   改写 run 的开始时刻。期望保持，不许改测试、不许把这两项重基线为
   「预期失败」。
5. 为何此前全绿：真实时间越过 2026-12-10T00:15Z 之前，墙钟
   startedAt − dueAt < 宽限，两测试偶合通过（P3-D 签收时点即如此）；
   此后确定性失败。证据中「非日期腐烂」的注记就测试侧成立——腐烂的
   是产品的时间系混用，真实时间跨过场景日期只是触发条件。

**修复方向（立项内容，本裁决不施工）**：run 创建时以该 pass 的 `now`
写入 startedAt（单一 insert 点同时喂养两个 adoption 分支）；并顺查
startedAt 的其他消费者（automation.ts:3262 历史排序、:3329 lastRunAt）
是否同帧。生产现行 worker 调用不传 now（worker.ts:228），两侧同为
真实时间，故未见生产实害；定级 **P2**——冻结要求路径的正确性缺陷、
阻断两项基线测试回归绿灯，须在该二项重返基线通过集之前修复。
注意：此二项与 R5-14 的负载型 TimeoutError 不同类（本二项为确定性、
与负载无关），R5-14 安静窗口单跑时它们仍会红，归因勿混。

## 顺带裁断：audit-integrity 文书归属
订正归工具批后续顺带项，不另立文书批：`docs/merge-verification-
harness.md` step 7（:118）应补明实际入口
`node tools/audit/audit-integrity.mjs`。事实核对：根 package.json 在
52fac51 无 audit-integrity 脚本、实际入口为该 .mjs，均属实；但字面
`pnpm audit-integrity` 并不出现在 harness 文档中（仅见于本批证据
注记），文档缺陷是「未写入口」而非「写错命令」——证据注记的归属
表述请专线在归档时一并订正（P3×2 之二）。

## API 静默死亡第三例 — 保全确认（不展开）
`/root/dev/tooling-repro/sbtool-api-death1.log` 实存（175,505 字节），
NEXT-BATCH-LEDGER.md:745 已登记归跨线专项取证清单。主审仅确认保全
状态，未作调查（属专项范围）。

## 缺陷分级汇总
- P0：无。P1：无。
- P2×1：基线定性产品缺陷（adoption 时间系混用），立项修复，不归本批。
- P3×2：①j5gr-env.sh 审计快照外新漂移（建议审计脚本入仓复跑）；
  ②audit-integrity 证据注记归属表述不精确＋harness 文档 step 7 未写
  实际入口（顺带订正）。

## 审查侧声明
主审自起 sbtool 栈亲跑（栈已拆净：API/web/stub 按 pid 精确停、
sbtool-pg 容器已删、端口 3144/5209/15492 已释放）；候选代码未动；
未合流、未 push、未部署；/opt/suzubase 未触碰。
