# API 静默死亡专项 · 初回取证正本（FORENSICS-20261214）

- 日期：2026-12-14（JST）／机器：UMIDORI（100.73.177.31）／仓库基线：main `0a1ca0c`
- 范围：死因证据保全／切り分け／看门常设化。本批**不改产品代码、不合流、不部署**；正式实例 /opt/suzubase 全程未碰、保持停止。
- 证据目录：`exceed-evidence/api-silent-death/`（本文件同目录）。

## 结论（根因定案）

**三例 API「静默死亡」全部是被其他线的清理命令杀掉的，不是产品缺陷、不是内存、不是崩溃。**

杀进程的命令原文被 UMIDORI 的 tailscaled SSH 审计日志逐字记录在 journal 里（每条远程命令都会留档），与三例的死亡时刻、受害 PID 一一对上：

| 例 | 受害进程 | 死亡时刻 | 凶手命令（journal 逐字） | 执行方 |
|---|---|---|---|---|
| ① X-S7 合流轮 | pid 1366531（:3136） | 2026-12-14 08:29:16 | `kill 1310436 1359558 1366152 1366531` | 人材ERP 线（staffagency rev286 测试环境备战，端口 3161/3164/3165） |
| ② J4 返工轮 | pid 1366152（:3050） | 2026-12-14 08:29:16 | 同上（同一条命令） | 同上 |
| ③ 工具批 sbtool | pid 2180441（:3144） | 2026-12-14 12:23:57 | `pkill -f "dist/main[.]js"`（12:23:52 另有一发 `pkill -f "node dist/main.js"`，不匹配 `apps/api/` 形态、未命中本例） | J5 守卫线执行者（重启自家 :3131 API 时图省事用了全机模式杀） |

为什么「静默」：两条命令用的都是默认 SIGTERM。本产品 API 未装会打日志的关停钩子，Node 收到 SIGTERM 直接无声退出——不打错误、不打堆栈、内核不留记录，日志就是在最后一条正常输出处停住。这一签名已在本专项的牺牲栈上逐字复现（见实验节）。

纪律背景：SuzuBase 线自己的 stackup 脚本早已按 2026-12-13 裁定把模式杀换成「精确 PID＋/proc cwd 验属」（sbtool-stackup.sh 注释有明文）。三例的凶手全部是**脚本之外的临时手敲命令**——①②是另一条产品线在同一台机器上备战时，先用 `ps aux | grep -E "dist/main.js"` 把全机同名进程一网打尽再整表 kill（ERP 自家 API 同样是 Nest 的 `dist/main.js`，按名枚举根本分不清是谁的）；③是自家执行者重启 API 时随手 pkill。

## 三例时间线

### 例① X-S7 合流轮（stackup#2）
- 08:26:43 API pid 1366531 启动完成、健康（保全日志 `case1-xs7-api-log-fullrun.log`，末行即 "Nest application successfully started"——本应用无请求日志，启动后无输出属正常）。
- 08:29:16 被上述 kill 命令杀死（命令先以 `ss -ltnp | grep -E "pid=(…)"` 复核清单再 kill）。
- 对齐阶段 r7-guests 出现快速失败（落在死亡窗内）；08:47 确认 3136 无监听、判定死亡；第一轮 browser 全量证据因此作废重跑。细节见 `exceed-evidence/x-s7/MERGE-RECONCILIATION-XS7-20261214.md` §1。

### 例② J4 返工轮（首轮全量）
- 08:25 驱动启动；API pid 1366152（:3050）。其日志最后一条为 08:27:20 的一条已处理错误（执行者当时记录「ends mid handled-error」；**该 API 日志原件已被后续 stackup 覆盖，未保全——见缺口节**）。
- 08:29:16 被同一条 kill 命令杀死。此后 API 依赖测试全数 ECONNREFUSED 127.0.0.1:3050（保全：`case2-j4-rework-db-full-aborted1.log`，首个 ECONNREFUSED 在第 571 行），DB 直连测试继续通过；执行者在 831 条结果／726 失败处中止该轮。
- 08:34:49 起执行者自设的临时看门（`case2-j4-api-watch.log`）确认旧 pid 已死、当时 MemAvailable ≈ 18.4 GB；08:35:29 重启 API（pid 1412766）后全程健康、返工轮其余证据均在此进程上取得。

### 例③ 工具批 sbtool 栈
- 11:39:40 API pid 2180441 启动（:3144），db 全量期间持续服务；保全日志 `case3-sbtool-api-death1.log`（175,505 字节）末尾是一条完整的已处理错误转储，无 FATAL／uncaught／OOM 标记。
- 12:23:52 与 12:23:57，J5 守卫线执行者为重启自家 j5gr API 先后执行两发 pkill（见结论表注）；第二发 `dist/main[.]js` 匹配全机所有 SuzuBase API 命令行，sbtool API 被连带杀死。值得一提：同一执行者 12:24:32 起已改用「按端口查 PID 再精确 kill」的正确形态——说明口径本身清楚，12:23 两发属临时图快。
- 工具批在 db 全量结束后发现 API 已死（TOOLING-20261214.md §API log 注记）；12:41／12:47 两次 stackup 重启后全程健康。

证据原文：`journal-kill-evidence-20261214.txt`（三条命令＋枚举命令＋负证据，journalctl 直出摘录）。

## 假设矩阵

| 假设 | 结论 | 证据 |
|---|---|---|
| H1 宿主内存压力／内核 OOM | **排除** | 2026-12-14 全天内核日志 OOM 记录为 0（journalctl -k 检索计数 0，见 journal 证据文件）；systemd-oomd、earlyoom 均 inactive；例②看门日志 08:34 实测 MemAvailable ≈ 18.4 GB（双全量并跑时段）；实验时段基线同为 ≈ 18 GB。内核 OOM 必然留档，无档即未发生。 |
| H2 Node 未捕获异常／应用崩溃 | **排除** | 崩溃必向 stderr 打堆栈、即入日志。例①③保全日志均止于正常输出、无任何 FATAL／堆栈／错误尾；例②日志原件虽佚，但 journal 的 kill 记录已直接覆盖其死亡时刻，无需依赖日志推断。实验复现：SIGTERM 死亡日志零新增行。 |
| H3 外部信号（他线 kill） | **成立（定案）** | tailscaled SSH 审计日志逐字记录三条致死命令，时刻与受害 PID 与三例严丝合缝；致死前各有一次全机枚举（`ps aux \| grep dist/main.js`／pkill 模式本身即全机匹配）。 |
| H4 容器／端口冲突 | **排除** | 端口冲突只能让新进程绑不上端口，杀不掉在跑的监听者；三例受害者均为宿主机进程（非容器）；当日 docker 事件均为他线自家容器启停，无针对宿主 node 进程的动作。 |
| H5 systemd 会话 scope 清理 | **排除** | 受害进程均由 nohup 脱离会话、已被 init 收养且历经多次会话结束而存活；且死亡时刻与 journal 中的显式 kill 命令逐秒对齐，无需此假设。 |

附带观察：`pkill -f`／`pgrep -f` 的模式还会匹配**命令行里只是提到该字符串的无关进程**（如运维检索命令自身的 SSH 会话行）——本取证检索时亲历（pgrep 命中调查者自己的会话命令）。这是禁用模式杀的又一条理由。

## 切り分け实验（2026-12-14 22:47–22:51，牺牲栈 sbasd）

环境：本分支 worktree（main `0a1ca0c`）自建栈——PG 容器 sbasd-pg（:15499）、API :3199，taskset 0-3＋nice 限额内运行；128 条迁移实查一致。实验毕已拆净（API 按精确 PID＋cwd 验属杀、容器按名删、端口读回复空）。

| 实验 | 操作 | 结果 |
|---|---|---|
| E-SIGTERM | 对牺牲 API（pid 1242299）发默认 SIGTERM | 进程即刻消失；**日志零新增行**，末行仍是 "Nest application successfully started"——与三例签名完全一致。看门 5 秒内检出并落盘快照 `exp-death1-sigterm/`。 |
| E-PKILL | 重启 API（pid 1245417）后，从独立脚本执行例③同形命令 `pkill -f "dist/main[.]js"` | 「别家的」API 即刻死亡；**日志行数杀前杀后同为 1540，一行未增**。看门检出并落盘快照 `exp-death2-pkill/`，其 journal 指纹文件成功捕获该 pkill 的审计行片段。事前 pgrep 核实全机仅此一个 dist/main 进程在跑，无误伤。 |
| E-CONTROL（负对照） | 再启 API（pid 1249955）后，对一个 dummy sleep 进程按「精确 PID＋/proc cwd 验属」执行 kill | API 毫发无损、健康检查持续 200、看门心跳不间断——现行纪律形态本身安全，问题只在模式杀／整表杀。 |

## 看门常设化

- 工具：`api-watch.sh`（本目录内，另置一份于 UMIDORI `/root/dev/api-watch.sh`）。原型是例②执行者临时写的 sbj4-api-watch.sh（保全于 `case2-j4-api-watch-ad-hoc.sh`），本批将其通用化：参数＝pidfile／端口／API 日志／输出目录／间隔（默认 5 秒）；三路探活（pid 存活＋端口监听＋/health 200）；存活期每间隔一行心跳（时刻＋load＋MemAvailable）；**死亡即落盘现场快照**（meta、API 日志尾 300 行、node 进程表、内存／负载、监听表、近 5 分钟 journal 的 kill 指纹、dmesg 尾）。
- 验证：上述 E-SIGTERM／E-PKILL 两轮均在 ≤5 秒内检出并完整落盘（快照实物在本目录 `exp-death1-sigterm/`、`exp-death2-pkill/`）。
- 接入状态：脚本与说明已落本专项分支＋主机 /root/dev；**各线 fullrun 驱动的正式接入（stackup 时顺手拉起看门）属后续常设化派工**，本批只交付工具与验证，不动各线现行脚本。

## 对部署的含义（只建议，不执行）

1. **这不是产品缺陷，产品代码无需为此修改。** 病根是多线共用一台宿主机时的杀进程纪律失效。
2. 生产形态（/opt/suzubase，docker compose）下 API 是容器进程，宿主机上的 `node dist/main.js` 模式杀打不到它（容器进程在宿主机 ps 中的命令行形态不同）——但这只是形态侥幸，不是防护：有 docker 权限者仍可停容器。真正的防护是程序性的：**全机（所有线，含 ERP／Trader 等共居线）杀进程只许精确 PID＋/proc cwd 验属，禁用 pkill -f／killall／整表 kill**——建议主线将此升为全机通则并广播共居各线（08:29 的执行方是另一条产品线，只约束 SuzuBase 自家不够）。
3. 部署时建议给生产 API 配「退出留痕」的监管（compose restart policy／systemd 单元记录退出码与时刻），并保留一条生产健康探活看门（同 api-watch.sh 思路、快照改投告警通道），使任何未来的死亡都自带时间戳与现场，而不是靠测试失败倒推。
4. **R5-14 安静窗口单跑建议全程开 api-watch.sh**：本取证已满足「初回取证须在 R5-14 之前」的时序条件；若单跑期间 API 再死，看门指纹可当场区分「又被外杀」（环境事件、另行处置）与产品自身问题，避免误判硬门失败。

## 证据清单与缺口

已入仓（本目录）：三例保全日志（case1/case2/case3）、例②看门日志与其临时脚本、journal 命令证据、实验全套（exp-sbasd-api.log、exp-watch.log、两份死亡快照）、api-watch.sh、本正本。

如实记缺口：
- 例②的 API 日志原件未保全（被后续 stackup 覆盖写）；死亡时刻与死因靠 journal kill 记录＋中止日志＋看门日志三方互证，不依赖该日志。
- 08:29:16 kill 清单中另两名 PID（1310436、1359558）的归属事后不可考（无 pid 文件留存）；与「执行方自家先前栈进程」的解释相容，但不写成定案。
- 三例均无受害进程级的内存曲线留存（无 cgroup 记账）；H1 的排除依据是内核记录全日为零＋看门 MemAvailable 抽样＋oomd 类服务未启用三项互证。
- 例①③日志中启动后的内容无逐行墙钟时间戳（应用日志格式使然），死亡时刻以 journal 命令时刻为准、日志只作签名（止于正常输出）证据。
