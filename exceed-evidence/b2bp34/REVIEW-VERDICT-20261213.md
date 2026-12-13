# B2B-P3-4 根因专项修复 — 独立主审裁决（2026-12-13）

- 候选：exceed/b2bp34 @ 0e0f87255b0c23fe5bc58e15c4824245a238a8e7（基准 main @ bb1811a）
- 正本：B2BP34-ROOTCAUSE-20261213.md
- 主审：独立 Claude 主审（与施工方分离）；全程自有栈（sbb34 栈主审重起、验毕拆净）、只读生产、未合 main、未 push

## 裁决：PASS_WITH_FILING

根因定性与修复本体经主审独立复跑全部成立（四点逐项核定见下）。FILING 项为证据归档缺口（见新登记 B2BP34-P3-3），不涉及代码与结论本身。

## 主审独立复跑证据（非施工方报告转述）

1. 定向回放（候选树、自有新库、worker 关闭、6 文件）：47 测试 45 过、唯二失败 P3-C／P3-D（既有基线），与施工方 directed2 逐条一致（rev34-directed.log）。
2. 普查（候选树人口，主审亲跑 sbb34-census.sql）：A1=1（strata 植入，Orders）、A2=2、OK=13,625、staged=30——与施工方 census-after-fix 逐位相同。
3. audit（候选树、主审亲跑）：rc=0、check1 PASS 0 problem、record-level provenance PASS（2 条 0 缺失）（rev34-audit.log）。
4. 变异 8 步（主审以自有租户 ID 改编施工方脚本亲跑，rev34-mutation.log）：基线 1 problem（zero-event 1）→ 植入 exceeds 条 → 2 problem（zero-event 1＋exceeds 1）→ 植入出处齐全迁移零事件条 → 仍 2 problem、migrationExcluded=1、record-level PASS → 抹 source_actor_id → record-level 立即 FAIL、check1 仍 2 → 清理回基线。全步与施工方所述一致。
5. 基准夹具机制实证（bb1811a 版两夹具文件临时换入、全新库亲跑，验后已 checkout 还原、工作树干净 HEAD 仍 0e0f872）：r5+r7 共 21 测试全过；census3 按应用计数——r7 应用恰 10,001 条零事件、r5「App r5-observe」恰 1,200 条零事件（rev34-basecensus.log）。
6. j2／sample-guest 单跑（主审亲跑）：两文件均在约 60–77ms 内以 EADDRINUSE 127.0.0.1:18777 文件级中止（他线遗留桩 pid 1399541 占用，主审未动该进程）——环境因、与候选零交集（rev34-j2sg.log）。

## 四点逐项核定

### ① 根因分类与普查数字：成立
- A1 两大组分经主审在基准树亲跑逐位复现（10,001＋1,200），加 strata 植入 1 条 = 11,202，与普查 A1 总数严丝合缝；普查总账 4,812＋30＋11,202＋2＝16,046 自洽。
- 修复前 FAIL 复现日志（sbb34-audit-after-suite.log：旧工具 25 抽样 17 problem）为真件；抽样命中率 17/25 与 A1 占正式人口约 70% 统计一致。
- C 类结构性不可能：主审读迁移 0003 确认 record_events 的 actor_id／source／occurred_at 三列皆 NOT NULL，且 0004–0117 无任何迁移放宽之——成立。
- 产品无丢历史路径：主审全仓 grep 确认产品侧 insert(records) 恰两处（apps/api/src/records.ts:327、import.ts:1580），record_events 无产品侧 DELETE 路径；与 B＝0 互证。
- 保留意见（记入 P3-3）：修复前普查的原始输出未落盘保存，16,046／11,202 的全量原始凭据只存于根因报告文本；其组分已由主审逐位复现、分类 SQL 本身经主审读核无误，故不影响定性成立，仅属证据归档缺口。

### ② check1 人口改定义后的漏检面：成立（附新登记 P3-1）
- 变异 8 步主审亲跑全过（证据 4）；主审另行植入一条全新正式人口零事件记录，check1 立即检出（zero-event 1→2），灵敏度独立确认。
- 主审追加探针发现一处真实窄盲区：迁移出处记录（import_job_id 非空）若携带事件且事件修订号（99）＞记录修订号（1），现行任何检查均不检出——check1 按人口定义排除之、check2 只验出处要素不验修订一致性。定性 P3：按设计迁移记录本为零事件，其事件只能出自 import.ts 执行器（双写落点之一、事务内写），触发需执行器自身先出缺陷；不拦本批。见新登记 B2BP34-P3-1。

### ③ check2 record-level provenance 代偿校验：真实有效
- 主审读实现：对 import_job_id IS NOT NULL 全人口计数（非抽样），missing＝source_actor_id IS NULL OR source_timestamp IS NULL。
- 变异步骤 3–6 主审亲跑复现：出处齐全 PASS、抹除 source_actor_id 立即 FAIL——豁免有牙，成立。
- 附注（记入 P3-2）：行级出处中的 source_record_no 未被该校验覆盖（施工方普查 census3 曾人工测得 0 缺失，但工具本体未纳入）；修复自述契约即 actor＋timestamp 两要素，故属覆盖面注记而非契约违反。

### ④ 全量失败集「逐条同集」：实质成立，措辞须加一处限定
- 主审自两份全量日志独立抽取：基准轮 11 败＝{P3-C、P3-D、P4-T5、R5B-04、R5B-08、R6C-C1、R6C-C3、SG-A-19、SG-B-21、j2 具名 1 条、sample-guest 文件级}；修复轮 11 败＝同前 9 条＋j2 文件级＋sample-guest 文件级。
- 总数差 905→898 主审算术闭合：j2 文件共 8 个测试，基准轮按 8 计（1 败 7 过）、修复轮文件级中止按 1 计，差恰 7。
- j2 文件级中止经主审亲跑复现为 18777 桩占用（证据 6）；基准轮 j2 具名失败本体为期望 test-site-key 得 null，属 Turnstile 桩／装配时序类、且先于候选存在。候选与 j2／sample-guest 两文件零交集。
- 故「逐条同集」应读作「同集，唯 j2 由具名 1 败变为同因（18777）文件级中止」；根因报告已披露 18777 污染事实，此限定属措辞级，不构成新失败或回归。

## 新登记项（均 P3，不拦本批合流）

- B2BP34-P3-1（工具覆盖面）：迁移出处记录携带事件时，事件与记录的修订一致性无任何检查覆盖（主审探针：事件 rev 99＞记录 rev 1，全检查 PASS）。关闭条件＝后续工具／卫生批二选一：check2 增设「迁移记录带事件者修订一致性」子项并植入变异验之；或在工具头注中明示接受此范围并留裁决记录。
- B2BP34-P3-2（记录类／覆盖面注记）：check2 record-level provenance 未覆盖 source_record_no。关闭条件＝纳入该校验，或在工具头注写明排除理由。
- B2BP34-P3-3（证据归档）：派单所述 exceed-evidence/b2bp34/ 7 份证据未入仓——原始日志仅存于 /root/dev/sbb34-* 机器散件；且修复前普查原始输出与施工方变异运行输出从未落盘（主审 rev34-* 复跑日志已补后者与修复后各件，前者全量原始凭据不可复得、组分已逐位复现）。关闭条件＝本裁决合流前后，将现存 sbb34 关键日志（full-db／full-db2／audit-after-suite／audit-replay-oldpop／audit-final／census-after-fix／census-final）与主审 rev34-* 日志以 evidence-only 提交入仓 exceed-evidence/b2bp34/ 并读回清单，并在台账注明修复前普查原始输出缺失及其组分复现凭据（本裁决证据 5）。

## 合流条件

1. 候选 0e0f872 可合入 main（本裁决即放行凭据）；合流全量回归按既定口径判读：基线 5＋对齐 4 为已知集合，j2／sample-guest 若仍因 18777 文件级中止，按本裁决 ④ 的限定口径对账，不得以「同集」笼统带过、亦不得误判为新回归。
2. B2BP34-P3-3 的证据入仓须在合流同批或紧随的 evidence-only 提交中完成并读回，完成后 NEXT-BATCH-LEDGER 方可将 B2B-P3-4 正式销项；新登记 P3-1／P3-2／P3-3 一并入台账，归后续卫生／工具批。
3. B2B-P3-4 本体关闭口径确认：新工具 detail 已自带抽样数、问题总数与三分原因计数，audit-integrity 注记样本量问题随本案关闭（与根因报告残留建议一致）。

## 纪律留痕

主审栈为自有 sbb34 栈（PG 15471／API 3040），验毕已拆净（API 按 pid＋cwd 验属后杀、sbb34-pg 容器删除、3040／15471 已读回空闲）；18777 他线桩进程未动；基准夹具临时换入已完整还原（git status 干净、HEAD 0e0f872 未变）；未合 main、未 push、未部署、未碰生产数据。
