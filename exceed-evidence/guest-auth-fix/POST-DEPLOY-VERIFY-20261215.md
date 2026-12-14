# POST-DEPLOY-VERIFY-20261215 — 访客权限缺口修复：合流＋部署＋部署后活体复核记录

- 对象：`exceed/guest-auth-fix` @ 72d3682（基线 main 1769fce）；主审裁决 PASS_WITH_FILING（REVIEW-VERDICT-GUEST-AUTH-FIX-20261215.md，§9 后置条件＝部署后活体复核子集）
- 授权：2026-12-13 用户生产部署授权＋2026-12-15 用户「现在就修这个缺口」
- 执行：2026-12-15 02:27–02:47 JST，UMIDORI /opt/suzubase（https://suzubase.suzu.life）

## 一、合流

- 合并 worktree（/root/dev/suzubase-gafm）以远端 main 真值 1769fce 为基线（裁决 P3-1：不以本地陈旧 main ref 为据），`--no-ff` 合入候选，合并提交 da695ed；裁决正本以证据提交入仓，push 后 **main＝873c658**，ls-remote 与 rev-parse 双路逐字一致。
- 合并树复核：identity.ts 守卫扩展行（'guest'‖'sample-guest'，line 589）、SpacesService.createSpace 服务层拒绝、SpacesController SamplePolicy assertNotGuest ×3（createTopic/createPost/patchPost）均在位；diff vs 基线恰为审查包 5 代码文件＋exceed-evidence/guest-auth-fix/ 证据；journal 128（本批无迁移）。
- 远端短命分支 exceed/guest-auth-fix 已删除（读回：远端仅 main 与既存 fix/ci-sudo-env）。
- 版本提交：package.json 2.2.0→2.2.1（沿 f940c3c 先例仅此一文件），**部署目标 main＝69622bb**，push＋双路读回一致。

## 二、部署

- 备份：/root/muse-backups-20261215-suzubase-guestauth/（suzubase-tree.tar.gz 代码树＋pg-dump.sql.gz＋baseline-counts.txt，SHA256SUMS 校验全 OK）。
- 部署前基线：tenants=2、users=14、apps=25、records=1207、spaces=6、files=8、drizzle_migrations=128、guest_memberships=4。
- 同步：release worktree @69622bb → rsync 至 /opt/suzubase，排除 .env／deploy.env／compose.yaml／compose.override.yaml／backups／sample-admin.env／sample-site.json。
  - **compose.override.yaml 逐字节保留**：部署前后 sha256 均为 3a937fba…e96f。
  - compose.yaml 亦未覆盖：生产版＝仓库版＋2 行生产专属 SUZUBASE_AI_GROQ_API_KEY 槽（§4 注钥形态，脱敏 diff 实证仅此差异），哈希保持 b7e83c58…686e。
- 构建：taskset -c 0-3＋nice 限额内构建，新镜像 suzubase-dev:local＝5d41fcbe，已打标 release-2.2.1（旧 release-2.2.0 与 rollback 锚点保留）。
- 起栈：五服务在位（api/mcp/postgres healthy、web/worker Up），migrate ExitCode 0；运行中 api 容器 package.json＝2.2.1。
- 基本验收：本机 /health（api、mcp）OK、web 200、公网 https://suzubase.suzu.life 200、真实账号（示例管理员）登录 200＋profile 200；部署后计数与基线逐项全等（数据零丢失）。

## 三、§9 活体复核（生产实测，示例租户内）

会话取得口径：示例访客会话以与 SampleController 相同声明（{tenantId, sessionVersion}＋subject＝访客 userId、iss/aud 同 JwtModule 配置）在主机侧等价签发——身份与 principalKind 由服务端按 DB 逐请求解析（profile 读回 sampleGuest=true 实证），与 Turnstile 签发的会话在守卫层不可区分；Turnstile 本身不在本批改动面。

示例访客（sample-guest）：
| 检查 | 结果 |
|---|---|
| GET /auth/profile | 200（sampleGuest=true） |
| POST /spaces | **403**（修复前 201） |
| POST /spaces/:id/topics（公开空间） | **403** |
| POST …/topics/:tid/posts（公开空间） | **403**（SamplePolicy 应答「サンプル環境のゲストは投稿できません」——请求穿过守卫标记面、被本批新增的控制器层 assertNotGuest 拒绝） |
| GET /apps | 200（演示浏览面保全） |
| GET /apps/:id（顧客管理） | 200 |
| POST /apps/:id/records（结构化字段のみ） | 403，止于 Turnstile 门（应答「本人確認（Turnstile）が完了していません」）——请求已穿过会话守卫与 SamplePolicy 字段 ACL，唯一剩余门为浏览器签发的人机验证令牌（服务端自动化无法取得，本批未触此门）；同代码在一次性栈以 siteverify 桩实测该腿 201（probe-matrix 35/35），生产 201 的完成留待浏览器通道实测 |

真实 guest（示例租户内以产品正规流程临时置备：管理员开 guestAccess→邀请→接受→登录）：
| 检查 | 结果 |
|---|---|
| POST …/topics/:tid/posts（guest 空间发帖） | **201（不变）** |
| POST /spaces | 403（不变） |

## 四、探针残留清理（读回为 0）

- 探针帖：API 删除（200，软删）后硬删行；探针 guest：API 摘除成员资格（200）后，依次删除 space_topic_posts／guest_memberships／guest_invitations／authentication.login_credentials／tenant_members／users 中的探针行（事务提交）；空间 guest_access 已恢复 false。
- 清理后读回：users=14、guest_memberships=4、space_topic_posts=0、探针 user/member/membership/invitation/credential/post 行全 0；全站计数与部署前基线逐项全等（tenants=2、users=14、apps=25、records=1207、spaces=6、files=8、migrations=128）。
- 注：login_events 等只追加审计行保留（探针登录的历史记录，不作功能残留删除）。

## 五、结论

合流、部署、部署后活体复核三段完成：修复在生产生效（示例访客建空间/发帖 403、浏览面 200 保全、真实 guest 发帖 201 不受影响），数据零丢失，生产特例逐字节未动。唯一留待项：示例访客记录单条提交的 201 完成腿须经浏览器取得真 Turnstile 令牌后实测（本批未改该门、同代码桩验 201 已在审查包内）。
