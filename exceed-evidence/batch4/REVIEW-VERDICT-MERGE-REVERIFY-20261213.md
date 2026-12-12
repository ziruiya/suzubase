# REVIEW-VERDICT-MERGE-REVERIFY — 第 4 批合流条件窄幅复核裁决（2026-12-13）

- 项目：SUZUBASE-BATCH4-MERGE-REVERIFY-20261213
- 对象：本地 main @ b7f860b（--no-ff 合并 exceed/batch4，父提交 ab91ae9＋174de85，主审亲核）；合流全量 db-full.log（candidate=b7f860b，873 测／863 过／fail 10）；施工方复证 merge-reverify-*.log 五份
- 审查者：主会话派出的独立主审（与施工方分离）；范围冻结＝任务单三问，不扩围。复开仅限合流条件一项，原快审 PASS 其余部分不动
- **结论：附条件放行 push**（条件见 §四）。部署仍 NOT_AUTHORIZED，不在本裁决范围

---

## 一、第 1 问：5 件基线外失败的定性重合与复证真实性 —— ✅ 成立

主审亲读 db-full.log 失败清单（行 8966 起逐名对平）：fail 10 ＝ 基线 5{P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19} ＋ 基线外 5{B3C W3-04、P4-T5、R5B-04、R5B-08、SG-B-21}，与施工方申报逐件一致，无多无少。

逐件定性重合（对照第 1 审裁决 REVIEW-VERDICT-20261213.md §四已受领口径）：

| 件 | 全量轮形态 | 已受领定性 | 合并树对齐复证 | 主审自跑 |
|---|---|---|---|---|
| B3C W3-04 | 121.7s 边界超时败 | stackup 配方 worker 不起、rollup 无法完成 | batch3c 整文件 5/5（W3-04 51.2s） | ✅ 5/5（W3-04 30.9s） |
| P4-T5 | 校验后替换件 1 败（对照件过） | ATTACHMENT_DIRECTORY 重定向错位 | 2/2 | ✅ 2/2 |
| SG-B-21 | cleanup loop 1 败 | 同上路径错位 | r7-guests 整文件 24/24 | 日志亲读＋第 1 审 rerun2 24/24 先例（本轮未自跑此件，如实注记） |
| R5B-04 | 1 败 | 路径错位＋DB 状态累积 | fresh DB 两轮均 ✔ | ✅（r5b 整文件 8/8 内） |
| R5B-08 | 1 败 | 同上 | fresh DB 两轮均 ✔ | ✅（同上） |

复证真实性与「合并树本体」成立，依据：
- 五份 merge-reverify 日志抬头 candidate 均为全哈希 b7f860bf3525b0ecd5859a240e66e6714296a692，与主审亲读 `git rev-parse HEAD` 一致；时间戳 2026-12-12T23:49–23:52Z，晚于合流全量轮（23:16Z），顺序自洽；抬头明示 fresh stackup DB／默认附件根／worker 在跑。
- 复证驱动脚本 sbb4-merge-reverify.sh、sbb4-merge-reverify-r5b2.sh 主审亲读：配方与日志抬头逐项对应（stackup 直跑不经管道、API 去 ATTACHMENT_DIRECTORY 重启、worker 起进程、整文件 concurrency=1 单跑），无偷步。
- 主审自起栈自跑（日志 /root/dev/reviewer-merge-recheck-*.log，与施工方留档分开）：fresh DB 迁移 116 条、API health ok、worker 存活确认下，r5b-attachments 8/8、p4-t5 2/2、batch3c-performance 5/5 全 PASS，与施工方复证逐件互证。跑后拆栈读回：3020/15451/5192/18777 全空、无 sbb4 容器、HEAD 与工作树状态与跑前逐项一致、正式实例未碰。
- 附带申报核实：①sbb4-fullrun.sh 第 2 行 pipefail 已在位（亲读脚本本体）；②作废首轮备份 merge-bak-db-full-broken-stack.log 主审亲查：863 测／783 败，错误构成 771×`database "suzubase" does not exist`＋4×`the database system is starting up`，与申报逐数一致；③合并后单文件复跑日志（/root/dev/sbb4-merge-single-*.log）亲读：batch4 7/7、migration 1/1、gate1-openapi 1/1 全 PASS。

## 二、第 2 问：R5B-03 时序 flake 记录口径 —— ✅ 可受领

- 两轮日志完整在档：第 1 轮 7/8，R5B-03 败于 r5b-attachments.test.cjs:264 计数断言 `'0' !== '1'`，失败转储全文留档；第 2 轮同配方（fresh stackup＋对齐 env＋worker，r5b2 脚本主审亲读确认同口径）8/8 全过。
- 合流全量轮内 R5B-03 本已通过（db-full.log 失败清单无此件，主审逐名对平确认）。
- 主审本轮自跑 r5b-attachments 整文件 8/8，R5B-03 再过——三过一败，败形态为 fresh DB 上计数时序断言，与本线已登记的负载／时序敏感 flake 族（XW5R-P3-1）同型。
- 施工方如实申报、明记「复证者不自判」未自行销账，口径正确。
- 登记观察项 **B4R-P3-1**（不阻断）：R5B-03 计数断言时序敏感，建议后续卫生批为该用例加完成等待口径或隔离跑标记（与 XW5R-P3-1 同族处理）。

## 三、合流条件字面与实质的裁断

- 字面：条件写死「fail 须恰为基线 5」，合流轮 10≠5，执行者按裁决停手未 push、未自行销账——执行无误，本复核即为此设。
- 实质：条件的立法意图是「合并不得引入新的真实失败」。5 件基线外失败已逐件证明与候选阶段已受领的环境伪影同一性（同机理、同对齐单跑 PASS，且主审在合并树本体独立复现 PASS），合并未引入任何新的真实失败。再押 push 不会产生新信息，只会重复同一组工装环境伪影。
- 附带注记（建议、非条件）：全量工装的既定配方（stackup worker 不起＋sbb4-env 的 ATTACHMENT_DIRECTORY 重定向）会结构性复现此 5 件伪影；后续批次合流条件建议直接写明「基线 5＋已定性环境伪影（须附对齐单跑 PASS 佐证）」口径，免每批复开。

## 四、第 3 问：push 裁断 —— 附条件放行

放行，前置条件两件（均为记账完整性，不涉及代码改动）：
1. **证据先行提交**：push 前把在途证据提交上 main——合流版 db-full.log、EFFICIENCY-LOG 合流段＋复证段、五份 merge-reverify-*.log 与本裁决——使推上远端的历史自带完整对账记录。
2. **push 后读回**：以 `git ls-remote origin refs/heads/main` 读回远端 main 与本地 HEAD 一致，并回报主会话。

计数订正（记账、非阻断）：任务单称「领先 origin 2 提交」；主审亲核地面真值——远端 main 仍为 ab91ae9（ls-remote 亲读），push 将带上 6 个新可达提交（batch4 支历史 487cf46..174de85 五件＋合并 b7f860b），其中 main 一亲等新提交为 2（174de85 归档＋b7f860b 合并），另加条件 1 的证据提交。执行者口径即按此 2 件计，无虚报，此处仅作精确留档。

---

*裁决完。主审亲跑：合并树自起栈（116 迁移）＋r5b 8/8＋p4-t5 2/2＋batch3c 5/5、拆栈读回；亲读：db-full 失败清单、五份复证日志、两份复证脚本、fullrun 脚本、作废轮备份日志、合并单跑三日志、第 1 审裁决 §四。*
