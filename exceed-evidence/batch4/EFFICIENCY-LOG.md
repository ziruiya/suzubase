# 第 4 批（X-C1 ピープル＋X-C2 私信）效率日志

## 接管行（2026-12-13 04:33 JST 起）
- 执行者：本任（Muse 直写）。基准：origin/main＝ab91ae9（fetch 后开分支 exceed/batch4）。
- 迁移盘点：main journal 现行 **115 条**（尾＝0115_web_push），本批新迁移自 **0116** 起顺延。
- 18777 桩盘点：开工时空闲（仅他线 PG 55477 在听，与本桩无关）；本批测试栈单栈独占 18777。
- 正本三件已全读：BATCH4-CONSTRUCTION-BRIEF、BATCH4-SEG0-EVIDENCE（§A 抽查＋§B 实测回填）、NEXT-BATCH-LEDGER 第 4 批抽查裁定＋冻结裁定两节。冻结以实测形态为准。
- 正式实例 /opt/suzubase 不碰、保持停止；不合 main、不 push、不部署。
- 定向测试三处失败全为口径/环境问题，非功能缺陷：①outsider 查 members 得自身租户列表（200）才是正确隔离，测试断言改之；②通知 open 端点实为 201；③B4-05 真因＝stackup 假绿：旧 API 进程占 3020、新进程 EADDRINUSE 未绑定、health 被旧进程应答（与 18777 桩撞号同类）。stackup 已修：起 API 前 pkill 旧进程并等端口释放。定向 7/7 通过。
- 05:45 巡查回报节点：后端（迁移0116＋people.ts＋通知/openapi/main接线）已完工，db 定向 B4-01~B4-07 全过（7/7，sbb4-b4.log）；Web（people.tsx＋main.tsx 顶栏入口/gate 联动＋notification-center PEOPLE 分流＋i18n xc* 键）已完工并 build 通过；docs/people-messages.md 已落盘；browser 冒烟 batch4-people.test.cjs 已写并在跑（vite root 404 与 pkill 误杀两个环境坑已修，见前文）。未提交属计划内：候选 commit 在终验前做。下一步：收 UI 冒烟结果→候选 commit→全量三套对账（sbb4-fullrun.sh 已备：db 全量/browser 全量/audit-integrity）→拆栈→组审查包回报。
