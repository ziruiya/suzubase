# SuzuBase 卫生批 EFFICIENCY-LOG（HYG-P3-1）

- 候选：67bddba06404378796cf917fc7f43214fb4b8a55（分支 exceed/hygiene-20261214，基线 main 4a09963）
- 时间：2026-12-14 00:2x–03:2x JST（施工＋定向＋全量＋裁定复跑）
- 环境：UMIDORI /root/dev/suzubase-hyg；PG 16491／API 3150／WEB 5197（原 5196 与他线冲突后移）／SITEVERIFY db 18780、browser 18785（原 18781 被 J5 线图桩占用后移）；全程 ATTACHMENT_DIRECTORY unset（stackup 自检留痕 config-selfcheck.log）；taskset -c 0-3 ＋ nice -n 10。
- 整机负载背景：本轮全程 load 8–25（8 核机），X-S7／X-W10／J5／J4／J1 五线同夜并行验证。多个时限敏感测试因此超时——本批的等待口径修复（waitFor 家族）正对此类 flake，但范围外测试不在本批改动面内，逐条以「候选单独复跑＋pristine main 对照」裁定，不擅自扩围。

## 终验数字

- 构建：pnpm build 全绿（两轮抓错修正后，见下）。
- db 全量：906 tests／893 pass／12 fail。失败集对账：
  - 基线 5（预期）：P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19 ✔ 全数如期出现。
  - 对齐 5：db 阶段 W3-04 失败（预期）；对齐复证（worker 在跑＋全程 unset）：P4-T5 ✔ pass、SG-B-21（r7-guests 文件 24/24）✔ pass；W3-04 仍失败（122.8s 超时型，见裁定）；R5B-04／R5B-08 仍失败（member '0' 断言前 attachment token 未达 '1'——waitFor 已套用该文件 R5B-03，R5B-04/08 的同型等待点不在本批条目 9 清单内，未动，见裁定）。
  - 文件级 2：j2-public-forms＝18777 被 X-S7 线 Turnstile 桩（/tmp/xs7-turnstile-stub.cjs，pid 2857482）占用，before() EADDRINUSE；sample-guest 同因（其桩同绑 18777，第 33 行）。两者验证记录＝targeted3 隔离副本运行（SITEVERIFY 改道 18782）：j2 全文件 ✔ pass（含新增 J2-P3-3 gate-states）、sample 面由 r7-guests 对齐复证 24/24 覆盖。
  - 集合外 5（全部裁定为环境负载 flake，证据 adjud-db.log／adjud-pristine.log）：G1-09 单独复跑 ✔ pass；R6C-A2 worker 在跑复跑 ✔ pass（177s，db 阶段 worker 未起时 300s 超时属配方内现象）；R7-K 单独复跑 ✔ pass（32.4s）；R5-14、R6B-18 单独复跑仍 TimeoutError，但 **pristine main（4a09963 原样测试文件、同栈同 env）同样 TimeoutError 失败**（13.8s／51.9s）——与候选零差异，定因为整机过载下的既有超时，非本批引入（两测试路径与本批改动无交集：search 构建、workflow lease 均未触）。
- browser 全量：60 tests／55 pass／5 fail。失败集：DS-1、Gate 1、B2G-W6（允许集 ✔）＋集合外 R2 customization、A-M02。裁定复跑（adjud-browser-r2.log）：A-M02 ✔ pass（负载 flake）；R2 customization 仍失败——断言点 r2-customization.test.cjs:373：脚本资源 PATCH 至 v2 后 10 秒轮询内 iframe dataset.resourceVersion 仍为 null。该路径（customization 资源版本传播）与本批改动无交集（本批未触 customization 运行时与资源端点）；同期同文件其余断言与 track-a-r2 六项全过。定性：疑负载下轮询窗不足（47.2s 总时长、整机 load 15–22），但本轮未取得 pristine browser 对照（成本过高），如实留记为「未裁定关闭、建议父线在负载回落后单独复跑 r2-customization 一次定案」，不冒称已证伪。
- audit-integrity 本体：**PASS**（failures 0；--sample 25 --seed 0.20261123）。本批新增两检查实测在列并 PASS：「migrated record provenance (record level)…0 missing source_record_no (B2BP34-P3-2)」「migrated records with events: history invariants…(B2BP34-P3-1)」；样本量注记：check1 抽样 25 条 formal 记录、迁移事件抽样 25、迁移来源记录全量 30 条（其中带事件 28 条）纳入新 census 子检查。
- API 日志快照（ATF-MR-P3-1 实装）：api-log-fullrun.log 3515 行已入证据目录。

## 逐项销记（12 项）

1. **W6R-P3-1 ✔**：notification-center.tsx subscribe() 改为先 `await navigator.serviceWorker.register('/sw.js')` 再取 `navigator.serviceWorker.ready` 的 registration 订阅，慢网首订不再拿未就绪 registration。
2. **B2BP34-P3-1 ✔（选代码覆盖）**：audit-integrity check2 新增 census 子检查——迁移出处且带 ≥1 事件的记录全量核：max(event.record_revision) ≤ records.revision 且事件 actor/source/time 齐全。选代码而非 docs 的理由：该不变量可机检、样本外记录亦应受约束，docs 注明边界则永久留盲区；实测 28 条带事件迁移记录 0 违规。
3. **B2BP34-P3-2 ✔**：check2 记录级 provenance 查询把 `source_record_no IS NULL` 计入 missing；实测 30 条 0 missing。安全性前置核查：records.importJobId 唯一写入点（import.ts:1580-1589）同对象写 sourceRecordNo（PkgRecord.recordNo 必填 string），不存在合法空值来源。
4. **ATF-P3-2 ✔**：ai-providers.ts 三处透传结构化错误码——AiTransportResult error 变体加 `code?`、defaultAiTransport 两路（resolver error.code／transport result.code）透传、AiCallResult 失败形带 code。消费者只读 category/message，加可选字段无破坏；定向 AI-TRS A1/A2/B 全过。
5. **J2-P3-1 ✔**：schema.ts files.uploadedBy FK 改指 [users.tenantId, users.id] 与迁移 0117 对齐＋注释。**J2-P3-2 ✔**：exceed-evidence/j2/EFFICIENCY-LOG.md 第 49 行「db 781 pass」按同批 db-full.log 9080-9083 行订正为 892 pass／903 tests／11 fail（5+5+1=11 对账一致）并加订正注。**J2-P3-3 ✔**：j2-public-forms 新增 gate-states 测试（available→deferred 公开 404→preview 公开 404 且 admin 200→回 available）；通知偏好一项引用结案——投稿通知为 public-forms.ts notifyAppManagers 的 SYSTEM 直插、emailState 出生 'skipped'，不经 worker 邮件偏好闸，偏好闸既有覆盖在 r6a-notifications.test.cjs:300（emailEnabled:false），注释写入测试文件。
6. **J3-P3-3 ✔**：新建 j3-mcp-negatives.test.cjs（自起网关 13107）三 it 全过——成员自铸 sb1_ 与 OAuth fullFlow 均 200（控制组；OAuth consent 须 view+manage 双授，仅 manage 报 400）；SQL 置 disabled_at＋status='inactive'（0096 约束两列须一致）后两者 401；来宾 REST 铸令牌 403（实测值，非台账预估的 404，已按实测断言）、直插 api_tokens 行后 MCP 401、admin 自铸对照 200。**SF-P3-1 ✔**：searchfix-search-cast-guard.test.cjs 文件头注释钉住力系计划依赖与变异证据指针（exceed-evidence/searchfix/mutation-unfixed.log）。**SF-P3-2 ✔**：不改归档日志，新建 exceed-evidence/searchfix/ERRATA-SF-P3-2.md 勘误 verify-after-fix.log 末尾计数措辞。
7. **XW5-P3-2 ✔**：external-apps.ts 抽出导出 externalFailureToHttp（映射与原 fail() 逐项一致），records.ts 以私有 mapExternalFailure 包装 previewLookup/previewRefresh；写路径未动（审查请注意此边界）。**XW5-P3-3 ✔**：timeoutMs 进 schema 类型＋zod（1000–60000）＋rest/db 客户端消费（默认 10000）＋web 两类表单输入＋i18n 键（日/中）；config JSON 入 fingerprint，改超时自动失效缓存。**B2G-P3-4 ✔（做转移语义）**：push.ts subscribe() upsert 前查同租户同 endpoint 异主行——删其 pending/sending deliveries、writeTenantAudit('push.subscription.transferred', {fromUserId, droppedDeliveries}) 后再 upsert；测试实证同 subscription id 易主、queued 归零、审计 1 条对账。**B2G-P3-3 余项 ✔**：.failed 路径实测终态为 'dead'（PushDeliveryStatus 无 'failed'）且 WEBHOOK_MAX_ATTEMPTS＝6（首试＋5 重试）——断言按实测：calls 6、status 'dead'、attempts 6、last_error 含 500、其后 attempted 0。台账旧记「5 次/failed」与代码不符，以代码为准并在此留记。
8. **N4-P3-2 ✔**：api.ts 新增共用 formatMemberTimestamp（timeZone＋memberHourCycle(profile.timeFormat)）；全仓扫齐转换 25 处裸调（siem-settings×4、governance-settings×4、tenant-admin-panels×4＋1、index-settings、password-policy、import-export×4、integrations、settings、portal、people×2、public-forms）＋workflow-runtime 两处＋spaces:655＋charts:530＋三 settings 模块的模块级 when（改签名 when(profile, value)，调用点 5/4/1 处）＋import-export JobPanel 加 profile prop。收尾 grep：web src 裸 toLocaleString() 仅剩 api.ts 注释一处。不动面（审查请核）：API 侧六处写死 h23（automation-schedule:44、field-values:81、statistics-time:15、charts:44、app-creation:171、search-projection:88）属机器语义（调度/统计口径）非成员展示；date-only 展示点（tenant-admin-panels:509、spaces 270/397/817）无时刻可言。覆盖面已写入 docs/member-locale-and-search-scope.md。
9. **等待口径同族 ✔**：support.cjs 新增导出 waitFor(description, check, {timeoutMs=60_000, intervalMs=250})（轮询至 truthy、超时抛错命名未收敛项）。套用：hygiene-rollup 加 rollupUntil（B4R-P3-1／XW5R-P3-1 同族）——**B2D-1 谓词修正**：种子小时在 JST 凌晨属已关闭的昨天，同趟 rollup 会 hourly→daily 搬走，守恒量应为 hourly+daily 总和＝15 且 minute＝0（原断言 hourly＝15 本身即时段性 flake，定向首轮 300s 超时实证、探针单 pass 820ms 搬净）；B2D-2 改 rollupUntil 比对 daily 行 JSON；B3C-1 两段 rollupUntil＋额外一 pass 后 deepEqual；r5b R5B-03 在 member '0' 断言前 waitFor admin gsearch token '1'；r5 R5-09 在 heldTx COMMIT 后 waitFor 三终态再保留原三断言全强度。定向 targeted2/3 中上述各件全过。
10. **search-performance.cjs ✔**：实文件与旧摘要不同（INSERT 无 id/revision 列、后段直插 record_search_values）；改 CTE——records INSERT … RETURNING id, data 后同语句 INSERT record_events（'created'，revision 1，actor=userId，source 'api'，changes '[]'，snapshot=data），与 B2B-P3-4 口径对齐。
11. **合流脚本类 ✔**：新建 docs/merge-verification-harness.md（Rule 1＝J2-MR-P3-1：env 前置＋stackup 后 /proc environ 配置自检；Rule 2＝ATF-MR-P3-1：全量结束 API 日志快照入证据目录；含十步 run 顺序与失败对账口径）。本批 harness 已实装两条作活样例：sbhyg-stackup.sh 的 environ 自检（config-selfcheck.log）与 fullrun 的 api-log-fullrun.log 快照。
12. **CIFIX-P3-1 ✔（只核不动）**：r7-ip-policy.test.cjs:26-56 的 rootOnlySpawn 在非 root 时经 `sudo -n env <全部子环境赋值> node …` 重放 env，含 ADMIN_DATABASE_URL 口令的值会出现在同机进程列表 argv——仅测试路径、生产无此面。现状与风险面记录于此，本批未改任何代码。

## 构建抓错记录（两轮，均已修）

- batch6 的 add_import 辅助函数多名 bug（第二个名字覆盖第一个）致 Profile import 丢失——该 helper 勿再用于多名导入。
- externalFailureToHttp 初版插入位置落在 @Injectable() 与类之间触发 TS1206，已修正为装饰器紧贴类上方。
- push.ts 初版缺 inArray/pushDeliveries/writeTenantAudit import；JobPanel 的 session 作用域问题（改 profile prop 解决）。
- harness 教训：j2 文件 before() 硬绑 18777 与 sample-guest 同——多线并行夜里端口须开工先占位核查；18781/5196 本轮亦先后被 J5 线占用，browser 阶段移 18785/5197 续跑（证据日志 header 已注明）。

## 分支命名说明

任务单写 exceed/hygiene，但该名被旧卫生批分支（728a0b3，已是 main 的 ancestor）占用，本批实际分支为 **exceed/hygiene-20261214**，候选 67bddba。未合 main、未 push、未部署。正式实例 /opt/suzubase 未碰。
