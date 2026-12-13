# 卫生批合流对账（2026-12-14，合流执行者）

- 候选：exceed/hygiene-20261214 @ 67bddba＋证据 7d0ac44；基准 main 4a09963（合流时远端未推进）
- 合并提交：dcaf6f7（--no-ff，零冲突）；合并树 worktree /root/dev/suzubase-hygm
- 裁决：REVIEW-VERDICT-HYGIENE-20261214.md（PASS_WITH_FILING，随本证据集收录）
- 合流栈：sbhygm（PG 16492／API 3151／Web 5198／db 桩 18787／browser 桩 18786）——原 sbhyg 端口组被窄幅复跑线占用，故平移，自包含
- **结论：对账除 R5-14 一件外全部闭合；R5-14 属集合外，合流已停手、未 push，待主审窄幅裁断（证据见 §4）**

## 1. 单跑口径（本合流轮自身数字，不与裁定口径混算——裁决 P3 的分开标注要求）

### db 全量（merge-db-full.log）
- 919 tests / 912 pass / 7 fail
- 失败逐项：P3-C（date-relative B1）、P3-D（wave3 appendix-4 item 4）、R6C-C1、R6C-C3、SG-A-19、B3C W3-04、R5-14
- 文件级中止：0（j2-public-forms、sample-guest 在本栈自包含桩下真跑通过；18777 占用口径本轮未触发）

### 对齐复证（正规配方：同栈 worker 在跑、API＋worker＋测试全程 ATTACHMENT_DIRECTORY unset）
- align-p4-t5：2/2 PASS（merge-rerun-align-p4-t5.log）
- align-r7-guests（SG-B-21）：24/24 PASS（merge-rerun-align-r7-guests.log）
- align-r5b：7/8（R5B-04 败、R5B-08 过；merge-rerun-align-r5b.log）
- align-w3-04：4/5（W3-04 败，121s 同签名；merge-rerun-align-w3-04.log）

### browser 全量（merge-browser-full.log，ATTEMPT3 为准）
- 60 tests / 56 pass / 4 fail：B2G-W6、DS-1、Gate 1、B4-UI
- J2 browser 过（4.7s）、N4 browser 过、R2 customization 过
- attempt1（API 死亡污染，merge-browser-full-attempt1-apidown.log）、attempt2（API 重启漏 TURNSTILE_SITE_KEY，J2 证据无效，merge-browser-full-attempt2-badapienv.log）均留档，详见 §5

### audit-integrity 合并树活跑（merge-audit-integrity.log，主审留档要求项）
- exit 0，10 项全 PASS；样本 --sample 25 --seed 0.20261123
- census 子检查在列：28 条带事件迁移记录、0 超限、0 缺元数据（B2BP34-P3-1）；record-level：30 条迁移记录 source_record_no 0 缺失（B2BP34-P3-2）

### census 负对照（merge-audit-census-negative.log）
- 构造违规样本（record revision=1、事件 record_revision=7、元数据齐全）后 audit 精确 FAIL 于 census 一行（29 条中 1 超限、exit 1），其余 9 项 PASS；清理后复跑全 PASS（28 条 0 超限、exit 0）。census 非空转，合并树上实证。
- 注：负对照第一试因 psql 命令标签污染捕获 id 而无效（事件未种入、残留记录已在重做时先行删除），全过程在同一日志内如实留痕。

### 窄幅复跑（本轮合流执行者所跑，仅作裁断证据、不自判）
- R5-14（r5-search.test.cjs，worker 在跑对齐条件）：run1 文件 14/14 PASS（merge-rerun-r5-14-run1.log）；run2 R5-14 本体败（13.0s，merge-rerun-r5-14-run2.log）
- N4 browser：2/2 PASS（merge-rerun-n4-browser-run1/2.log）
- B4-UI browser：2/2 PASS（merge-rerun-b4-ui-run1/2.log）；且 attempt2 全量中 B4-UI 为过
- J2 browser：badapienv 两跑无效（已改名留档）；attempt3 全量中过（4.7s），不另跑

## 2. 裁定口径（按裁决与补充定案的记账）

- 基线 5{P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19}：全量中各出现一次，与基线逐项同集 ✔
- 对齐 5{W3-04、P4-T5、R5B-04、R5B-08、SG-B-21}：P4-T5、SG-B-21 对齐复证 PASS；R5B-08 全量内过；W3-04、R5B-04 本轮对齐复证仍败，但已由窄幅复跑定案（NARROW-RERUN-20261214.md，随本证据集收录：低负载同配方同命令 2/2 全过、定性负载 flake）**按已关闭记账** ✔
- browser 许可集{DS-1、Gate 1、B2G-W6}：attempt3 三件全在集内 ✔；R2 customization attempt3 过、且已由窄幅定案关闭 ✔；B4-UI 全量外集 1 件，窄幅 2/2 过＋attempt2 全量过——**随 R5-14 一并提请裁断，不自判**（见 §4）
- 未决三项（W3-04、R5B-04/08、R2）：按补充定案全部关闭，不再挂未决 ✔
- 迁移计数：合并树 stackup 读回 117 条，本批 0 迁移 ✔

## 3. harness 坑落记（补充任务②）
- sbhyg-stackup.sh 内置 POSTGRES_PASSWORD 与 sbhyg-env.sh 口令不一致（自建容器路径首次暴露）：本合流新建 sbhygm-pg 时 migrate 报 postgres 密码认证失败，哈希比对确诊（env 侧未动、stackup 字面量被平移替换误伤且与 env 本就不一致，原 sbhyg 容器已存在故从未暴露）。处置：以 env 为正本程序化同步 stackup 字面量后重建容器通过。
- 已按要求在 docs/merge-verification-harness.md 新增 Rule 3（各栈 stackup/env 口令一致性开工前核对、比哈希不打印明文），随独立 docs 提交入 main（见提交清单）。

## 4. 集合外与停手项（待主审裁断，本执行者不自判）
1. **R5-14（db）**：全量败（13.3s TimeoutError 型）；窄幅 run1 过、run2 败（同签名 13.0s）。旁证：主审 pristine 对照（裁决书在案）——未改代码的 pristine main 4a09963 同栈同 env 单跑 R5-14 同样 TimeoutError 败（13.8s），失败模式与候选侧一致，证明非本批候选引入；但主审明示该证据不构成 R5-14 本身的销账依据。本轮负载（load 8 左右、多线并行）高于窄幅定案轮（<10 且回落中）。**push  held，等裁断。**
2. **B4-UI（browser）**：attempt3 全量败（33.3s 超时型）；窄幅 2/2 过、attempt2 全量过。证据形态与已定案的负载 flake 同族，仍按集合外提请裁断。

## 5. 本轮事故与处置（如实留痕）
- browserup 的 bash do_wait 楔住（已知 harness 坑）：桩/Web 双验存活后一度误判已杀，实际其自行完成（DONE 打印、fullrun 正常推进）。
- **API 进程（stackup 所起 pid 3620790）在对齐阶段后至 browser 阶段前无日志死因地消失**（无 OOM、无崩溃栈；死亡窗口为 worker 停止～browserup 期间）。attempt1 browser 因此污染（已停跑留档）。API 按 stackup 原法重启后发生 §1 的 env 偏差（漏 TURNSTILE_SITE_KEY），attempt2 的 J2 证据无效；第二次重启带齐 fullrun 全 env 并验 /proc environ 后 attempt3 方为有效全量。API 死亡根因未定性，留记待查（建议后续合流 harness 在每阶段间加 API 存活探针）。
- fullrun 本体已随 audit＋日志快照自行收官（browser exit 143 为 attempt1 停跑所致，已在各日志头注记）。

## 6. 纪律
- 正式实例 /opt/suzubase 未碰；未部署；测试栈已按确切 PID＋cwd 验属拆净、sbhygm-pg 容器已删（拆栈读回见合流回报）；无 pkill/模式杀进程。
- push 状态：**未 push**（R5-14 集合外，按派单纪律停手）。本地提交链以分支 exceed/hygiene-merge-20261214 留存，裁断放行后可直接 ff/push。
