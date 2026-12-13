# MERGE-RECONCILIATION-J5-20261214 — J5 第 1 波合流对账

- 执行：本线合流执行者（UMIDORI /root/dev/suzubase-j5m，独立 worktree）。
- 基线：远端 main 合流前读回 = d60008e（卫生批合流后），与任务书预期一致。
- 候选：exceed/j5 @ b6e0b37（基准旧 main 4a09963）。
- 裁决：REVIEW-VERDICT-J5W1-20261214.md = PASS_WITH_FILING；U-1 已裁环境性、合流前置解除；U-2 已由 NARROW-RERUN-20261214.md 关闭。
- 合并提交：6c86279（--no-ff，父 = d60008e + b6e0b37），零文本冲突。
- 栈：sbj5m（PG 16473 / API 3124 / Web 5198 / Graph 桩 18781 / browser 桩 18785），taskset -c 0-3 nice -n 10，全程 ATTACHMENT_DIRECTORY 未设置。正式实例 /opt/suzubase 未碰；未部署。

## 冲突与交集核验

两边 diff（对 4a09963）交集仅 2 文件，git 自动合并后逐处人工核语义（未整段取舍）：

- packages/db/src/schema.ts：改动区域完全不相交。合并树同时含——卫生侧：files.uploadedBy FK 改指 users(tenant_id,id)（J2-P3-1）、ExternalRestConfig/ExternalDbConfig 的 timeoutMs（XW5-P3-3）；J5 侧：AutomationRuleConfig.group、automationRuleVersions.groupName、connectorConnections 表全定义。四点均在合并树实读确认在位。
- apps/web/src/i18n.tsx：卫生侧仅加 xw5TimeoutMs 一键；J5 侧加 52 键。合并树 = 两边并集，同名键零碰撞（comm 核对），xw5TimeoutMs 与 J5 全部键均在位。
- _journal.json 仅 J5 侧改动（卫生批 0 迁移），无冲突。ai-providers.ts / support.cjs / audit-integrity 仅卫生侧改动，J5 未触，无交集冲突；其中 support.cjs 的 hygiene 改动为纯增量（新增 waitFor 并导出），J5 套件在其上全过（见下）。

## 复跑数字（合并树）

### db 全量（stackup#1，worker 未起，db 阶段 SITEVERIFY=18778 配方）
- 926 tests / 915 pass / 11 fail（j5merge-db-full.log）。
- 失败计数双口径分开标注：
  - 【单跑原始口径】11 件：P3-C、P3-D item4、R6C-C1、R6C-C3、SG-A-19、B3C W3-04、J2 submissions、sample-guest ×4（session/guest-browses/guest-submits/guest-cannot）。
  - 【裁定口径】基线 5 件 = P3-C、P3-D item4、R6C-C1、R6C-C3、SG-A-19（与干净 main 参照同集）；对齐件 1 件 = W3-04（worker 未起时败，对齐复证 PASS，见下）；文件级两文件共 5 件 = J2 submissions + sample-guest 4 件（db 阶段 18778 配方形态，与候选轮同型；18777 正规配方复证 PASS，见 Phase B）；**集合外断言失败 0 件**。5 + 1 + 5 = 11，与原始口径吻合。
  - 超时类注记：R5-14、R6B-18 本轮全量内均通过（不在失败清单）。R5-14 的部署前安静窗口单跑硬门不在本单范围、不因本轮通过而销，本合流不以其为前置（依既有裁定）。

### 对齐 5 件复证（stackup#2 全新 DB、worker 在跑、API+worker+测试全程 unset ATTACHMENT_DIRECTORY）
- W3-04（batch3c-performance）5/5 PASS；P4-T5 2/2 PASS；R5B（r5b-attachments，含 R5B-04/08）8/8 PASS；SG-B-21（r7-guests）24/24 PASS。四份日志 j5merge-rerun-align-*.log。对齐 5 件全部关闭。

### J5 定向套件
- 合并树单跑 7/7 PASS（j5merge-targeted-j5.log）；且在 db 全量内 J5-1..J5-7 亦全过。browser 侧 J5 套件在 browser 全量内通过。

### browser 全量
- 61 tests / 58 pass / 3 fail = {DS-1、Gate 1、B2G-W6}，恰为允许集（j5merge-browser-full.log）。

### audit-integrity（合并树活跑，--sample 25 --seed 0.20261123）
- exit 0、failures 0（j5merge-audit-integrity.log）。卫生批新增 census 子检查在列并 PASS：B2BP34-P3-1（带事件迁移记录历史不变量）与 B2BP34-P3-2（source_record_no 记录级出处）均 PASS 行在日志内。

### Phase B：j2-public-forms + sample-guest（SITEVERIFY=18777 正规配方）
- API 以 TURNSTILE_SITEVERIFY_URL=http://127.0.0.1:18777/siteverify + TURNSTILE_SITE_KEY=test-site-key 按确切 PID 重启（cwd 验属），两文件合跑 15/15 PASS（j5merge-rerun-j2sg-18777.log；j2 文件 9 件含 J2-P3-3、sample-guest 6 件）。文件级两件在合并树上以正规配方全过、正式关闭。

### 迁移计数
- journal：119 条、idx 0–118 连续、tags 与 119 个 SQL 文件逐一对应（0119_j5_connectors、0120_j5_rule_group 在位，0118 缺位为候选既有形态、journal 内部自洽，裁决 P3-6 已注记）。
- 活体读回：migrate-from-empty 后 drizzle.__drizzle_migrations 计数 = 119（sbj5m-pg 实查）。

## 过程事故（如实记）

1. 首轮 stackup 中止：Graph 桩原拟改端口 18784 与治理线 turnstile 桩（/tmp/gov-turnstile-stub.cjs）相撞，stackup 按纪律 ABORT（未动他线进程），未跑任何测试。桩一度改 18786 续跑。
2. attempt1 db 全量由执行者主动中止（约 460 件处）：J5-1..7 全数快速失败。根因 = 执行者自己的 harness 改动——j5-connectors.test.cjs 把桩地址写死 127.0.0.1:18781，桩被我改到 18786 后测试直连落空；**非产品缺陷、非合并缺陷**。处置：桩改回候选正本端口 18781，全量自 stackup 起整轮重跑（即上列数字）；attempt1 半程日志留档 j5merge-db-full-attempt1-aborted.log，不作任何结论依据。
3. browserup do_wait 楔住（已知坑）：browserup bash 等待其 vite 子进程不退出。桩（18785）与 Web（5198）双验存活后，按成法以确切 PID 杀 browserup bash 本体（pid 743805），vite/桩无恙、browser 阶段正常完成。

## 纪律

- 正式实例未碰、未部署；测试栈已拆净（sbj5m-down：API/Web/Graph 桩/browser 桩均按确切 PID+cwd/cmdline 验属击杀、sbj5m-pg 容器删除、五端口读回全空）；全程无 pkill/killall/模式杀进程。执行期间多线并行验证在途（整机 load 约 3–9），本栈端口组独立、无双全量同栈撞车。
