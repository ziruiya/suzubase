# REVIEW-VERDICT — 第 4 批（X-C1／X-C2）第 1 审裁决（2026-12-13）

- 项目：SUZUBASE-BATCH4-REVIEW-20261213
- 候选：exceed/batch4 @ be7a7b4（功能提交 487cf46＋证据提交 be7a7b4）；基准 main@ab91ae9；新迁移 0116
- 审查者：主会话派出的独立主审（与施工方分离）；本裁决以主审亲核地面真值为准，施工方自查与日志仅作线索
- **结论：FAIL（返工）** —— 候选自有新代码内 2 件 P2（GF-11 注册、B4-P2-2 Web／API 字段错位）＋1 件 P3 随批必修（迁移清单）。冻结形态本体（后端合同、门、隐私边界、停用、通知）经主审亲跑与亲读全部成立；返工范围窄，返工后走差分快审。
- 候选**不可合 main**（返工＋快审通过后另行放行）。

---

## 一、主审亲跑与亲读清单

亲跑（UMIDORI 既有副本内按本线脚本自起栈，候选 be7a7b4，跑完已拆栈、四端口读回全空、正式实例 /opt/suzubase 未碰）：
- stackup 从零：构建成功、迁移 **116 条**全应用、API health ok。
- 定向 **batch4-people-messages.test.cjs：7/7 PASS**（B4-01～B4-07 主审自跑全过）。
- gate1-openapi.test.cjs：**FAIL 主审复现**（GF-11，见 §三-1）；活体 /docs-json 亲查：GET /people/files/{fileId} 的 200 schema＝`{}`（空），且 content 挂在 application/json 而非 octet-stream。
- migration.test.cjs：**FAIL 主审复现**，差异恰为 +11 张 people_* 表、零缺失（见 §三-2）。
- 活体载荷亲验：POST /people/posts 后 GET 页面，post 键集＝{authorId, authorName, body, comments, createdAt, id, likeCount, **likedByMe**, mentions}——**无 liked、无 mine**；message 键集＝{attachments, body, createdAt, id, senderId}——**无 mine**（B4-P2-2 的地面真值）。

亲读代码：people.ts 全文（930 行）、0116 迁移全文、feature-gates／notifications／storage／main 差分、openapi.ts people 注册段、people.tsx 全文、notification-center／main.tsx 差分、batch4 db 定向测试全文、browser 冒烟全文；全仓 grep 坐实 peopleMessages／peoplePosts 仅被 people.ts 与 schema／index 引用（无第二消费者）。

日志核读：db-full（868／855／13）、browser-full（59／55／4）、audit-integrity（7 PASS）、全部 rerun／rerun2／rerun3 日志逐份读毕（见 §四）。

## 二、冻结形态关闭对照（逐项亲核）

| # | 冻结项 | 判定 | 亲核依据 |
|---|---|---|---|
| 1 | 投稿无编辑 | ✅ | 路由表无 PUT／PATCH posts/{id}；B4-02 活体 PUT／PATCH 均 404（主审自跑通过） |
| 2 | 投稿无可见范围 | ✅ | postInput 无可见性字段；宛先＝@提及仅落 people_post_mentions＋通知，非访问控制 |
| 3 | 关注自由无承认制 | ✅ | setFollow 即时生效、无 pending 态；自关注 400；B4-03 自跑通过 |
| 4 | 点赞可取消＋点赞者名单可见 | ⚠️ API ✅／**Web ❌** | API：B4-02 切换与名单自跑通过；Web：见 B4-P2-2（UI 取消不可达） |
| 5 | 私信单侧删除 | ✅ | people_message_hides 时间界单侧隐藏、对方全保留、新消息越界可见；B4-05 自跑通过 |
| 6 | 管理员无私信正文读取面 | ✅ | 代码级：people* 表仅 people.ts 消费；线程端点仅参与者对可达；管理员取到的只是自己与对方的空线程（B4-04 自跑通过）；全局检索／SIEM／租户管理面均无引用 |
| 7 | 私信附件复用既有文件基建 | ✅ | 复用 file_state 枚举、localAttachmentStorage、files.ts 的类型／签名／上限校验与暂存生命周期形态；people_files 等域表与 space 域自有表先例同型，非另起基建 |
| 8 | 着信经通知中心 dedup 直插、无第二套未读 | ✅ | sourceType 'PEOPLE'＋dedupKey＋onConflictDoNothing、emailState 'skipped'（永不发信）；未读走既有中心计数；mergeNotification 保持 RECORD 专用未动；B4-02 自跑含 SQL 直查 email_state |
| 9 | 来宾不纳入（member＋human＋未停用） | ✅ | requireMember 三重门（principalKind／memberKind='member'／disabledAt）＋memberRow 的 principalType='human'；成员索引同口径过滤 |
| 10 | 停用成员冻结 X-C 面、内容不删 | ✅ | visibleMember／livePost 双处冻结；对方保留只读会话史（canSend=false）；复活原样恢复；B4-06 自跑通过 |
| 11 | FeatureGate xc-people-messages 工厂态 available、关停保数据、再启用恢复 | ✅ | 注册表差分亲读（factoryState 'available'）；B4-07 自跑：deferred→两面 404、清覆盖→帖原样恢复；Web 顶栏入口随 availability 联动（browser 冒烟含此段） |
| 12 | 空间／线程与 workflow_comments 边界 | ✅ | 投稿评论走自有 people_comments 表；people.ts 零引用 workflow_comments；迁移仅新增 people_* 表＋notifications 约束放宽 |

## 三、须裁断三件

### 1. GF-11（GET /people/files/{fileId} 200 schema 为空）——**成立，定级 P2，本批必修**

- 主审复现：gate1-openapi 单跑 FAIL＋活体 docs-json schema＝`{}`，与施工方申报一致，施工方认缺陷属实。
- 定级理由：破坏的是基线全绿的常设门合同 GF-11（每个响应 schema 非空），且出在候选自有新注册上；本线合流过线标准＝全量零新增失败，此项不修则 db 全量永远多 1 红。端点本体功能与鉴权无恙（下载走参与者校验、实测通过），故非 P1；但属产品对外合同面（OpenAPI 文档即合同），非纯测试问题，不降 P3。
- **关闭条件**：按仓内既有先例改注册为 `download: ['application/octet-stream']` 形态（同 /apps files、space files 下载等十余处先例，由合同机械生成 binary schema），或等价的非空 binary schema；gate1-openapi 单跑 PASS＋活体 docs-json 该 op 为 octet-stream binary schema，两件留档快审。

### 2. migration 全表清单漏更新——**随批更新（本批必修），定级 P3**

- 先例核实：X-W5（b0f1f56 提交说明明记 "migration table registry +3"）与 B2-G（07ed09f 在自家施工提交内增 push_deliveries／push_subscriptions／search_tokens）均在**本批施工提交内**同步更新 migration.test.cjs 清单——随批更新是既成惯例，本批漏更属施工记账缺项。
- 迁移本体无恙：主审自起栈从零 116 条全应用成功；清单差异恰 +11 people_*、零缺失（主审复现）。
- **关闭条件**：清单按字母序补入 11 张 people_* 表，migration 单跑 PASS 留档；与 GF-11 同一返工提交即可。

### 3. X-W5 browser 失败与本候选无涉——**定性成立，另行立项（X-W5 线 P3）**

- 亲核：候选差分对 external-apps.tsx **零触碰**（diff 文件清单核实）；失败机理在 X-W5 自家文件内——verifyApp 成功后 setNotice 的「検証済み」状态行（external-apps.tsx:180 附近）与应用徽章 span 的「検証済み」（:293）在刷新后并存，其自家测试 getByText('検証済み') 无作用域定位命中 2 元素 strict-mode 失败；两次单跑均复现（rerun-xw5-browser.log）。
- **处置**：不记本批账，另立 **XW5-P3-2（建议编号，归 X-W5 线）**：关闭条件＝X-W5 线收窄该定位作用域或错开 notice 与徽章文案，browser 全量回到基线 {DS-1、Gate 1}。本批 browser 基线对账时此件按已定性外项处理。

## 四、终验数字复核

- **db 全量 868 测 13 败**：基线 5{P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19}**全在内**（主审逐名对平）；其余 8 件＝GF-11（§三-1）＋migration（§三-2）＋环境伪影 6 件，逐件定性成立：
  - P4-T5：rerun2 对齐环境（默认附件根）2/2 PASS，日志亲读；
  - SG-B-21：rerun2 整文件 24/24 PASS，日志亲读；
  - R5B-04／R5B-08：rerun3 全新 stackup 库＋对齐环境 8/8 PASS，且候选差分零触碰其代码面，日志亲读；
  - B3C W3-04：rerun2 起 worker 后整文件 5/5 PASS（无 worker 时 121s 边界超时，机理与栈设计一致），日志亲读；
  - sample-guest 文件级失败：rerun3 在 18777 释放后 6/6 PASS（与 B2G-P3-1 桩撞号同型），日志亲读。
- **browser 全量 59 测 4 败**：恰 {DS-1、Gate 1} 基线＋B2G-W6（rerun2 配测试 VAPID 后 1/1 PASS，日志亲读）＋X-W5 browser（§三-3）。B4-UI 在全量内 PASS。
- **audit-integrity 7 项 PASS**：注记处理**正确**——本轮为全新 stackup 库、check1 正式人口仅 12 条，注记明示样本量与不可比性且明示 B2B-P3-4 不销项，合简报 §6 口径；**B2B-P3-4 维持未关闭，本裁决确认不销项**。

## 五、新发现登记

### B4-P2-1（＝§三-1 GF-11）P2 · 本批必修
见 §三-1。

### B4-P2-2（主审新发现）Web／API 字段名错位：点赞取消与作者删除在 UI 不可达 P2 · 本批必修
- 地面真值：API postView 发 **likedByMe**、无 mine；messageView 发 senderId、无 mine（zod 合同与活体载荷双证，见 §一）。Web people.tsx 却消费 post.**liked**／post.**mine**／comment.**mine**／message.**mine**——运行时全为 undefined（Web 侧手写本地类型，与 API 合同无共享、无适配层）。
- 后果（冻结项在可见面落空）：①点赞钮 toggleLike 恒走 PUT，**UI 无法取消点赞**（冻结项 4 于可见面不成立）；②帖删除钮以 post.mine 为渲染条件恒不渲染，**作者删帖 UI 不可达**；③评论删除钮同理不可达；④线程内自己消息被恒标对方名（message.mine 恒假）。
- API 侧合同自洽且定向测试全过，缺陷只在 Web 消费面；browser 冒烟未覆盖 unlike／删帖／删评论三条 UI 路径，故施工侧未检出。
- **关闭条件**：两侧对齐为一种形状（建议 Web 改读 likedByMe，并以 authorId／senderId 与会话 userId 比对派生 mine；或 API 补齐字段——二选一、全仓一形状）；browser 冒烟扩覆盖 UI 取消点赞＋作者删帖＋评论作者删评论三条，快审轮 B4-UI 重跑 PASS 留档。

### B4-P3-1（＝§三-2 migration 清单）P3 · 本批必修（合流前置）
见 §三-2。

### 参考立项（不记本批账）
- XW5-P3-2（建议编号）：见 §三-3，归 X-W5 线。

## 六、附带核查（任务指定）

- **测试侧修正三件：均为测试修正，未掩盖产品问题。** ①线程页双「戻る」钮定位：people.tsx 在线程视图确有两个 xcBack 钮（页头＋线程头），测试以「含删线程钮的 span.inline」收窄作用域，断言本体不变；②いいね正则锚定 /^いいね \(0\)/：防与（1）态等文本误配，仍以点后出现「いいね (1)」为断言；③reload 重登后断言：Web 会话仅内存保持是全应用既有形态（探针已验、与门无关），loginUiShell 改以通知钮为登录落点后仍实断言门关时ピープル入口 count＝0。三件均不动产品代码。
- **起栈脚本 pkill 改造：安全。** 三处（stackup:3020、browserup:18777／5192）均改为「ss 按端口取单一 PID→读 /proc/<pid>/cwd 验属本树（18777 另许 stub cmdline）→只杀该 PID；外来持有者 ABORT 退出」；脚本内残留 pkill 仅在注释。最坏情形是拒启，不会误杀他线进程。主审自起栈时该机制实际生效（旧 API 被确切认领替换）。
- 施工方「环境伪影」各件（P4-T5／SG-B-21、R5B-04／08、W3-04、sample-guest、B2G-W6）：对齐环境单跑 PASS 证据**全部真实成立**（§四逐件日志亲读＋关键机理与差分零触碰互证）。

## 七、返工与快审口径

返工范围（仅此三件，同一返工提交）：
1. B4-P2-1：/people/files/{fileId} 改 download 注册形态；
2. B4-P2-2：Web／API 字段对齐＋browser 冒烟扩三条 UI 路径；
3. B4-P3-1：migration 清单补 11 表。

快审材料：返工差分＋gate1-openapi／migration／batch4 定向／B4-UI 四份单跑日志（抬头带时间戳与返工 hash）。快审全过后候选可合 main（合流轮在 main 上复跑 db 全量，fail 须恰为基线 5）。部署仍 NOT_AUTHORIZED，不在本裁决范围。

---
*裁决完。主审亲跑：stackup 从零 116 迁移、B4 定向 7/7、GF-11 与 migration 双复现、活体载荷键集亲验；亲读：people.ts／0116／people.tsx／定向与冒烟测试全文及全部差分与日志。*
