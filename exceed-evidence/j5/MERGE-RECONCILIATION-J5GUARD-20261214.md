# J5 守卫批合流对账 — 合并树全对账完成，**push 已按纪律扣停，等窄幅裁决**

- 合并分支：`exceed/j5-guard-merge-20261214`，合并提交 `c9f1900`（双亲 55bd914 + e0a782c），worktree /root/dev/suzubase-j5gm。远端 main 仍为 55bd914（未 push，已双路核实）。
- 合流本体：无冲突。合并树 diff 与候选变更集逐字一致（connectors.ts 守卫 +34/−1、j5-connectors.test.cjs +81、候选证据 12 文件）。守卫代码在合并树上存在（`CONNECTOR_CONNECTION_IN_USE`），j5-connectors 共 8 个用例。
- **迁移零变化**：journal 合并前后均 128 条、idx 连续；活体 migrate-from-empty 后 `__drizzle_migrations` 实查 = 128（stackup #1 后查询）。
- **Harness 前置检查 PASS 后才点火**（主审裁断口径）：SUZUBASE_CONNECTOR_* 七键齐备、18781 Graph 桩 db 阶段在跑、browser 阶段 18777 判别桩在跑＋SITE_KEY=test-site-key、MIGRATION 账号实查 suzubase_migration、端口 3050/3051/5195/18777/18781/18783 点火前全空。J5 本轮零桩类失败（前三轮同型事故未复发）。
- **db 全量**：983 测／973 过／**10 败，恰为允许集**——基线 3 {R6C-C1、R6C-C3、SG-A-19}＋P3-C B1＋P3-D appendix-4 item 4（两文件无其他失败，修复批未合、预期在册）＋对齐 5 in-phase {W3-04、P4-T5、R5B-04、R5B-08、SG-B-21}。日志 j5gmerge-db-full.log。
- **对齐 5 正本配方复证全 PASS**（fresh DB、worker 在跑、API＋worker＋测试全程 unset ATTACHMENT_DIRECTORY）：W3-04、P4-T5、R5B（8/8）、SG-B-21 各文件 exit 0。日志 j5gmerge-rerun-align-*.log。
- **R5B-07 在册观察项未复发**：对齐轮 r5b-attachments 8/8 全过，无 claim 竞争唯一约束冲突签名，不触发升立项。
- **J5 定向**：j5-connectors 对齐轮复跑 **8/8 PASS**（含守卫全状态用例）。日志 j5gmerge-rerun-directed-j5.log。
- **audit-integrity exit 0**。日志 j5gmerge-audit-integrity.log。
- **browser 全量**：66 测／62 过／**4 败**——许可集 {DS-1、Gate 1、B2G-W6} 恰合，**另有 1 件集合外**（见下）。日志 j5gmerge-browser-full.log。

## 集合外失败（停手待裁，未 push）

**X-W5 browser: external apps tab end-to-end**（3800ms 败）：
- 签名：Playwright strict mode violation——`page.getByText('検証済み', { exact: false })`（test/browser/xw5-external-apps.test.cjs:105）同时命中 2 个元素：页级 `<p role="status">検証済み</p>` 与面板内 `<span class="muted">検証済み</span>`。
- 代码路径核查（事实陈述，不作裁决）：本批 diff 只动 API connectors.ts 的 DELETE 路径与 j5 db 测试，与 X-W5 的 Web UI 定位器无交集；失败发生在点「検証」后的断言定位，与守卫逻辑无调用关系。
- 既有定性材料：该失败形态与工具批已诊断的 X-W5 定位器问题同型（页级 status 行与面板徽章同存致歧义）；工具批候选 exceed/tooling-20261214 @ 51fd634 已含本文件定位器收紧修复（+8/−3），尚未合流（队列在本批之后）。治理链合流轮（55bd914）browser 全量中 X-W5 通过，本轮为合流轮首现此签名。
- 按合流纪律：集合外失败不自判 flake、不销账，push 扣停，等主审窄幅裁断。裁断放行后剩余动作仅：push origin main → ls-remote 与 rev-parse 双路读回。

## 纪律执行

- /opt/suzubase 全程未碰、保持停止；未部署；测试栈已拆净（sbj5gm-teardown：端口 3050/3051/5195/15483/18777/18781/18783 全空、sbj5gm-pg 容器已删，杀进程均按确切 PID＋/proc cwd/cmdline 验属本栈）；UMIDORI 限额内运行（taskset 0-3＋nice、PG 1g/2cpu）。
- 裁决正本 REVIEW-VERDICT-J5-GUARD-20261214.md 已随本证据提交入仓（源文件 md5 7074639c38b29ed0e19b76a2cec54957，与 j5g worktree 原件一致）。
