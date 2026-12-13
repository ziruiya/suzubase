# EFFICIENCY-LOG — 治理链施工与收尾（2026-12-14）

## 分工与时间线

- **前任执行者**：独立 worktree /root/dev/suzubase-gov 施工，00:23–00:34 三轮定向迭代（gov-test1 失败 1 项〔摘要绑定断言〕→ gov-test2 失败〔环境期〕→ gov-test3 **13/13 PASS**），00:33 第四次 stackup 自空库迁移 120 条成功，**00:35:22 提交 459839d**，00:35:26 启动自备 fullrun（run A）后无回报离线。证据目录当时未成形的原因：其 fullrun 尚在运行、日志未落齐，且随后被收尾人的 run B 覆写（见下）。
- **收尾人（本任）**：接手盘点（diff/表/门/触发器核对）→ 发现 gov-pg 在跑、API 在跑但 DB 被重建为空（0 表，系 run A 的 stackup 中段状态）→ 定向复跑因空库全败（证据已删、原因查明后重跑）→ 启 run B fullrun → 读 docs/impl 做 16 条桌面核对 → run B 期间发现双 run 撞车 → 等 run B 自然结束（含 browserup do_wait 楔住一次，按既定处置单杀该 bash 后续跑）→ 独占复跑战役（21 个 db 文件＋对齐 4＋browser 4＋audit）→ J3/R5  mop-up 复跑 → 手工复现 MCP 网关启动失败定位 D3 → 组包、提交证据、拆栈。

## 事故：双 fullrun 撞车（收尾人责任）

- 接手时只核了容器与 API 健康，未核「是否有同树 fullrun 进程在跑」，即启 run B；run A 实际仍在运行。两轮共享同一 DB/API/端口与同一证据文件路径：run B 的 stackup 在 run A 脚下重建数据库，run A 的 db 日志被 run B 覆写丢失，双方失败集互污（run B db 914 测 35 败、run A 对齐复证亦出现伪失败）。
- 止损：run B 等其自然跑完（browser/audit 段已独占，结果可用）；全部争议失败改走**独占逐文件复跑**定案（21+4+4+1 件），耗时约 1.5 小时（当晚 UMIDORI 负载一度 load 25–30，多线并行）。
- 教训（建议入线规）：接手离线执行者的树时，第一动作应含 `pgrep -af <树名/fullrun>` 核查在途进程，再决定复用或新启；证据路径按 run 打戳分目录可防覆写。

## harness 观察

- gov-browserup.sh 的 do_wait 楔住复发一次（vite/桩已活、脚本 bash 不退出，管道 tail 阻塞 fullrun）——与 ATF 合流轮同型，按既定处置（双验存活后按确切 PID 单杀该 bash）解除。根治建议已在卫生批第 9/11 项范围内（runner 判据/日志快照），本批不另动。
- gov-env 的 TURNSTILE_SITEVERIFY_URL 指向 18778、gov-browserup 的桩却起在 18784（自 s7 脚本继承的不一致）：browser 段实际靠 18778 上他线桩应答而通过。本线自备桩未被引用，属 harness 旧账，记录备查。
- gov-fullrun.sh 的对齐段配方与主线现行口径一致（同栈 unset ATTACHMENT_DIRECTORY＋worker 在跑），可直接复用；本次收尾的复跑驱动 gov-rerun-finisher.sh 与 gov-mopup.sh 留 /root/dev 备查。

## 结论性数字

- 候选功能本体：定向 13/13、对齐 5/5、audit 9/9、browser 定案失败集＝许可集。
- 返工量估计：D1（补 OpenAPI 契约登记，路由数以治理控制器为准）＋D2（清单补 10 表）＋D3（McpModule 补注册）＋D4（docs 对齐重写）——均为注册/清单级小修，修后须复跑：J3 三文件、OpenAPI 族 6 测、migration 测、定向 13 测与全量对账。
