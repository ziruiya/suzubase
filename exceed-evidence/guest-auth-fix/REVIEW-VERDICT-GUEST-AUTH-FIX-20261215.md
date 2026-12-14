# REVIEW-VERDICT-GUEST-AUTH-FIX-20261215 — 访客权限缺口修复批独立主审裁决

- 对象：`exceed/guest-auth-fix` @ 72d3682（基线 main 1769fce）；审查包 exceed-evidence/guest-auth-fix/FIX-20261215.md
- **总裁决：PASS_WITH_FILING**（P0/P1/P2 无；P3 留档 2 件，见 §7，均不拦合流与部署）

## §1 等价路线裁断（审查清单 1）——成立

主审亲读 identity.ts / authorization.ts / sample.ts 后确认等价路线真实成立：

- 身份解析为 DB 驱动、逐请求执行（identity.ts SessionGuard）：`isSampleGuest(identity)` 以 sample_site 指定行（tenantId＋guestUserId 精确匹配）判 'sample-guest'，优先于 member_kind；JWT 不携带、不可覆盖身份类别。
- sub-gate B 为 SessionGuard 内单一代码路径，本批将其适用对象由 'guest' 扩展为 'guest'‖'sample-guest'，两类身份自此受同一默认拒绝纪律。主审逐个对控制器清单：全部接受会话认证的控制器（约 80 个、51 文件）均挂 `@UseGuards(SessionGuard)`；无 WebSocket 网关。未挂 SessionGuard 的仅四类不建立会话上下文的面——SampleController（会话签发本身，Turnstile＋限速＋perimeter 把关）、PerimeterController（forward_auth 探针，不签发任何东西）、HealthController（health）、MCP 控制器（自有 McpAuthService 机器凭据，会话 JWT 在机器入口被拒）——真实 guest 在修复前同样到不了这些面，无遗漏入口。
- 示例访客可达面即 @GuestAccessible 标记集（主审全量枚举）：其内写面均有 SamplePolicy 二道 fence——附件上传（files.ts / space-files.ts）assertNotGuest、记录评论 create assertNotGuest、记录单条 create/update 走 requireGuestTurnstile＋自由文本字段 ACL 拒绝、记录删除由服务层 SamplePolicy 拒绝（sample-guest 套件 "guest cannot delete, upload, or comment" 活体通过）；空间 createPost/patchPost 本批补 assertNotGuest（§3）。
- 翻行不可行性属实（代码实证）：authorization.ts guestBoundary 明文——guest 仅当应用位于开启 guestAccess 的空间内且持有 active guest_memberships 行时可见，「spaceless apps are invisible」；spaceAccess guest 分支同口径（canManageMetadata 恒 false）。示例应用为无空间应用，身份围栏是 seed-sample.mjs:318-323 的 user 主体 ACL 授予（主审亲读）。翻 member_kind='guest' 将使示例应用整体不可见、示例空间不可进入，直接打断演示主流程。且 isGuestCaller 以该列为键，翻行会把该用户的全部授权判定改道 guest 边界，不止守卫一层。施工方取舍正确。

## §2 服务层纵深防御（清单 2）——成立

SpacesService.createSpace 亲读：`authorization.principal()` 返回的 principalKind 取自 member 行 memberKind（authorization.ts:192），服务层对 principal.principalKind='guest' 或 context.principalKind∈{'guest','sample-guest'} 显式 403，不依赖守卫、任何调用方都拒。正例未误伤：探针普通成员建空间 201、示例管理员建空间 201（probe-matrix.log 亲读）。

## §3 控制器 SamplePolicy 对齐（清单 3）——成立

SpacesController 注入 SamplePolicy（DI 由探针栈活体运行实证已解析）；createTopic / createPost / patchPost 先行 assertNotGuest。assertNotGuest 只认示例访客身份（SamplePolicy.isGuest＝isSampleGuest，指定行匹配），真实 guest 不受影响——探针正例：真实 guest 在 guest 空间发帖仍 201、GET /spaces 200、POST /spaces 403，与修复前全数一致。与记录评论禁言口径对齐成立（comments.ts create 同为 assertNotGuest 先行）。

## §4 演示主流程保全（清单 4）——成立

GET /apps（list）与 GET /apps/:appId（get）补 @GuestAccessible：diff 仅加标注与 import，服务层 list/getPublished 本体零改动，ACL 边界未变——sample-guest 套件 "guest browses the sample app but not other tenants" 通过、探针 GET /apps 与 /apps/:id 均 200。未放宽任何写路径（两端点均为 GET）。浏览面探针 200 全数不变（portals/home、announcements、spaces、spaces/:id、帖子列表、directory、notifications、apps、apps/:id、记录列表/详情/form），记录单条提交 201/200 不变。

## §5 施工中裁决②（batch）确认（清单 5）——成立

R7 契约原文亲核：r7-guests.test.cjs SG-B-05 明定真实 guest「batch/recycle stay capability-denied」、单条 CRUD 可行。@GuestAccessible 标注对 guest 与 sample-guest 不可区分——标记 batch 将使真实 guest 的 batch create 由 403 变 201（初版实测 SG-B-05 失败与此机理一致），撤回标记是唯一不破契约的解。后果与契约一致：示例访客 batch POST/PATCH 403（探针实证），单条提交仍为其合法写面（探针 201）。裁决成立。

## §6 404→403 变化裁断（清单 6）——接受

裁断：**接受 403 口径，不须改回 404 语义。** 理由：守卫层 403 在任何资源查库之前按路由形态统一作答——对存在与不存在的空间 ID 返回完全相同（主审亲读守卫代码：sub-gate B 仅查调用方自身成员行与 handler 标记，不触目标资源），不构成存在性预言机，泄露面不比修复前的统一 404 更大（修复前 spaceAccess 对无权/不存在同抛 404，亦为统一应答，仅状态码不同）。成员主体的 404 语义未动；真实 guest 自 R7 起本就是守卫 403，本批只是使示例访客与既定 guest 口径一致。产品威胁模型下（匿名公开主体、示例租户虚构数据、API 形态本身公开）可接受。

## §7 P3 留档（不拦行）

- P3-1：本 worktree 本地 `main` ref 停在 d60008e（陈旧），候选基线以其父链 1769fce 为准无误；合流时须以远端 main 真值为准并双路读回，不得以本地 ref 为据。
- P3-2：createTopic 的 assertNotGuest 在守卫先行拒绝下属冗余纵深（handler 未标记、守卫先答 403），无害，记录在案；将来若该 handler 补标记须保留此检查。

## §8 回归证据复核（清单 7）

- probe-matrix.log 亲读：35/35 PASS，与缺口正本的修复前同矩阵对照真实（违规 201→403 三件、派生面不可达、浏览面与正例全不变、真实 guest 三件全不变）。
- 套件日志亲读：sample-guest 6/6、r7-guests 24/24（SG-B-01～B-23＋favorite 件，失败集为空）、r3-spaces 14/14、gate2-comments 2/2、identity 1/1、gate1-identity 1/1。
- tsc：主审在候选 worktree 亲跑 `tsc --noEmit`，exit 0。

## §9 放行条件

放行：--no-ff 合入 main＋push＋双路读回（远端 main 哈希＋合并树守卫行复核）；本批无迁移。部署按本线既有生产部署授权执行（本批为用户已批准的生产安全修复），**部署后须活体复核子集**：以示例访客会话复跑 POST /spaces→403、公开空间 POST posts→403、GET /apps→200、记录单条提交→201，并确认真实 guest 发帖 201 不受影响，复核结果留档后本批关闭。

主审署名：独立主审（SuzuBase 线访客权限缺口修复批复核，2026-12-15）——本裁决放行合流、push 与按既有授权的部署（附 §9 活体复核条件），不构成其他批次的批准。
