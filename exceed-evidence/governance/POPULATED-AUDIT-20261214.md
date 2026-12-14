# 治理链合流前置补跑：populated 轮 audit-integrity 读回（2026-12-14）

## 前置来源

返工主审裁决（REVIEW-VERDICT-GOV-REWORK-20261214.md）裁量②：返工轮 audit-integrity
日志全项样本为 0、属空转 PASS，不构成关闭标准 14 的证据；候选自身记录必须载有
populated 证据——补跑读回（样本 >0、failures=0）前不得合流。本文件即该补跑读回。

- 候选：exceed/governance @ 639e90acf38ed54f8876019f33b08f3f14dbe550（639e90a）
- 审计本体日志：populated-audit-integrity.log（同目录，含候选头与 JSON 全文）
- 人口产生日志：populated-population-tests.log（同目录）

## 方法（自有栈、只验证未改代码）

1. gov-stackup.sh 起栈：空库全量迁移 120 条、API 健康读回 ok（worker 不起、与 db 阶段配方同）。
2. 人口子集（全走产品路径、历史一致，无裸 SQL 播种）：node --test --test-concurrency=1
   跑 10 个测试文件——gate3-import、kintone-import、migration、gate3-wavec、
   p3-a-automation、p3-d-automation-m1、p3-d-wave3、gate2-notifications、
   m01-notifications、r6a-notifications。结果 52 测 / 51 过 / 1 败；
   唯一败者＝P3-D wave3 appendix-4 item 4，即台账基线 5 件之一的 P3-D（item 4），
   非本轮新问题、与审计人口无关。
3. 起 worker（本树 dist/worker.js）排空 outbox：processed 由 27 增至 120+，
   验属（cwd＝本树）后确切 PID 停。
4. audit-integrity 本体：node tools/audit/audit-integrity.mjs --sample 25 --seed 0.20261123
   （与历轮全量轮同一口径）。**exit 0、JSON failures=0、9 检全 PASS。**

## 人口普查（审计前 SQL 实查）

| 人口 | 数量 |
|---|---|
| records 总数 | 90 |
| record_events 总数 | 152 |
| 迁移事件（source=migration 且 import_job_id 非空） | 34 |
| 迁移来源记录（带上述事件的 distinct 记录） | 18 |
| import_jobs 总数 / 其中 activated | 34 / 16 |
| outbox processed（审计读回时点） | 123 |
| notifications | 42 |

迁移人口构成注记：18 条迁移来源记录全部由 Gate 3 包导入执行器
（import.ts batchHistory）经产品路径产生、自带历史事件与四要素出处，
非夹具裸播种；census 型检查（记录级出处）覆盖的正是这 18 条全量。

## 逐检读回（样本量逐项）

| # | 检查 | 样本 | 结果 |
|---|---|---|---|
| 1 | history-vs-revision sample | 正式人口抽样 25 条（正式人口 72＝90 总数－18 迁移排除；staged 排除 0） | PASS，0 problem（zero-event 0／exceeds 0／missing-meta 0） |
| 2 | migrated provenance four elements | 迁移事件抽样 25 条（人口 34） | PASS，0 missing |
| 3 | migrated record provenance (record level) | 迁移来源记录全量 18 条 | PASS，0 missing |
| 4 | migration audit trail exists for sampled jobs | 抽样导入任务 9/9 有审计行 | PASS |
| 5 | import outbox reconciliation (zero side effects) | 基底＝34 迁移事件；联结 outbox 行 0（断言本质为零副作用） | PASS |
| 6 | notification duplicates | notifications 人口 42 条 | PASS，0 duplicated keys |
| 7 | processed outbox sample readable | processed outbox 123 行实读（其中 81 行空投递名单、属规则合法未命中） | PASS |
| 8 | manual automation notifications reconcile to run actions | 自动化通知人口全数对账 | PASS，0 无 run action 对应 |
| 9 | manual automation notification duplicates | 同上人口 | PASS，0 duplicated keys |

## 结论

**合流前置达成**：候选 639e90a 自身记录现载有 populated 轮 audit-integrity 证据——
9 检全 PASS、failures=0、exit 0，且每检样本均 >0（第 5 检的「0」为零副作用断言的
期望值本身，其基底迁移事件人口 34 已注记）。本补跑只验证未改代码；栈已拆净
（API/worker 按确切 PID＋cwd 验属停、gov-pg 容器删除、3140/16481 读回全空）。
