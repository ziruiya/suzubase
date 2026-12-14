# 治理链合流对账正本（2026-12-14）

## 合并对象

- 基线 main：38757eecf009335fce6c86285f8ce009afbcf0fe（开工前 ls-remote 读回确认未变）
- 候选：exceed/governance @ 46163ac（返工过审 PASS_WITH_FILING，裁决 REVIEW-VERDICT-GOV-REWORK-20261214.md；populated audit 前置已达成 POPULATED-AUDIT-20261214.md）
- 合并分支：exceed/governance-merge-20261214（worktree /root/dev/suzubase-govm），--no-ff 合并提交 2e66c4b
- 合并基：4a09963

## 冲突处置（5 处，全语义核）

| 文件 | 处置 | 程序化核验 |
|---|---|---|
| apps/api/src/feature-gates.ts | 注册表并集：HEAD 的 j5-connectors／j1-form-variants／j4-mail-sharing ＋ 候选 xw10-customization-governance | id 集合与双亲并集逐一相等（脚本核） |
| apps/api/src/main.ts | controllers／providers 并集：HEAD 全量 ＋ CustomizationGovernanceTenantController／CustomizationGovernanceAppController／CustomizationGovernanceService | 两数组集合与双亲并集逐一相等（脚本核） |
| apps/api/src/openapi.ts | import 并集（路由注册段已自动合入，治理链路由 581–640 行在位） | 构建＋governance 定向测试通过 |
| packages/db/test/migration.test.cjs | 期望表清单并集：HEAD 197 ＋ 候选 189 → 207（新增 customization_* 9 表＋tenant_customization_governance_settings，含 HEAD 侧 connector_connections／user_profile_fields／user_profile_values／mail_* 等） | 并集精确相等、无重复、字母序（脚本核）；node --check 通过 |
| packages/db/migrations/meta/_journal.json | 程序化重建：HEAD 125 条原样＋治理链 3 条追加 | 见 renumber 节 |

自动合并文件抽核：schema.ts／index.ts 并集合入；治理链手工构造点（governance.ts:650 等）已用现行签名（AppSchemaService 第二参 FeatureGateService 在位）；全仓构建 exit 0（sbgovm-build.log）。

## 迁移 renumber

- 0124_xw10_governance_chain_core → **0126**，0125_…_decisions → **0127**，0126_…_templates → **0128**
- 三文件 md5 改名前后逐字一致：core 9b305fa93c72586d1b76f1a7e0aa3a1a／decisions ca23e3e9b850c2e6dcae82b35cd3c38a／templates 81c999f3322c35e17c07e945aff98512
- journal：128 条、idx 0–127 连续；对 HEAD 的 diff 仅 +21 行（3 条追加）；追加条目 when（1797174665019+）大于 HEAD 末条 when（既存 journal 内 idx 120–121 处 when 非单调系 main 既存事实、非本次引入）
- 活体 migrate-from-empty：**128 applied**，`__drizzle_migrations` 实查 = 128（sbgovm-migrate.log）
- migration.test.cjs 独立单跑 exit 0（directed-migration），表清单与实 schema 对齐

## harness 前置检查（主审裁断、本合流首次执行；全文见 merge-fullrun-console.log）

PRECHECK PASS 后才点火：
- API env 含 SUZUBASE_CONNECTOR_* 七键（GRAPH_BASE_URL／ENTRA_BASE_URL／ALLOW_LOCAL_ENDPOINTS／ENTRA_CLIENT_ID／ENTRA_CLIENT_SECRET／REDIRECT_URI／MONTHLY_STEP_CAP）✓
- 18781 Graph 桩 db 阶段全程在跑（pid 299694，点火前探活）✓——J5 db／browser 本轮零桩类失败，与前三轮同型事故对照成立
- browser 阶段 18777 always-success 桩在跑＋TURNSTILE_SITE_KEY=test-site-key ✓（X-W10 合流栈同型配方）
- MIGRATION 账号实查 = suzubase_migration ✓
- 端口 3050/3051/5195/18777/18783 点火前全空 ✓

## 合并树对账（配方 sbgovm-fullrun.sh；日志 merge-*.log 同目录）

| 阶段 | 结果 | 判定 |
|---|---|---|
| db 全量（pnpm test） | 982 测／972 过／10 败 | 10 败恰为允许集：基线 3 {R6C-C1、R6C-C3、SG-A-19}＋P3-C B1＋P3-D item 4（两文件无其他失败）＋对齐 5 in-phase {W3-04、P4-T5、R5B-04、R5B-08、SG-B-21}。**集合外 0** |
| 对齐 5 正本配方复证（fresh DB#2、worker 在跑、API＋worker＋测试全程 unset ATTACHMENT_DIRECTORY） | align-w3-04／align-p4-t5／align-r5b／align-sg-b-21 四文件全 exit 0（覆盖 W3-04、P4-T5、R5B-04、R5B-08、SG-B-21 五项） | 全 PASS |
| 治理链定向 | xw10-governance（db）exit 0；migration exit 0；browser 套件内 xw10-governance 通过 | 全过 |
| browser 全量（pnpm test:browser） | 66 测／63 过／3 败 | 3 败恰为许可集 {DS-1、Gate 1、B2G-W6}。**集合外 0** |
| audit-integrity（browser 后 DB） | exit 0、failures=0 | PASS |
| populated 轮（fresh DB#3） | 人口子集 52 测／51 过／1 败＝P3-D item 4（与候选自身 populated 轮 51/52 同一败者、同一签名）；worker 排空 outbox（pending→0）；audit-integrity exit 0、failures=0、9 检全 PASS | 与候选前置证据同型成立 |
| populated 人口普查 | records=92／record_events=158／迁移事件=34／迁移来源记录=18／import_jobs=34／notifications=62，全 >0；outbox processed 由 audit 本体读回「123 processed outbox rows」PASS 行作证 | 样本全 >0 |

注记：普查 SQL 中 outbox 一项列名误写（processed_at 不存在）致该行报错，outbox 人口改以 audit 本体 PASS 行（123 processed rows）为据，已如实记档、不影响审计结论。

## 纪律读回

- 正式实例 /opt/suzubase 全程未碰、保持停止（拆栈后 docker ps 核：无 suzubase 生产容器运行、与开工前一致）；未部署。
- 杀进程全按确切 PID＋/proc cwd（桩按 cmdline）验属本栈；他线进程（含一只 13h49m 的他线 browser 测试进程）未动。
- 测试栈已拆净：3050/3051/5195/15483/18777/18781/18783 全空、sbgovm-pg 容器已删。
- UMIDORI 限额：全程 taskset -c 0-3＋nice、PG 容器 --memory=1g --cpus=2。

## 结论

对账全项在裁定集内、集合外失败 0，无回开事项。合流证据提交后 push，双路读回（ls-remote 与 rev-parse）另行读回附记。
