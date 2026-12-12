- 2026-12-13 00:26 JST 栈已起（sbb2g：PG 15447／API 3010；env 沿 sbn4 改名，API 端口实测 sbn4 本为 3010、与 xw5 的 3012 不撞）。改前基线 db 全量已启动（baseline-db.log），与写码并行。
- 2026-12-13 00:47 JST 三段代码全落：迁移 0114（search_tokens＋verify_search_token）／0115（push_subscriptions＋push_deliveries）；段1 审计六面＋audit-retention.ts 抽出（worker 改调用）；段2 search-tokens.ts＋identity sbg1_ 分支＋search/global 标记；段3 web-push.ts（RFC8291/VAPID）＋push-worker.ts（notifications 表下游扫描）＋push.ts＋sw.js＋偏好面板开关＋#notice= 深链；openapi 三组登记；migration.test 表清单同步。定向测试 3 db 文件＋1 browser 文件已写。等基线跑完再 build（防 dist 中途替换污染基线）。

## 2026-12-13 01:0x–02:0x JST 节点续记
- 基线全量（pristine 0f58f48，改正栈）: 852 tests / 844 pass / 8 fail = 冻结基线 5 {P3-C, P3-D, R6C-C1, R6C-C3, SG-A-19} + 3 件 {B3C W3-04, G1-09, HYG-B2D-1}。单独立重跑: G1-09 PASS (负载 flake); W3-04 两跑皆 ~122s 边界失败 (疑测试超时边界+本机负载); HYG-B2D-1 两跑皆同一断言失败 (hourly total 0≠15, 疑时刻敏感)。三件均为改动前既存、本批不修, 终验以同口径对照: 候选失败集不得超出此实测集。
- 定向三件首跑问题与修正 (均为测试侧, 产品代码仅 web-push.ts 一处 TS BodyInit 修正):
  - seg2: 租户管理员在产品语义下绕过应用 ACL (authorization.ts record scope) — 令牌跟随发行者现行 ACL 的证明改走「降格后重导」路径; sync/设置操作改用第二管理员; 停用须连带 status=inactive (0096 约束)。
  - seg1: 内嵌 PNG 字节串转写损坏致 sharp 解码失败 (thumbnail 404) — 改用标准 1x1 PNG; 包导出 run 端点实为 201。
  - seg3: 新订阅会扇出未读积压通知 — 重试段断言改以「先标已读再造新通知」限定范围 (积压扇出本身为合理语义, 审查包明示)。
  - browser: pg 须经 createRequire 自 packages/db 解析; 开中心首击可被冷启动吞掉 (重试至可见, 不 toggle); 门户摘要 widget 无偏好区时改走「通知センターを開く」; 深链页须先登录 (会话仅存页面内存, 无 storage/cookie 恢复 — 实测确认)。
- 工具纪律复发一次: 内联 heredoc python 编辑因引号再次失败 (seg2 disable 修正首试), 已改回本地脚本 scp 执行的老规矩。

## 2026-12-13 02:00–03:30 JST 终验对账 (全数落盘 exceed-evidence/b2g/)
- db 全量 (候选树): 851 tests / 841 pass / 10 fail。构成: 冻结基线 5 {P3-C, P3-D, R6C-C1, R6C-C3, SG-A-19} + 以下 5 件, 全部与本批改动无因果:
  - B2G-S3: 该轮 API 带 VAPID env 与测试内 configured:false 断言冲突 (本人 runner 环境产物); 测试已改环境无关断言, 单跑两环境皆 PASS (final-flake-reruns.log)。
  - B3C W3-04: 改动前基线轮同失败 (121–122s 边界), 既存负载敏感。
  - R5-14: 失败形态为客户端 10s TimeoutError 零断言失败; 对照实验: pristine 0f58f48 代码在同负载 (8–10) 下同失败 (r5-14-pristine-control.log) → 环境性, 非本批回归。
  - R6B-18: 单跑 PASS (r6b-18-rerun.log 末行) → 负载 flake。
  - sample-guest (整文件): EADDRINUSE 18777 — X-W5 返工栈 02:06 起常驻同号 Turnstile 桩 (support.cjs 写死端口); 隔离重跑 (桩绑 127.0.0.2 + API siteverify 同步指向) 6/6 PASS (sample-guest-isolation.log)。跨栈端口撞号已实证, 非代码问题。
  - 注: HYG-B2D-1 与 G1-09 在终验轮本轮 PASS (负载摆动实证)。
- browser 全量: 57 tests / 53 pass / 4 fail = 基线 {DS-1, Gate 1} + B2G-W6 (终验 runner 漏传 VAPID env, 组件如实显示未配置; 正确环境单跑 PASS, w6-browser-rerun.log) + N4 browser (偏好读回竞态, 单跑 PASS, n4-browser-rerun.log)。
- 机器负载背景: 终验期间 UMIDORI load 多时 10–13 (X-W5 返工栈并行), 为多件计时类失败的共同环境因子; 全部争议项均以单跑/对照/隔离三种方式之一闭环。
- 结论: 本批引入的新增失败 = 0。W6 按派单口径表述为「施工关闭、最终验证待真机门」。

## 2026-12-13 03:33–03:45 JST B2G-P2-1 返工轮（单项，主审 FAIL 差分返工）
- 改动（仅 2 文件）：apps/api/src/export.ts -- ExportService.download 的 readFile catch 去掉 app.package_export.downloaded + denied:true 误写，文件缺失只抛 NotFound 不写任何条目（授权已过后的基础设施失败，非成功非拒绝，合 docs/audit-egress.md 冻结口径）；packages/db/test/b2g-seg1-audit-egress.test.cjs -- 包下载段补两组断言：真权限拒绝（outsider 下载）仍记 result='denied'（actor=outsider）、封包后删磁盘文件再下载 → 404 且 downloaded 行数不增（先断言文件存在再删，防路径算错假过）。
- 栈：复用 sbb2g-stackup.sh 重建（PG 15447／API 3010，与 sbxw5m 合流栈 15448／3014 错开）；build + migrate-from-empty 114 条 + API health ok。worker/stub 未起（db 定向口径，同原批）。
- 定向 seg1：首跑 PASS 2/2（targeted-seg1-rework.log）；**变异判别**：git stash 仅 export.ts 还原旧代码重 build 后同套件 FAIL 于新断言（downloaded 3 !== 2，targeted-seg1-rework-mutation.log），且失败点在缺失文件断言处、denied 断言在其之前已通过（拒绝路径不回归双向得证）；恢复修复重 build 后终跑 PASS 2/2（targeted-seg1-rework-final.log）。
- 全量口径明示：db 全量**未跑** -- X-W5 合流的全量 db 套件（sbxw5m-final-db）03:41 时仍在跑（进度 R5B），按错峰纪律不并发第二套全量；本项差分快审口径以 seg1 定向齐全 + 变异判别为终验，browser 无前端面未跑。合流前如需全量，由合流轮在 main 上复跑对账时覆盖（export.ts 在影响链内）。
- 收尾：sbb2g 栈拆净（见 teardown 输出）；正式实例未碰；未合 main、未 push、未部署。

## 2026-12-13 03:56–04:31 JST B2-G 合流轮（main 80a7427 ← exceed/b2g 3629404）
- 首轮 --no-ff 合并 3 文件冲突已 abort（纪律内停手）；本轮按主线写死口径解：main.ts／openapi.ts 取双线注册并集、_journal.json 按 0113→0114→0115 顺序拼接。
- 解冲突核对（逐项 grep）：main.ts controllers 68→70——X-W5 的 ExternalConnections/ExternalApps/ExternalRecordsController 与 B2-G 的 PushController（置 SystemNotificationController 后）、SearchTokenAdminController（置 GlobalSearchAdminController 后）全在；providers 并集——ExternalDataService/ExternalAppsService 与 SearchTokenService（置 GlobalSearchService 后）全在；每个名字恰 2 次（import＋注册各一），无丢失无重复；双线 imports 自动合并无误。openapi.ts：X-W5 external-connections/external-apps 路径块全保留（10 行），B2-G /search/admin/tokens 与 sbg1_ 说明在（5 行）；重叠行 /search/global 经三方比对确认 base==HEAD（X-W5 未改）、仅 B2-G 加了 description，故取 B2-G 版，全文件该路径恰 1 条。_journal.json：115 条、idx 0..114 连续、when 严格递增、尾三条恰 0113_xw5_external_apps／0114_search_tokens／0115_web_push（0114/0115 的 when 顺延 +1ms 保单调）。migration.test.cjs 自动合并无冲突（其预期直接读 journal 条数、无写死清单）。三处均为纯追加冲突，无同函数双改，未触发停手条件。
- 合并提交：15cf892f6637a2da88e79a2afa20ad586dc39224（双亲，--no-ff）。
- main 上复跑对账（独立栈 sbb2gm：PG 15449／API 3016／web 5190，与他线错开）：空库迁移 115 条全过、API health ok。定向全 PASS：b2g-seg1 2/2、seg2 1/1、seg3 1/1、xw5 10/10、migration 1/1（日志 /root/dev/sbb2gm-targeted-*.log）。
- **裁决写死条件达成**：db 全量在 main 上实跑且实际覆盖 b2g-seg1——866 tests／861 pass／fail 恰 5＝基线 {P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19}，零新增；全量内 B2G-S1 egress audit ✔、B2G-S1 retention ✔、B2G-S2 ✔、B2G-S3 ✔；seg1/export 链无新增失败，裁决不回开。全量日志存档：exceed-evidence/b2g/merge-full-db.log（抬头带时间戳＋候选 15cf892）。
- 收尾：sbb2gm 栈拆净（API/worker 停、PG 容器删、端口全空）；正式实例 /opt/suzubase 未碰（容器保持 Exited）；未部署。
