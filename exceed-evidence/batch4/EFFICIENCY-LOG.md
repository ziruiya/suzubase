# 第 4 批（X-C1 ピープル＋X-C2 私信）效率日志

## 接管行（2026-12-13 04:33 JST 起）
- 执行者：本任（Muse 直写）。基准：origin/main＝ab91ae9（fetch 后开分支 exceed/batch4）。
- 迁移盘点：main journal 现行 **115 条**（尾＝0115_web_push），本批新迁移自 **0116** 起顺延。
- 18777 桩盘点：开工时空闲（仅他线 PG 55477 在听，与本桩无关）；本批测试栈单栈独占 18777。
- 正本三件已全读：BATCH4-CONSTRUCTION-BRIEF、BATCH4-SEG0-EVIDENCE（§A 抽查＋§B 实测回填）、NEXT-BATCH-LEDGER 第 4 批抽查裁定＋冻结裁定两节。冻结以实测形态为准。
- 正式实例 /opt/suzubase 不碰、保持停止；不合 main、不 push、不部署。
- 定向测试三处失败全为口径/环境问题，非功能缺陷：①outsider 查 members 得自身租户列表（200）才是正确隔离，测试断言改之；②通知 open 端点实为 201；③B4-05 真因＝stackup 假绿：旧 API 进程占 3020、新进程 EADDRINUSE 未绑定、health 被旧进程应答（与 18777 桩撞号同类）。stackup 已修：起 API 前 pkill 旧进程并等端口释放。定向 7/7 通过。
- 05:45 巡查回报节点：后端（迁移0116＋people.ts＋通知/openapi/main接线）已完工，db 定向 B4-01~B4-07 全过（7/7，sbb4-b4.log）；Web（people.tsx＋main.tsx 顶栏入口/gate 联动＋notification-center PEOPLE 分流＋i18n xc* 键）已完工并 build 通过；docs/people-messages.md 已落盘；browser 冒烟 batch4-people.test.cjs 已写并在跑（vite root 404 与 pkill 误杀两个环境坑已修，见前文）。未提交属计划内：候选 commit 在终验前做。下一步：收 UI 冒烟结果→候选 commit→全量三套对账（sbb4-fullrun.sh 已备：db 全量/browser 全量/audit-integrity）→拆栈→组审查包回报。

## 终验段（第四任接管，2026-12-13 06:38 起）

### 起栈脚本 pkill 裁决与三处改动（主线授权，仅限 /root/dev/sbb4-*.sh）
规则统一：pkill 行 → 「按端口取确切 PID → 读 /proc/<pid>/cwd 验属本树 → 只杀该单个 PID；外来持有者 ABORT 退出」。
- sbb4-stackup.sh:49 原文：`pkill -f "node apps/api/dist/main.js" 2>/dev/null || true` → 新文：ss 取 :3020 监听 PID，cwd 须为 /root/dev/suzubase-xm1s 或其子路径才 kill，否则 echo ABORT 并 exit 1。
- sbb4-browserup.sh:8 原文：`pkill -f "sbb4-turnstile-stub" 2>/dev/null || true` → 新文：ss 取 :18777 PID，cwd 属本树或 cmdline 含 sbb4-turnstile-stub 才 kill，否则 ABORT。
- sbb4-browserup.sh:24 原文：`pkill -f "vite.*5192" 2>/dev/null || true` → 新文：ss 取 :5192 PID，cwd 属本树才 kill，否则 ABORT。
三支脚本 bash -n 通过；残留 pkill 字样仅在注释。fullrun 中 stackup 实测生效（旧 API 被确切认领替换、迁移 116 条、health ok）。

### browserup 尾部 do_wait 楔住（环境坑，第四任处置）
browserup 完成全部检查（web: 200、BROWSER-UP DONE 已输出）后，其 bash 停在 do_wait 等 nohup 的 vite 子进程不退出，fullrun 管道被堵。与首任 run-ui.sh 楔住 80 分钟同族。处置：按确切 PID（2819424，cmdline/cwd 双验为本栈脚本）kill 该 bash，vite 与桩被 init 收养续跑无损，fullrun 随即续行至 FULLRUN DONE。

### 全量三套（fullrun，候选 487cf46，日志 db-full/browser-full/audit-integrity※）
- db 全量：868 tests／855 pass／13 fail。基线 5{P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19}全在内；其余 8 件逐件定性见下表。
- browser 全量：59 tests／55 pass／4 fail＝基线{DS-1、Gate 1}＋B2G-W6＋X-W5 browser（定性见下）。**B4-UI 在全量内 PASS（7.6s）**。
- ※fullrun 内置 audit-integrity.log 原为 p4-fix-audit-strata 单测（1/1 PASS），已由本体实跑覆盖（见下）。

### 非基线失败逐件定性（全部留重跑日志）
| 件 | 定性 | 证据 |
|---|---|---|
| GF-11（gate1-openapi） | **候选真缺陷**：GET /people/files/{fileId} 的 200 响应 schema 为空——openapi.ts:951 注册用 reply: z.unknown()，活体 /docs-json 实测该 op 的 application/json schema keys=[]，违反 GF-11「每个响应 schema 非空」合同。参数 fileId uuid 合格、2xx 恰 1 个。 | rerun-gate1-openapi.log（单跑复现）＋活体 docs-json 摘录 |
| migration 全表清单 | **候选测试侧漏更新**：实表比 migration.test.cjs 预期清单单向多出 0116 的 11 张 people_* 表、零缺失（diff +12/-0 行含表头）。迁移本体从零 116 条实跑成功（stackup 实测）。 | rerun-migration.log |
| P4-T5 | 环境伪影（已证）：测试 helper storedJobFile 只查仓库相对 attachments/ 三处、sbb4-env 把 ATTACHMENT_DIRECTORY 重定向到 /root/dev/sbb4-attachments。对齐环境（API 与测试同用默认根）单跑 PASS。 | rerun2-p4-t5.log exit 0 |
| SG-B-21（r7-guests） | 环境伪影（已证）：测试以 CWD 相对 attachments/ 判存、同上根错位。对齐后整文件 24/24 PASS。 | rerun2-r7-guests.log exit 0 |
| R5B-04／R5B-08 | 环境伪影（已证）：同根错位＋复用旧 DB 状态累积；全新 stackup DB＋对齐环境＋worker 在位单跑 8/8 PASS。且候选 diff 零触碰 attachment-extraction/files/search-indexer/global-search/records 与该测试文件。 | rerun3-r5b-attachments.log exit 0 |
| B3C W3-04 | 环境伪影（已证）：rollup 由 worker 驱动、sbb4 栈按设计不起 worker，121s 边界超时；起 worker 后整文件 5/5 PASS。 | rerun2-batch3c-performance.log exit 0 |
| sample-guest 文件级失败 | 环境伪影（已证）：db 阶段时前任冒烟留下的桩仍占 18777、与 sample-guest 自带桩撞号（B2G-P3-1 同型）；按确切 PID 杀桩后单跑 6/6 PASS。 | rerun3-sample-guest.log exit 0 |
| B2G-W6（browser） | 环境伪影（已证）：sbb4-env 无 VAPID 键、API 答 configured:false、启用钮不渲染；给 API 配一次性测试 VAPID 键后单跑 PASS。 | rerun2-b2g-push-ui.log exit 0 |
| X-W5 browser | **既存问题、与本候选无涉**：getByText(検証済み) strict-mode 命中 2 元素——external-apps.tsx:180 验证后 setNotice(検証済み) 的 <p role=status> 与 :293 应用徽章 <span class=muted> 并存，属 X-W5 自家 UI/测试竞态；候选 diff 零触碰该文件。单跑两次均复现，留主审裁量。 | rerun-xw5-browser.log |
| Gate 1（browser，基线内） | 基线失败成立；本轮失败形态＝management.test.cjs getByLabel(確認するユーザー) strict-mode 命中 2 个 select，形态留档供主审对照。 | browser-full.log |

### audit-integrity 本体（另跑，覆盖 fullrun 的同名日志）
--sample 25、seed 0.20261123（工具内固定）：7 项全 PASS。样本量注记：本轮 DB 为 rerun3 的全新 stackup 库，check1 正式人口仅 12 条记录（抽 12、问题 0、staged 排除 0），与历轮全量后人口（25 抽样）不可直接比；**B2B-P3-4 不销项**（历轮签名源于 staged 人口命中，本轮正式人口小样本无命中，不足以关闭）。

### 拆栈读回
API／worker／vite 按确切 PID＋cwd 认领停妥（3020/5192），18777 在 sample-guest 自清后已空，sbb4-pg 按名 stop/rm；四端口 3020/18777/5192/15451 读回全空、无 sbb4 容器残留；正式实例 /opt/suzubase 全程未碰；一次性 VAPID 测试键文件已删。

## 返工段（2026-12-13，主审第 1 审 FAIL 三件必修；返工提交 9e2ff1c）

裁决正本 exceed-evidence/batch4/REVIEW-VERDICT-20261213.md。三件同一提交、范围未扩围（4 文件：openapi.ts／people.tsx／migration.test.cjs／batch4-people.test.cjs）。

### B4-P2-1（GF-11）关闭
- openapi.ts `/people/files/{fileId}` GET 注册由 `reply: z.unknown()` 改为 `download: ['application/octet-stream']`（照仓内先例 /spaces/{id}/cover、applications files 同形态）。
- gate1-openapi 单跑 PASS（rework-gate1-openapi.log）；活体 /docs-json 该 op 200 content 仅 application/octet-stream、schema={type:string, format:binary}，Content-Disposition 头在册（rework-docs-json-people-files.log）。

### B4-P2-2（Web/API 字段错位）关闭——改 Web 侧，API 合同不动
最终字段表（全仓一形状）：
| 视图 | 字段 | 来源 |
|---|---|---|
| Post | likedByMe: boolean | API postView 原样，Web 直读（toggleLike 与 aria-pressed） |
| Post | mine（派生） | post.authorId === session.profile.userId → 删帖钮渲染 |
| Comment | mine（派生） | comment.authorId === session.profile.userId → 删评论钮渲染 |
| Message | mine（派生） | message.senderId === session.profile.userId → 线程内自他标注 |
- people.tsx 本地类型删除永不下发的 liked／mine 字段，PostView 改 likedByMe；PostCard 新增 selfId 派生。API 侧 zod 合同与活体载荷零改动（主审已双证其自洽）。
- 冒烟扩覆盖三条 UI 路径：成员 UI 取消点赞（(1)→点→(0)）、评论作者 UI 删评论（postCard 作用域内定位）、作者 UI 删帖（admin 侧）。B4-UI 重跑 PASS 1/1（rework-b4-ui.log，8.4s）。

### B4-P3-1（migration 清单）关闭
- migration.test.cjs 预期清单按字母序（仓内 C 排序惯例：people_comment_mentions 先于 people_comments）补 0116 的 11 张 people_* 表；migration 单跑 PASS（rework-migration.log）；stackup 从零 116 条迁移全应用。

### 终验（差分快审口径，四份单跑＋活体留档，抬头均带时间戳与返工 hash 9e2ff1c）
- gate1-openapi 1/1 PASS；migration 1/1 PASS；batch4 db 定向 7/7 PASS（B4-01～07 不回归，rework-batch4-db.log）；B4-UI 1/1 PASS（含新覆盖三路径）。
- db 全量按裁决口径留合流轮（main 上复跑须恰基线 5）；本轮未跑。
- 环境注记：browserup 的 bash 本轮再现 do_wait 楔住（vite 已起、200 在册），按前轮既定处置以确切 PID＋cwd/cmdline 双验后单杀该 bash（pid 2968090，cwd=apps/web），vite/桩被 init 收养无损、verify 续行至 DONE。
- 拆栈：API(3020)／vite(5192)／桩(18777) 均按确切 PID＋cwd 验属本树后单杀，sbb4-pg 按名 stop/rm；四端口读回全空、无 sbb4 容器残留；正式实例 /opt/suzubase 未碰；他线（staffagency-testenv 等）进程零触碰，全程无 pkill/killall/模式杀进程。

## 合流段（2026-12-13，main 合流执行者记）

- 归档提交：exceed/batch4 @ 174de85（仅 REVIEW-VERDICT-REWORK-20261213.md，57 行）。
- 合并：main 上 --no-ff 合并 exceed/batch4，零冲突，合并提交 b7f860b；迁移 journal 核对 = 116 条（尾 0116_batch4_people_messages）。
- 首轮 fullrun 作废（环境事故，非代码问题）：sbb4-fullrun.sh 经 `| tail -3` 管道调用 stackup，管道退出码取 tail 的 0，stackup 在 pg_isready 阶段失败被掩盖；测试在无 suzubase 库、无 API 的空栈上跑出 863 测/783 败（错误分布：771 条 database does not exist、4 条 database system is starting up）。该轮 db-full.log 已备份于 /root/dev/merge-bak-db-full-broken-stack.log，未入仓。处置：按确切 PID＋cwd 验属杀掉 fullrun 残留（vite 5192／桩 18777），改直跑 stackup 全程留痕：roles-ok、fresh DB、build ok、migrate 116、API health ok。
- main 上 db 全量复跑（抬头 candidate=b7f860b）：873 测／863 过／**fail 10**。基线 5 全在内 {P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19}；基线外 5 件 {B3C W3-04、P4-T5、R5B-04、R5B-08、SG-B-21}——与候选阶段已定性并经主审受领的环境伪影清单逐件重合（W3-04 缺 worker、P4-T5／SG-B-21 的 attachments 路径与 sbb4-env 重定向错位、R5B-04／08 同错位＋状态累积；候选阶段对齐单跑 PASS 证据在本目录 rerun-*.log）。**按裁决写死条件（多一即回开），执行者未自行销账、未 push、未作证据提交，停手回报主线裁断。**
- 单文件复跑（合并后 main、同一栈）：batch4-people-messages 7/7 PASS；migration 1/1 PASS；gate1-openapi 1/1 PASS（日志 /root/dev/sbb4-merge-single-*.log）。
- 拆栈：API 按 pid 文件＋cwd 验属单杀，sbb4-pg 按名 stop/rm，3020/15451/5192/18777 读回全空；正式实例 /opt/suzubase 未碰；他线进程零触碰；全程无 pkill/killall/模式杀进程。
- 仓状态（回报时）：本地 main=b7f860b（领先 origin/main 2 提交：归档提交的合并源＋合并提交），未 push；工作树含未提交改动：本文件（合流段）与 db-full.log（合流复跑版，candidate=b7f860b）。

## 合流条件复证段（2026-12-13，主线裁断后执行；只复证、未 push、main 指针未动）

背景：合流轮 db 全量 fail 10＝基线 5＋基线外 5 件{W3-04、P4-T5、R5B-04、R5B-08、SG-B-21}，按裁决明文停手未 push。主线裁断：先在合并树 b7f860b 上按候选阶段对齐条件（reruns2/rerun3 口径：fresh stackup DB、API 去 ATTACHMENT_DIRECTORY 重定向重启、worker 在跑）逐件单跑复证，全过才谈放行；复证者不自行销账。

- **fullrun 脚本修复**：/root/dev/sbb4-fullrun.sh 首行后加 `set -o pipefail`——原 `bash stackup | tail -3 || exit 1` 管道退出码取 tail 的 0、掩盖 stackup 失败（首轮合流全量 783 败空栈事故根因）；现 stackup/browserup 两处管道均可如实传播失败。仅 /root/dev 辅助脚本，非产品代码。
- **复证结果（candidate=b7f860bf3525，日志 merge-reverify-*.log，/root/dev 有 sbb4- 前缀同名副本）**：
  - W3-04（batch3c-performance 整文件）：5/5 PASS，W3-04 本体 ✔（worker 在跑条件下 rollup exactly-once 成立）。
  - P4-T5（p4-t5-package-binding 整文件）：2/2 PASS（附件目录对齐后 sha256 绑定两件全过）。
  - SG-B-21（r7-guests 整文件）：24/24 PASS，SG-B-21 本体 ✔。
  - R5B-04／R5B-08（r5b-attachments 整文件，fresh DB）：两件本体两轮均 ✔。
  - **附带观察（不如实记即隐瞒，故明记）**：r5b 第 1 轮整文件 7/8，唯一失败为清单外 **R5B-03**（line 264 计数断言 '0'!=='1'，疑 fresh DB 上附件索引时序）；同口径同条件第 2 轮整文件 **8/8 全过**（R5B-03 ✔），两轮日志均留档（merge-reverify-r5b-attachments.log / -round2.log）。R5B-03 在合流全量轮本已通过、且第 2 轮复现不过去，按时序 flake 形态记录，最终定性留主审/主线裁断，复证者不自判。
- 纪律：全程无 pkill/killall/模式杀进程（API/worker 均按确切 PID＋cwd 验属单杀）；他线 staffagency 容器/进程零触碰（收尾读回仍 Up）；正式实例未碰；栈已拆净（sbb4-pg 按名 stop/rm，3020/5192/15451/18777 读回全空）；未 push、未动 main 指针、未提交本段（落盘待主线口径）。
