# 窄幅复证 — AI 截断修复合流（合并树 c9c360a）

- 候选（合并树 HEAD）：c9c360a903d50f609d8999f76ab8c5b91c89daa4（/root/dev/suzubase-atfm，7220066＋1e4eac8 的 --no-ff 合并）
- 复证方式：自有隔离栈（nrr），不改代码、不 push。配方照 atfm harness 口径平移端口：PG 容器 nrr-pg（宿主 16461）、API 3121、Web（vite）5194、Turnstile 桩 18780、附件目录 /root/dev/nrr-attachments；全新库从空迁移（117 条）；db 阶段 worker 不起；构建与迁移在合并树上重跑。J1 栈端口（5180/5192/18777/18778 等）全程未碰。
- 执行时段：2026-12-13 11:21–11:29 UTC（栈起于 11:22 UTC 前后）。
- 本文件只给复证事实与定性建议，push 与否由主会话窄幅复核裁断。

## 1. G1-09（packages/db/test/gate1-auto-number.test.cjs）

合流全量失败签名（merge-db-full.log）：并发自动编号请求中一件返 HTTP 500
`{"statusCode":500,"code":"internal_error","message":"Internal server error"}`，
断言在 gate1-auto-number.test.cjs:21 失败；用例耗时 4102.95ms。

单跑复证（隔离栈、同一合并树）：

| 次 | 结果 | 用例耗时 | 日志 |
|---|---|---|---|
| run1 | PASS | 1158.20ms | nrr-g1-09-run1.log（started 2026-12-13T11:22:51Z） |
| run2 | PASS | 964.93ms | nrr-g1-09-run2.log（started 2026-12-13T11:22:52Z） |

- 两次均未再现 500：nrr API 日志全程（1336 行）`internal_error` 出现次数为 0，无需抓取的服务端错误原文不存在于本轮。
- 合流当轮的那次 500 的服务端原文已不可恢复：/root/dev/atfm-api.log 已被后续 stackup 截断重启（现文件头为 19:56:50 JST 的另一进程启动记录），全文 grep 无 `internal_error`。此点如实记录，不以推测补齐。
- 对照证据（合流执行者提供）：候选 s7 全量本件 PASS；同基线树 7220066 的 B2B 合流复验全量本件亦 PASS。
- 定性建议：**flake 同型销账**。依据：失败仅出现在全量满载轮（用例耗时 4.1s，为空闲单跑 ~1.0s 的约 4 倍），并发编号路径在隔离单跑 2/2 PASS 且零 500；同签名在候选与基线两棵树的全量轮均 PASS 过。不建议按真缺陷回开。

## 2. J2 browser（test/browser/j2-public-forms.test.cjs）

合流全量失败签名（merge-browser-full.log）：匿名投稿后等 `getByText('Thanks!', { exact: true })` 可见超时（30s），用例耗时 31487.23ms。

单跑复证（隔离栈、同一合并树），共 4 次，其中前 2 次含本执行者自造的 harness 偏差，须分开读：

| 次 | 结果 | 用例耗时 | 说明 |
|---|---|---|---|
| run1 | FAIL | 31115.32ms | 同签名（'Thanks!' 30s 超时）。但此两次的 API 进程缺 `TURNSTILE_SITE_KEY` 环境变量，见下 |
| run2 | FAIL | 31155.12ms | 同上 |
| run3 | PASS | 3642.97ms | API 按 fullrun 配方补齐 env 后 |
| run4 | PASS | 4056.01ms | 同上 |

- run1/run2 失败的根因（本执行者 harness 偏差，非合并树代码）：atfm-fullrun.sh 在 stackup 之前 `export TURNSTILE_SITE_KEY=test-site-key`，API 进程因此持有该变量；我的 nrr-stackup 起 API 时漏了这一项。API 在公开表单配置里回 `turnstileSiteKey: process.env.TURNSTILE_SITE_KEY ?? null`（apps/api/src/public-forms.ts:493），缺失时页面的人机验证流程无法完成，投稿永远到不了 'Thanks!'，故两次均精确停在 30s 超时——确定性复现，与满载时序无关。
- 处置：仅按确切 PID＋cwd 验属重启我方 API 并补齐该 env（未改任何代码），run3/run4 随即 2/2 PASS，耗时 3.6s/4.1s，与候选 s7 全量 PASS 的 5.2s 同量级。
- 对合流当轮失败的读法：合流全量轮的 API 持有正确的 site key（fullrun 配方内含），故当轮失败不由上述偏差解释；但其签名与 J2 自身合流时完全一致（同签名败 → 更正单跑两次 PASS），且候选全量 PASS、本轮配方对齐后单跑 2/2 PASS。
- 定性建议：**flake 同型销账**（同 J2 自身合流的既有先例）。有效的同条件复证数据点为 run3/run4；run1/run2 只证明该用例对 API env 完整性敏感，不构成对合并树的负面证据。

## 3. 范围外观察（未复证、未裁断）

merge-db-full.log 的失败清单里另有 `packages/db/test/j2-public-forms.test.cjs`（文件级失败，70.66ms，无断言明细）。它不在本单两件之内，本轮未单跑，留主线知悉。

## 4. 拆栈与纪律

- 复证后已拆净：nrr API（PID 验 cwd 属本树）、vite 5194（同）、桩 18780（cmdline 标记验属）均按确切 PID 单杀；nrr-pg 容器已删除；/root/dev/nrr-attachments 已删除；3121/5194/18780/16461 四端口均已释放。
- J1 栈（xm1s：5180/5192/18777/18778）拆后复核仍在听，未受影响。正式实例 /opt/suzubase 全程未碰。
- browserup 阶段复现了已知坑（bash 被后台 vite 的 do_wait 楔住）：双验（web 200＋桩应答）后按确切 PID 单杀该 bash，vite 本体保留续跑。
- 证据文件（本目录）：nrr-g1-09-run1.log、nrr-g1-09-run2.log、nrr-j2-browser-run1..4.log（均带 candidate hash 与 UTC 时间戳抬头）、nrr-g1-09-run*.apimark（API 日志行号水位）。
