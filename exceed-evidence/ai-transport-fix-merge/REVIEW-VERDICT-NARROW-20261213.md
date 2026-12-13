# AI 截断修复合流 — 窄幅复核裁断（2026-12-13）

- 对象：合并树 `c9c360a`（7220066＋1e4eac8，--no-ff 零冲突，worktree `/root/dev/suzubase-atfm`，未 push）
- 原裁决：`exceed-evidence/ai-transport-fix/REVIEW-VERDICT-20261213.md`（PASS_WITH_FILING，④ 限定口径）
- 复证正本：`exceed-evidence/ai-transport-fix-merge/NARROW-RERUN-20261213.md`（施工方复证，主审已逐项核验，不直接采信）
- 主审：独立 Claude 主审（与施工方分离）；本裁断证据均为主审亲读日志原件／亲查差分／亲跑复证。

## 结论：两件均按 flake 同型销账，放行 ff-push

合流全量复跑的 2 件集合外失败（G1-09、J2 browser）经主审独立复证，均不构成合并树回归。合流条件（原裁决 ④ 限定口径记账）已满足，`c9c360a` 可 ff-push。新登记 P3 一件（ATF-MR-P3-1，证据保全类，不拦 push）。ATF-P3-1 维持挂账（见 §4）。

## ① 合流日志原件核验 —— 与复证描述逐项一致

主审亲读 `merge-db-full.log`／`merge-browser-full.log`／`merge-audit-integrity.log` 原件：

- **db 全量**：901 tests、888 pass／13 fail。失败集对账精确：基线 5{P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19}＋对齐 5{W3-04、P4-T5、R5B-04、R5B-08、SG-B-21}＋文件级中止 2{j2-public-forms.test.cjs（70.66ms）、sample-guest.test.cjs（61.39ms）}＋集合外 1{G1-09}。对齐 5 件的合流复证日志主审读回：merge-rerun-align2 四文件全 PASS（P4-T5 2/0、R5B 8/0、SG-B-21 24/0、W3-04 5/0）。
- **G1-09 签名**：`✖ G1-09 concurrent scoped sequences … (4102.953107ms)`，断言体为 `{"status":500,"body":{"statusCode":500,"code":"internal_error","message":"Internal server error"}}`，失败点 gate1-auto-number.test.cjs:21。与复证正本描述逐字一致。
- **browser 全量**：60 tests、56 pass／4 fail ＝ 允许集 3{DS-1、Gate 1、B2G-W6}＋集合外 1{J2 browser}。J2 签名：`locator.waitFor: Timeout 30000ms exceeded — waiting for getByText('Thanks!', { exact: true }) to be visible`（j2-public-forms.test.cjs:92），用例耗时 31487.23ms。与复证正本描述逐字一致。
- **audit-integrity**：9 项检查全 `ok: true`、`failures: 0`。与复证口径一致。

## ② 主审亲跑复证（合并树、自备隔离栈、正规配方）

主审在合并树 `c9c360a` 上自起隔离栈（PG 16461／API 3121／Web 5194／桩 18780、全新库 117 条迁移、构建于本轮重跑、db 阶段 worker 不起），API 进程按正规配方持有 `TURNSTILE_SITE_KEY=test-site-key`（主审读 /proc/<pid>/environ 验属：pid 1963646、cwd＝/root/dev/suzubase-atfm、environ 含该键）。亲跑结果：

| 用例 | 次 | 结果 | 耗时 | 证据 |
|---|---|---|---|---|
| G1-09 | rev run1 | PASS | 1158.18ms | rev-g1-09-run1.log |
| G1-09 | rev run2 | PASS | 987.71ms | rev-g1-09-run2.log |
| J2 browser | rev run1 | PASS | 3623.86ms | rev-j2-browser-run1.log |
| J2 browser | rev run2 | PASS | 3946.74ms | rev-j2-browser-run2.log |

- G1-09 两跑期间 API 日志新增段 `internal_error` 计数均为 **0**（按行号水位切分核计）。
- G1-09 亲跑耗时（~1.0–1.2s）与施工方空闲单跑（1158.20／964.93ms）同量级，约为合流失败轮（4102.95ms）的四分之一；合流同轮 W3-04 耗时 122197ms，满载属实。
- J2 browser 亲跑耗时（3.6／3.9s）与施工方补齐 env 后两跑（3642.97／4056.01ms）及候选全量 PASS（5.2s）同量级，与 30s 超时签名完全脱钩。
- 施工方 run1/run2（缺 TURNSTILE_SITE_KEY 的自造 harness 偏差）确定性复现同签名、与代码无关，主审认可其不构成负面证据的定性：公开表单配置回 `turnstileSiteKey: process.env.TURNSTILE_SITE_KEY ?? null`（public-forms.ts:493），缺失时投稿流程必停在 'Thanks!' 之前，机理闭合。

## ③ G1-09 专项核查：合并差分与编号路径零交集 —— 非真回归

主审亲查 `bb1811a..c9c360a` 全差分：源码改动仅 `apps/api/src/ai-providers.ts`（+14）与 `apps/api/src/automation-webhook.ts`（+28），余为测试文件（新 ai-transport-response-size.test.cjs、r5-search／r7-wave1 测试侧改动）。

- 编号实现（`field-values.ts` 等）不在差分内；其 import 仅 shared-types／decimal.js／zod／rich-text／validation，与两改动文件零 import 关联。
- `automation.ts` 虽 import 传输层，但按原裁决 §① 已核定其调用不传 `maxResponseBytes`；候选对传输层的全部新逻辑严格以 `if (maxResponseBytes !== undefined)` 为闸，未设参数的调用方行为字节级不变。记录创建／编号分配路径不经 webhook 投递。
- `import.ts` 中的 "automation-webhook" 仅为缺失引用报告的字符串标签，非 import。
- 结论：合并树不存在可致并发编号 500 的代码机理；500 仅见于满载全量轮、单跑四方（候选全量、基线树全量、施工方单跑 2/2、主审单跑 2/2）皆 PASS。合流当轮 500 的服务端原文因 API 日志被后续 stackup 截断已不可恢复（施工方如实注记、未以推测补齐，主审认可此记录方式）——证据缺口以 ATF-MR-P3-1 登记，不改变本件定性。

## ④ 其余记账（沿原裁决口径，不重复裁断）

- db 两文件（j2-public-forms.test.cjs／sample-guest.test.cjs）文件级中止：主审拆栈后复核 18777 仍由他线桩 pid 1399541 占用（ss 读回，未动其本体），按原裁决 ④「同因文件级中止」销账本批；**ATF-P3-1 继续挂账**，关闭条件不变（18777 释放后任一批补跑两文件单跑）。NARROW-RERUN §3 所提 db 侧 j2 文件级失败即此同一件，非新增事项。
- ATF-P3-2（结构化错误码透传）维持原状，与本裁断无关。

## 新登记项

- **ATF-MR-P3-1**（P3，证据保全）：合流轮 API 日志在窄幅复核前被后续 stackup 截断，致 G1-09 当轮 500 服务端原文不可恢复。关闭条件＝后续合流 harness 在全量轮结束时把 API 日志快照复制进该批证据目录（或等效保全），任一批合流证据见实装即销项。不拦本次 push。

## 纪律声明

- 主审未 push、未合、未部署、未动生产（/opt/suzubase 全程未碰）、未动 18777 他线桩进程本体。
- 主审测试栈已拆净：API／vite／桩按确切 PID＋cwd/cmdline 验属单杀，nrr-pg 容器与 nrr-attachments 已删除，16461／3121／5194／18780 四端口复核已释放；J1 栈（5180／5192／18777／18778）拆后复核仍在听、未受影响。
- 构建纪律：全程单构建、taskset -c 0-3＋nice 限额内运行，无压测。
