# REVIEW-VERDICT-J5W1-20261214 — J5 第 1 波（連携コネクタ框架＋Teams＋Outlook）独立主审裁决

- 审查者：主会话派独立 Claude 主审（与施工方分离）。只审不改、未合流、未部署。
- 候选：分支 exceed/j5 @ b6e0b37（基准 main 4a09963），worktree /root/dev/suzubase-j5，39 文件 +12,651/−10（申报数字经 git diff --stat 复核一致）。
- 合同：J5-CONSTRUCTION-BRIEF-20261213.md §3.5 第 1 波关闭标准（全文 181 行已读，含 §1/§2 基准）。
- 审查方式：候选全量 diff 读到末尾（connectors.ts 1,074 行全文、automation.ts/feature-gates.ts/main.ts/openapi.ts/schema.ts/journal/migration diff、定向套件 548 行全文、browser 套件、web 面板、docs）；定向套件由审查者亲手复跑；audit-integrity 由审查者亲手复跑；全量回归以 merge-db-full/merge-browser-full 日志与干净 main 参照跑批（ai-transport-fix-merge 同名日志）逐件对账＋全部 rerun 日志复核。
- 审查者复跑留档：review-rerun-j5-targeted.log、review-audit-integrity.log（本目录）。

## 结论：PASS_WITH_FILING

无 P0/P1。P2×1、P3×6（见缺陷清单）。未定项 U-1 已据 pristine 对照证据裁断为环境性（见文末追记），**合流前置条件解除**；U-2 仍为覆盖缺口登记，不影响本裁决。

## §3.5 第 1 波关闭标准逐条判定

### 框架波

**1. 连接 CRUD 仅租户管理员；凭据只回 credentialSet、原文零回读 —— PASS**
- 代码：ConnectorService.guarded() 先 Gate（不可用→404）后管理员校验（非管理员→403），全部端点（含 targets/usage）无一例外；connectionView 只暴露 credentialSet 布尔，pendingAuthEncrypted 不出 API。
- 证据：J5-1 对成员逐端点负例（POST/usage/PUT/DELETE/authorize-start/authorize-complete/revoke/teams/calendars 全数 403/404）；J5-2 断言响应序列化不含 stub-access/stub-refresh、/docs-json 不含凭据素材、落库为 gcm1. 前缀且无明文。审查者复跑 7/7 通过（见下）。

**2. 授权流全链实证；管理者同意缺失单独分类呈现 —— PASS**
- PKCE：buildAuthorizeUrl 以 code_verifier 的 SHA-256 base64url 作 S256 challenge；authorize-start 生成 state（32B）＋verifier（64B）加密落 pendingAuthEncrypted；authorize-complete 以 timingSafeEqual 校验 state、pending 15 分钟过期、错误 state 400（J5-2 负例）。
- token 保管→刷新→失効検知：J5-3(c) 短命 access token 触发刷新、死 refresh token（invalid_grant）→连接翻 expired 且 lastErrorCategory=auth_expired 可见；J5-3(d) 健康刷新路径下 stub 侧恰好 1 次 refresh_token grant。
- **申报的真缺陷修复核实属实**：EFFICIENCY-LOG 2(c)「在回滚事务内标记 expired 被一并回滚」——现行 acquireConnectorAccessToken 在无外部 tx 时于失败后以独立事务落 expired（代码实读确认），且引擎路径经 applyConnectorFailureSideEffects 在外层 run 事务二次落标（幂等同值）。行为面由 J5-3(c)（targets 路径）与 J5-6 auth_expired 例（run 路径翻 expired 断言）双路实证，审查者复跑均通过。回归面：落标为幂等 UPDATE、通知以 (runId, actionId) dedup，未见重复副作用。
- 同意缺失：redirect error 路径与 token 端点路径（AADSTS65001）均单独分类 consent_required，HTTP 422 携带 adminConsentUrl 与对方管理员指引文案，连接落 status=error＋lastErrorCategory（J5-3(a)(b) 实证），未泛化为「授权失败」。
- 注记（不降级）：expired 后再授权的显式回归用例缺位——authorize-start 对状态无限制、流程与状态无关，代码级成立，仅登记为覆盖观察（并入 P3-1 同类证据项）。

**3. 引擎执行、runs/run_actions 步単位結果、失敗分類 6 種定向証拠 —— PASS**
- 三动作经 automation 引擎执行（executeConnector 模板掩码与 NOTIFY 同规），run_actions 步単位状态与 resultRef 落盘（J5-5 断言）。
- SUCCEEDED 判定非硬编码：J5-5 断言 stub 实际收到的 Graph 请求体（投稿正文＝模板渲染结果、予定 start/end 由 durationMinutes=45 推导、メール宛先/件名）与 resultRef 前缀（teams-message:msg-／calendar-event:evt-／mail:req- 均源自 stub 响应 id / request-id 头）；同一路径在 stub 失败模式下翻 FAILED 并给相异错误码（J5-6），排除硬编码成功。
- 失敗分類：§3.2 六类（auth_expired／forbidden／rate_limited／upstream／configuration／internal）全部有定向负例并断言 run errorCode＋通知落盘（J5-6；internal 以损坏落库凭据实证）；另 usage_cap（J5-5）与 consent_required（J5-3）亦有实证，分类全集 8 类均有证据。429 的 Retry-After 被分类器收入错误文案（见 P3-3）。

**4. FeatureGate j5-connectors 三态实测 —— PASS**
- 注册表 factoryState='deferred'（feature-gates.ts 实读）；J5-1 实证：deferred 全员 404 且 availability 登记可见、preview 仅管理员、available 成员在管理员校验处 403。

**5. 管理动作审计 connector.* 全覆盖；用量月次计数与上限停止 —— PASS_WITH_FILING（见 P3-1）**
- 审计：代码五动作全写 tenant 审计（connector.connection.create/update/delete、connector.authorize、connector.revoke，源码逐一实读）；但套件断言仅覆盖 create/update/authorize 三项，delete/revoke 未断言（P3-1）。
- 用量：countConnectorStepsThisMonth 以 runs/run_actions 聚合（无新表，合 §3.2），物理列 actions_json 口径正确（EFFICIENCY-LOG 2(b) 修复点复核属实）；执行前 cap 检查，达上限以 CONNECTOR_USAGE_CAP_REACHED 失败关闭且每管理员每月恰一条 dedup 通知（J5-5 断言 steps=3/cap=3 后下一 run 失败＋通知数=1）。

### 各连接器波共通

**6. 动作逐项モック Graph 契約実証＋定向套件全过；対象列挙は授权主体可視範囲のみ —— PASS**
- 契約実証见条 3（要求/応答/エラー映射均由 stub 记录与模式切换实证）。
- 列挙：teams/channels/calendars 均以连接自身委任 token 调 /me 系端点，范围天然限于授权主体；跨租户连接列挙 404（J5-4）。规则构建器侧的目标字段为自由文本 ID 输入（列挙 picker 在连接管理面实现），无越界漏洩，picker 未绑定一点记 P3-5。

**7. 检知波次条項 —— 不适用（第 1 波纯动作向，合同 §3.4 定版），声明在此。**

**8. 回归：全量失败 ⊆ 既定基线集合、零集合外新增 —— PASS（附未定项 U-1/U-2，不代判）**
- db 全量（候选）：908 tests／894 pass／14 fail。逐件对账：
  - 与干净 main 参照跑批（901/888/13）同失败＝基线 7 件：P3-C（SAME source date adoption，AssertionError——参照亦同断言失败）、P3-D appendix-4 item 4、R6C-C1、R6C-C3、SG-A-19（参照亦失败；本树失败原因为非 root 子进程无权穿越 /root 路径致模块不可达，环境性）、j2-public-forms（文件级）、sample-guest（文件级）。
  - rerun 复证通过 5 件：B3C W3-04（align2 5/5）、HYG-B2D-1（rerun2 3/3）、migration（rerun2 1/1）、R6B-13（rerun3 仅剩 R6B-18 失败）、R7-K（rerun2 1/1）。附带：R5B-04/08 经 align2-r5b 8/8 复证、R5-01/09/10 经 rerun3-r5-search 复证（13/14，余 R5-14）。
  - R6B-18、R5-14：初判未定（U-1），后经 pristine main 对照裁断为环境性（见文末追记），不计集合外新增。
- browser 全量：61/58/3，失败 3 件（B2G-W6、DS-1、Gate 1）全在参照基线集内（参照 60/56/4，第四件 J2 browser 在候选栈通过）；新增 J5 browser 测试通过。
- audit-integrity：施工方日志 exit 0／failures 0（sample 25、seed 0.20261123）；**审查者亲手复跑 exit 0／failures 0**（review-audit-integrity.log）。注记：复跑时栈 DB 已被窄幅复跑 stackup 重建，样本构成（formal 25、staged/migration 排除 0）与施工时（排除 30/30、outbox 5106 行）不同——判定口径（failures=0）两轮一致，构成差异在此明示。
- B2B-P3-4：本批未触、未销项，合既定纪律。

## 授权流重点复核（任务书专项）

- PKCE：S256、verifier 64B 随机、仅 challenge 出网（authorize URL 断言 code_challenge_method=S256）——属实。
- refresh 轮换：blobFromToken 以新 refresh_token 优先、无新时保留旧值，刷新结果在独立事务持久化——代码属实；契约级未证部分见 P3-2。
- 失効落标：见条 2，真缺陷修复属实且双路行为实证。
- refresh 呈现的 grant 失効（invalid_grant）映射 auth_expired；token 端点不可达映射 upstream；畸形 token 响应映射 upstream——分类器代码实读一致。

## 迁移复核（0119/0120）

- 0119：connector_connections 与 drizzle schema 逐项一致（复合主键 (tenant_id,id)、service/status CHECK、RLS ENABLE＋tenant_scope policy、GRANT、tenant 索引）；0120：automation_rule_versions 加可空列 group_name，纯增量。
- journal：审查者亲手计数——entries 119 条、idx 0–118 连续、tags 与 migrations 目录 119 个 SQL 文件逐一相等、无孤儿无缺失（任务书「119 条一致性」成立）。
- 升降级：本仓迁移为单向（无 down 文件机制）；两条均为纯增量（新表＋可空列），回滚＝DROP TABLE／DROP COLUMN，不触既有表数据，安全。migration 测试 rerun 通过（rerun2-migration 1/1，日志复核）。
- 文件号 0118 缺位（tag 序列 0117→0119）：本分支 journal 内部自洽；记 P3-6 合流协调注记。

## 数字双法核对（任务书专项）

- 定向套件：施工方 targeted-final.log 称 7/7；**审查者亲手复跑 7/7 全过、exit 0**（review-rerun-j5-targeted.log，候选 b6e0b37 栈、并发 1）。两法一致。
- audit-integrity：施工方 exit 0/failures 0；审查者亲手复跑 exit 0/failures 0（样本构成差异已注记）。一致。
- diff 规模：申报 39 文件 +12,651/−10，git diff --stat 复核一致。

## 缺陷清单

- **P2-1（设计守卫缺失）**：合同 §3.2 定案「连接被シナリオ参照中不可删除（须先解除参照）」未实现——ConnectorService.remove() 无条件删除（源码实读＋全文检索无参照检查），且无对应用例。运行时失败关闭（已发布规则执行时 CONNECTOR_CONNECTION_NOT_FOUND 以 configuration 分类失败＋通知；新发布被 preflight BLOCKING），无安全/数据影响，故 P2 不升 P1；但冻结设计要求未落地，须登记处置（补守卫或经裁决改设计）后方可视为关闭。
- **P3-1（证据覆盖）**：§3.5-5「审计全覆盖断言」仅断言 3/5（create/update/authorize）；delete/revoke 的审计写入代码在位但未断言。expired 后再授权的显式用例同缺（流程状态无关、代码成立）。
- **P3-2（契约未证）**：refresh 轮换持久化无契约级证据——stub 每次发新 refresh token 但从不校验所呈 token 之值，连续第二次以轮换后 token 刷新未被测；代码路径实读正确（blobFromToken＋独立事务落盘）。
- **P3-3（证据缺口）**：429 的 Retry-After 仅被分类器写入错误文案，无断言；连接器动作无重试机制，「尊重」以呈现为限——与 §3.2 表述的对应关系须在后续波明确（重试时须按 Retry-After）。
- **P3-4（字段缺失）**：§3.2 连接定义字段「最終验证时刻」无专列，仅有通用 updatedAt（任意编辑均会推进，不能如实表示验证时刻）。
- **P3-5（UI 形态）**：规则构建器的 team/channel/calendar 为自由文本 ID 输入，未绑定主体范围列挙端点；列挙本身在管理面与 API 已实证且无漏洩，仅形态注记。
- **P3-6（合流协调）**：迁移文件号 0118 缺位；合流时须确认无姊妹分支以冲突 journal idx 占用 0118。

## 未定／未审范围声明

- **U-1（已裁断：环境性，非候选回归）**：R6B-18、R5-14 在 J5 栈 3 轮（含单测 rerun4）仅 TimeoutError 失败，干净 main 参照跑批均通过，失败时段整机 load 16–33。初判未定，后据卫生批 pristine 对照证据裁断，详见文末「追记」——合流前置解除。
- **U-2（覆盖缺口，不当已验）**：j2-public-forms、sample-guest 两 db 文件在候选栈因端口 18777 被他线孤儿桩占用而文件级中止、未补跑（两文件在干净 main 参照跑批亦为文件级失败，属基线形态，但在本候选上仍属未补跑的覆盖缺口，不得表述为已验通过）。
- **未审**：真实 M365 活体（合同活体门顺延、gate 工厂态 deferred 维持，本裁决不表述「已接入（活体）」）；Graph 订阅检知（后续波）；OneDrive/Excel/SharePoint（后续波，不在本波范围）；UMIDORI 生产栈未触、未起停任何生产容器/数据（审查全程只用 J5 测试栈，测试仅跑 J5 定向套件＋audit-integrity，并发 1）。

—— 主审裁决毕（2026-12-14）。

## 追记（2026-12-14）：U-1 裁断——R5-14／R6B-18 为环境性超时，非候选回归

裁断材料：卫生批 pristine 对照日志 exceed-evidence/hygiene/adjud-pristine.log（suzubase-hyg 树，31 行，主审亲读原文）。内容：以 pristine main 4a09963（候选的准确基准）在卫生批栈运行两件单测各一轮——R5-14 失败（13,786ms）、R6B-18 失败（51,927ms），失败形态均为单独一行 `[TimeoutError: The operation was aborted due to timeout]`，无任何断言差异。运行时刻 2026-12-13T18:08:56Z（JST 12-14 03:08），与 J5 栈失败同处整机高负载窗口。

主审 weighing（独立作出）：
- 同型性：pristine 上的失败签名与候选栈 3 轮（含单测 rerun4：R5-14 14.3–18.3s、R6B-18 63–93s）同型——纯 TimeoutError、耗时量级相当、无断言差异。
- 基准同一性：对照基准 4a09963 即候选 base，归因对照成立。
- 反面证据：两件在干净 main 参照全量跑批（ai-transport-fix-merge）中均通过——同一代码在低负载环境可过、在高负载窗口与代码版本无关地超时，图景一致。
- 因果面：J5 diff（connectors／automation 动作扩充／迁移 0119-0120／web 面）不触 R5-14 的搜索索引 final-gate 构建路径与 R6B-18 的 F4 lease 执行器任何代码，无合理因果路径；pristine 对照进一步排除栈交互归因。
- 证据限度（如实记）：该日志本体单薄——无 git hash 读回、无 env 转储、无运行时负载快照；「同栈同 env」为供方表述，实际为卫生批栈（hyg stack）而非 J5 栈本体；每件仅 n=1；且该对照证据本身的独立核验（方法与证据强度）尚在途，其结论未回。限度不推翻裁断（多源证据已拼成一致图景），但若后续独立核验推翻对照的 provenance（如基准并非 pristine），本裁断自动回落为未定、§3.5-8 判定重议。

裁断：U-1 销为环境性失败（负载驱动的墙钟超时），不计 §3.5-8 集合外新增；§3.5-8 判定维持 PASS；先前所设「合流前须以窄幅复跑结果对账」前置条件解除。U-2（j2-public-forms、sample-guest 覆盖缺口）不受影响，维持登记。
