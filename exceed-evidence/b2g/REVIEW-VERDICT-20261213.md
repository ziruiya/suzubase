# REVIEW-VERDICT — B2-G 施工批独立主审裁决（2026-12-13）

- 候选：exceed/b2g @ 07ed09f（基准 main @ 0f58f48；46 文件；新迁移 0114 検索令牌／0115 Web Push）
- 审查者：主会话派独立 Claude 审查者（只审不改、未合 main、未部署）
- 审查方式：审查包与全部日志完整读回＋代码本体逐文件亲读＋审查者自起栈定向自跑（seg1/seg2/seg3 全 PASS、栈上迁移计数实测 114）＋保留期测试变异判别实证；自跑后栈已拆、端口清零、/opt/suzubase 未碰。

## 总裁决：FAIL（单项返工）

三段主体全部成立、终验「新增失败 0」成立；唯段1 一处 P2 违反本批自冻的审计记账规则，须返工后差分快审，不许带此项合流。

## 缺陷清单

### B2G-P2-1（P2，段1，阻断）— 应用包下载在「文件缺失」路径误记 denied
- 位置：apps/api/src/export.ts `ExportService.download`：包文件 readFile 失败（sealed 任务的文件缺失／I/O 错误）的 catch 内写 `app.package_export.downloaded` 且 `denied: true`，随后抛 NotFoundException。
- 为何违规：本批冻结记账规则（docs/audit-egress.md 本批自写明文）——denied 只记**权限拒绝**（Forbidden／隐藏形 NotFound）；非拒绝失败（行数上限、超时、版本冲突、未封包下载等）**既非成功亦非拒绝、不写任何条目**。文件缺失发生在授权已通过（schema.access 过、任务已查得）之后，是基础设施失败而非权限拒绝；误记 denied 会让审计轨迹／SIEM 侧读到一次从未发生的权限拒绝，恰是 X-S9 外带审计要防的失真。
- 关闭标准：该路径去掉 denied 写入（保持抛 NotFound、不写任何审计条目）；定向测试补一条断言：封包后删文件再下载 → 404 且 `app.package_export.downloaded` 零行。返工后只须 seg1 定向重跑＋本项差分快审。

### B2G-P3-1（P3，跨栈 filing）— Turnstile 桩端口 18777 写死撞号
- support.cjs 写死 18777，X-W5 返工栈常驻同号桩致 sample-guest 整文件 EADDRINUSE；隔离重跑（桩绑 127.0.0.2＋API siteverify 同步指向）6/6 PASS，非本批代码问题。登记卫生待办：桩端口改 env 可配或多栈绑 127.0.0.2 成惯例，不在本批返工范围。

### B2G-P3-2（P3，证据卫生）— R6B-18 单跑日志首试失败未注记
- r6b-18-rerun.log 内含首试 ✖（47.7s）后才 ✔（33.6s）；EFFICIENCY-LOG「单跑 PASS（末行）」字面属实，但日志应注记尝试次数。R6B-18 本体按负载 flake 受领（见终验对账），此项仅证据形式 filing。

### B2G-P3-3（P3，覆盖缺口）— 段1 两条路径未被定向测试行使
- 包导出 `.failed` 结果与包下载的权限拒绝（denied）两条路径代码亲读无误，但 seg1 定向测试未行使（create 的 denied 已行使）。下次触碰 export.ts 的批次顺手补，不阻断。

### B2G-P3-4（P3，观察 filing）— 订阅端点同租户内静默转移
- push.ts subscribe 的 onConflictDoUpdate：同租户另一成员在同一浏览器订阅同一 endpoint 时，订阅行 user_id 静默转移给新订阅者（代码注释已明示、语义可辩护——端点属浏览器不属人）。登记观察：原持有者无任何信号即失去该端点投递；若日后出现多成员共用浏览器投诉，先查此处。不阻断。

## 段1 X-S9 差异①② — 除 B2G-P2-1 外全部成立

- 六面外带审计全落、命名与 docs/audit-egress.md 逐项一致：record.csv.exported（组装完成后写、detail rows/attachments/bundle）／record.file.downloaded（file 与缩略图同 action、variant 区分，缓存命中与生成两路均写）／record.deleted／record.restored（仅控制器单件路径 egressAudit=true；批量删除走 admin-collab 既有任务级 app.bulk_delete.*、不扇出——调用点逐一亲核）／record.history.exported／app.package_export.created・completed・failed（任务级、completed/failed 以 jobContext 记为请求成员、封包／失败事务内写）。
- 拒绝面：同 action＋detail.result='denied'，触发面逐路亲核——CSV／history／包 create・download 为 Forbidden＋NotFound 双类；file 下载面 readAuthorized 的权限拒绝本就只有隐藏形 NotFound（findAuthorizedFile 抛「无权限」NotFound），仅捕 NotFound 与实现一致；records 的 revision Conflict 明确不记（测试断言在位）。唯一例外即 B2G-P2-1。
- 与 record_events 分工：docs/audit-egress.md 明文（record_events 记内容史、租户审计记外带行为本身），historyExport 代码注释同口径，一致。
- **.downloaded 补强裁断：可受领补强，非越界扩围。** 冻结口径的任务级记账本含「发起＋完成/失败（及实际下载）」；实际下载才是数据真正离开边界的时刻，正属差异①「外带」定义内；且保持任务级、不按包内文件扇出，与主线裁定字面及精神均合。受领。
- 差异②：pruneAuditRetention 抽出至 audit-retention.ts、worker 改调用（旧内联 180/365 已删净）；两常量同改 1095。判别性由审查者变异实证：dist 常量 AUDIT 改回 365 → 保留测试 FAIL；LOGIN 改回 180 → FAIL；还原 → PASS。200/400/1200 天三行构造对两表同判别，测试真实有效。

## 段2 N2-F1 丙案 — 成立

- 新凭据族齐全：sbg1_ 前缀（randomBytes 32 → 43 字符、与守卫正则一致）、@SearchTokenEndpoint 标记全仓仅 GET /search/global 一处、独立表 authentication.search_tokens（仅存哈希、RLS、FK 至 tenant_members）、verify_search_token（SECURITY DEFINER、逐请求查现行 DB 状态）、管理面 search/admin/tokens（发行/列表/撤销均 assertTenantAdmin＋审计 search_token.issued/revoked）、OpenAPI 三组登记。
- 封闭映射实证：sbg1_ 打 /apps、/search/admin/status、/search/admin/tokens 均 401，伪造令牌 401（定向测试在位、审查者自跑 PASS）。
- **设计决定裁断：成立。** verify 不要求发行者保持 admin、令牌权力以发行成员现行 ACL 逐请求重导——安全边界守住，理由：①令牌上下文 userId 即发行者，GlobalSearchService 按该成员现行 ACL 授权，令牌本身不带任何独立特权；②verify 硬门在位：发行成员停用（disabled_at）、非 member 种别、非 human 主体任一成立即 401，成员离租户则 FK 连接无行同样 401；③租户管理员的 app ACL 绕过是本产品授权模型里管理员的**现行** ACL 本身，非令牌授予的额外权力。实证口径真实：降格后同一令牌对他人私有应用不可见（收窄）、补授 view 后同令牌可见（放宽）、停用即 401——双向重导均被定向测试证明，非自报。
- N1-20 联动：searchExcluded 的除外在 search-indexer.ts 索引层生效（索引跳过＋扫描过滤），令牌面经同一索引天然继承；定向测试以 searchExcluded=true＋sync 后令牌结果消失实证。本批未动索引层关闭事实、未与 N1-20 本体混同关闭，口径正确。
- 残余（设计内、非缺陷）：发行者降格后令牌仍具成员级搜索力——此为丙案定案本意，且任何管理员可随时撤销并留审计。

## 段3 W6 Web Push — 施工关闭成立（最终验证待真机门）

- 迁移 0115：push_subscriptions／push_deliveries（FK 级联、唯一约束 tenant+subscription+notification、状态 CHECK、due 索引）与代码亲读一致。
- 落点覆盖性亲核（grep 全仓）：notifications 的落盘路径共 11 处——planner 合并点 mergeNotification（notification-merge.ts，csv/notification-worker/automation 三处调用）＋直插 10 处（saml-policy、automation ×4、notifications.ts system 面、spaces ×2、tenant-admin ×2）；无 raw SQL 插入、无第二张通知表。processPush 的扫描读 notifications 表本体（未读＋24h 窗×收件人订阅、ON CONFLICT DO NOTHING 幂等），覆盖由构造保证、与插入路径数无关，无漏路。
- 投递纪律：claim lease 5 分钟＋skipLocked、事务外发送、2xx=sent、404/410 删订阅（级联清投递）、其余按 webhook 共享退避至 WEBHOOK_MAX_ATTEMPTS 后 dead——代码逐行亲读成立；定向测试行使 410 清理与 500 退避后成功两路。
- 密码学成圆性：测试内接收侧为**独立实现**——自持 UA 私钥、自行解析 8188 头、独立 HKDF 链解密并断言 0x02 终记录分隔符；VAPID 验签以 createVerify＋自 JWK 独立验证（aud/exp/k 一并断言）。非自签自验同义反复，圆成立。发送侧 RFC 8291/8188 推导与 VAPID ES256（ieee-p1363）代码亲读与规范一致。
- 未配置行为：VAPID 只走 env（代码无 DB/租户配置落点）；vapidKeysFromEnv 缺键答 null → public-key 面 configured:false、worker 扫描建行但零尝试、投递留 pending——代码成立；seg3 测试的 configured 断言已改环境无关（终验轮 env 冲突的根因处置正确，见终验对账）。
- 前端：sw.js 仅 push 显示＋notificationclick 深链（无 fetch handler）；偏好面板 PushPreferences 默认关、显式点击才 requestPermission＋subscribe、退订双侧移除；/#notice= 深链在 main.tsx 于会话建立后打开通知中心。browser 测试（PushManager 以真实密钥形态替身）PASS。
- 真机门：四步取证清单（真机订阅→触发自分宛通知→设备收到推送→点开到达目标面）在施工简报 §2.1 写明、browser 测试头注指向该门、EFFICIENCY-LOG 表述守「施工关闭、最终验证待真机门」。本裁决**只判施工关闭，不判真机已验**。

## 终验对账 — 「新增失败 0」成立

- baseline-db.log 亲核：852 测 8 败＝冻结 5 {P3-C, P3-D, R6C-C1, R6C-C3, SG-A-19}＋{W3-04, G1-09, HYG-B2D-1}，与自报逐字一致。
- final-db.log 亲核：851 测 10 败＝冻结 5＋{B2G-S3, W3-04, R5-14, R6B-18, sample-guest}，逐件回日志核毕：
  - B2G-S3：失败断言原文在日志内——该轮 API 带 VAPID env 与测试内 configured:false 硬断言冲突（runner 环境产物）；测试改环境无关后双环境单跑 PASS（final-flake-reruns＋审查者自跑均 PASS）。无因果成立。
  - W3-04：改动前基线轮同败（121–122s 边界），既存负载敏感。成立。
  - R5-14：**pristine 对照真实存在**——r5-14-pristine-control.log（0f58f48 代码、同机负载 8.19/9.45/10.61、同测试同败 14.2s）；候选单跑同败、r5-search 整文件重跑亦仅此件败。环境性成立，非本批回归。
  - R6B-18：单跑末行 PASS 在位（首试失败见 B2G-P3-2）；本批未触 workflow/lease 任何代码，无因果路径。按负载 flake 受领。
  - sample-guest：18777 桩撞号实证（见 B2G-P3-1），隔离重跑 6/6 PASS 在位。
  - 测试数 852→851 的差额可算术闭合：sample-guest 整文件崩塌 −5（6 测折 1）＋本批新增 4 测＝851。
  - G1-09／HYG-B2D-1 基线败、终验轮 PASS（负载摆动），自报如实。
- final-browser.log 亲核：57 测 4 败＝基线 {DS-1, Gate 1}＋B2G-W6（终验 runner 漏传 VAPID env、组件如实显示未配置；正确环境单跑 PASS 在位）＋N4（偏好读回竞态、单跑 PASS 在位）。成立。
- B2B-P3-4：本批差分零文件触及（name-only 亲核），未销项，确认。

## 返工与复审口径

- 返工范围仅 B2G-P2-1 一处代码路径＋一条定向断言；P3 四项全部 filing、不阻断。
- 返工后交差分包（export.ts 差分＋seg1 定向重跑日志），主会话派差分快审；快审 PASS 即本批改判 PASS_WITH_FILING（三段关闭口径：段1/段2 关闭、段3 施工关闭待真机门），可合 main。部署仍 NOT_AUTHORIZED。
