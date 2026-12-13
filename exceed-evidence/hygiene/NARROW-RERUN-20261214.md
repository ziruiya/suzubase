# 卫生批未决两项窄幅复跑定案（NARROW-RERUN-20261214）

- 候选树：/root/dev/suzubase-hyg，HEAD 7d0ac44（证据-only 提交，父＝候选 67bddba，代码与候选逐字一致；分支 exceed/hygiene-20261214，基线 main 4a09963）
- 时间：2026-12-14 03:13–03:34 JST
- 配方：自有栈 sbhyg（PG 16491／API 3150／WEB 5197／SITEVERIFY db 18780、browser 18785）；fresh DB 从空迁移；API＋worker＋测试全程 ATTACHMENT_DIRECTORY unset（stackup /proc environ 自检通过，日志头逐项留痕）；db 段 worker 在跑；taskset -c 0-3 ＋ nice -n 10。与原对齐复证（rerun-align-*.log）同配方同命令（node --test --test-concurrency=1 单文件）。

## 整机负载记录（8 核机）

- 03:13 接手首读：12.63／14.04／18.31（1/5/15 分钟）——>12，按纪律未开跑，先读证据等负载回落。
- 03:17 开跑门槛读数：5.81／9.73／15.63（1/5 分钟均 <12 且持续回落）才启动驱动。
- 各 run 起始负载逐项记在各日志头：W3-04 两跑 6.40/5.91、9.06/6.81；R5B 两跑 7.83/6.96、9.31/7.41；R2 两跑 11.98/8.41、13.93/9.86（1 分钟瞬时值，5 分钟均值全程 <10）。对照原失败环境：整机 load 15–22、五线同夜并行全量。

## 逐项结果与定性

### 1. W3-04（batch3c-performance）——定性：负载 flake，销账

- 原失败（rerun-align-w3-04.log，对齐配方）：122.8s 后断言「the closed hour was aggregated into the hourly table」0 !== 10（batch3c-performance.test.cjs:141）——worker 在高负载下未在窗内把闭合小时 rollup 进 hourly 表。
- 本轮 run1：**PASS**，W3-04 本体 46.2s（文件 5/5，57.8s）。run2：**PASS**，47.8s（文件 5/5，61.2s）。
- 两跑耗时仅为原失败跑的约 40%，rollup 在窗内收敛。与本批条目 9 已定的同族口径（B2D-1 谓词修正实证：种子小时守恒量在高负载/时段边界下的表象差异）一致；候选未触 W3-04 路径代码。销账，不立项、不回开。

### 2. R5B-04／R5B-08（r5b-attachments）——定性：负载 flake，销账

- 原失败（rerun-align-r5b.log）：两件均为 member 侧断言 '0' !== '1'（R5B-04 于 :313、R5B-08 于 :536）——attachment token 在断言时点未达 '1'（搜索索引传播未收敛）。本批条目 9 的 waitFor 只套了 R5B-03 的同型等待点，04/08 未动。
- 本轮 run1：文件 **8/8 PASS**——R5B-04 3.9s、R5B-08 9.1s（文件 35.5s）。run2：文件 **8/8 PASS**——R5B-04 5.1s、R5B-08 12.3s（文件 47.9s）。
- 两跑中 04/08 的 token 均在断言前到达 '1'，且耗时远低于原失败跑（9.1s/19.9s）。卡点纯为索引传播时延，高负载下超窗、低负载下大幅富余。销账。附注（不立项、仅留记）：04/08 的同型等待点未套 waitFor 一事仍在，后续若再于高负载全量中复现，可按条目 9 同族把 waitFor 扩到 04/08——本轮不动代码（任务纪律：只复证）。

### 3. R2 customization（browser，r2-customization.test.cjs）——定性：负载 flake，销账（pristine 对照未触发）

- 原失败（adjud-browser-r2.log）：断言点 :373——脚本资源 PATCH 至 v2 后 10 秒轮询内 iframe dataset.resourceVersion 仍为 null（47.2s 总时长，整机 load 15–22）。
- 本轮 run1：**PASS**（63.8s）。run2：**PASS**（45.0s）。两跑 :373 轮询均在窗内拿到 'v2'。
- 按任务口径「仍败才跑 pristine 对照」——两跑全过，对照未触发、不跑。原失败定性为高负载下资源版本传播超 10 秒轮询窗的 flake；该路径与本批改动无交集（本批未触 customization 运行时与资源端点），候选回归排除。销账。

## 环境注记（harness，非候选问题）

- 首轮 stackup 在 migrate 步失败：`password authentication failed for user "postgres"`。根因：sbhyg-stackup.sh 内置的 POSTGRES_PASSWORD 与 sbhyg-env.sh 的 ADMIN_DATABASE_URL 口令不一致（两值 md5 比对不符，只比对哈希、未抄值）——原 sbhyg-pg 容器应为带外按 env 口令创建，容器被拆后 stackup 自建路径首次暴露此不一致。处置：按 env 口令预建 sbhyg-pg 容器（stackup 遇既有容器跳过创建），TCP 密码认证实测通过后原样重跑 harness，全程未改任何脚本与代码。建议合流 harness 文档（docs/merge-verification-harness.md）补记此坑。
- 本轮全部 narrow-*.log 已入本目录；栈已按确切 PID＋cwd 验属拆净（见下）。

## 结论汇总

| 项 | 原状态 | 本轮 | 定性 |
|---|---|---|---|
| W3-04 | 对齐复证仍败（122.8s） | 单跑 2/2 PASS | 负载 flake 销账 |
| R5B-04 | 对齐复证仍败（'0'!=='1'） | 文件 2/2 全过 | 负载 flake 销账 |
| R5B-08 | 对齐复证仍败（'0'!=='1'） | 文件 2/2 全过 | 负载 flake 销账 |
| R2 customization | 裁定复跑仍败（:373 null） | 单跑 2/2 PASS | 负载 flake 销账 |

卫生批 EFFICIENCY-LOG 所留三项未决至此全部定案关闭；无既有问题立项、无候选回归回开。
