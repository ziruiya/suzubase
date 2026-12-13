# J2 REVIEW VERDICT — 2026-12-13（独立主审，G5）

- 候选：exceed/j2 @ cebc99b（主体 2030013＋收件箱分页增量 4910041＋证据提交），基准 main@f657b7c。
- 简报：J2-CONSTRUCTION-BRIEF-20261213.md，关闭标准 §3.7 十三条；已裁 U-J-05、U-J2-01～07（台账 J 节）。
- 审查方式：主审亲读全部核心代码（public-forms.ts 全 1294 行、迁移 0117、feature-gates／records／worker／main／openapi／schema 差分、docs/public-forms.md）、亲读全部证据日志原文、在独立 worktree（/tmp/j2rev-wt @ cebc99b）自建栈（sbj2r：独立 PG／API）自跑 db 定向 8/8 与 browser 定向 1/1，并自备 preview 态探针实测门语义四组合。施工方自验只作线索，未作判据。
- 状态确认：未合 main（main 仍 f657b7c）、未 push（无远端 j2 分支）、未部署；主审自建栈从空库 migrate 实数 117 条；正式实例未碰。

## 结论：PASS_WITH_FILING

无 P0／P1／P2。新登记 P3 三件（J2-P3-1／2／3），均不阻断合流。承继 filing 一件（B2B-P3-4 不销项）。**可合 main**，合流条件见文末。

## §3.7 关闭标准逐条判定

1. **三层闸负例 — 合。** 定向 t1：工厂态 deferred 时管理面（settings／表单列表）全 404；层 1 关→建表单 403；层 1 开而层 2 名单空→仍 403。t2：表单 enabled=false 时公开 GET／POST 均 403＋泛化 code `not_accepting`。公开路径在 loadPublicForm 内逐层复核（gate 须 available、租户 enabled、应用在名单、应用未删未归档），任一不合一律 404，不泄露层位。preview 态行为经主审探针亲测（见偏离⑥）。
2. **表单 CRUD 与 token 再生成 — 合。** t2：再生成后旧 token 立即 404、新 token 200；软删后公开路径 404；管理面 CRUD 与审计（created／updated／deleted／token_regenerated）齐备。
3. **字段子集强制 — 合。** validateLayout 拒绝排除型字段：isRecordInput 排除 lookup／related／calculation／autoNumber／layout，另加 formula 字段与目录型（user／organization／group）排除——简报 §3.3 清单逐类覆盖（レコード番号・作成者等为系统元字段、非可选字段型，结构性不可选；カテゴリー非字段型）。t1 实测 user 选择字段与未知 fieldId 均 400。公开 GET 只返回被选字段（t2 deepEqual 断言）；POST 含未选字段→400 且不落行（t3）。
4. **Turnstile fail-closed — 合。** t3：无 token／伪 token 均 403 且 submissions 行数不增；测试 secret 下真 token→201、落 pending、data 逐字一致、records 表 0 行（隔离亲证）。verifyTurnstile 本体主审亲读：无 secret／无 token／HTTP 非 200／超时异常一律 false，无降级路径。投稿与附件上传两端点均在进入业务逻辑前强制。
5. **限流与制限 — 合。** t4：达 max_submissions→泛化 403 not_accepting；期间外（未来 startsAt）→GET／POST 均泛化 403；(form×IP) 第 11 件→429。三维限流数值与裁定 U-J2-02 逐值一致（10／60／30 每 10 分钟，代码亲核）；form 全局与 IP 全局两维代码在位（定向只测 form×IP 一维，余两维按同实现亲读成立）。上限计数口径＝status≠discarded（代码亲核）。限流拒否入审计（节流 60 秒一条，result='rate_limited'）。
6. **附件链 — 合。** t5：类型外／超应用 attachment_max_bytes／非附件字段→400；未知 file id→400；他人 form 的 file id 冒用→400（绑定表归属校验）；子表附件经子字段 id 暂存、经表字段 id 上传→400。approve 后文件挂新记录且经授权路径可下载（字节比对一致），子表文件落 record_table_rows。t6：discard 后文件实体 DELETED＋purged_at＋实体字节不存在（ATTACHMENT_DIRECTORY 路径亲断）。
7. **审核权限 — 合。** t5：无作成 grant 成员对列表／详情／approve／discard 全 403（偏离⑤）；有 grant 者 approve→恰 1 条记录，record_events 实测 source='import'、actor＝审核者；投稿置 imported＋imported_record_id 回填；重复 approve→409 且记录数不增。approve 走 persistCreate 共享核（见「实现路径注记」）。
8. **导入时 schema 漂移 — 合。** t6：投稿后新增必填字段并发布→approve 422（code import_validation_failed）、投稿保持 pending、零终态写入；其后 discard 可继续处置。
9. **弃却留痕 — 合。** t6：discard 后 data={}、附件实体削除、元数据行与 discard_reason、审计（detail 含 reasonProvided 与 fieldCount、不含字段值）仍在；discarded 投稿 approve→409。
10. **审计完全性 — 合。** 9 个 action 全覆盖且均有实证：settings.updated／created（t1）、updated／token_regenerated／deleted（t2）、submission.received（t3）、imported（t5）、discarded（t6）、expired（t7）。received detail 含来源 IP、不含字段值明文——t3 以标记值 ZXQW-SECRET-VALUE 双向断言（审计与通知均不含、IP 在内），主审亲读测试与实现（detail 只写 form id／submission id／ip／fieldCount）成立。匿名 actor＝SYSTEM_PRINCIPAL_ID，不伪造用户。
11. **通知 — 合（偏好项记 J2-P3-3）。** t3：投稿后管理员通知中心出现 ruleKey='public_form:submission' 条目，标题含表单名、全量序列化不含字段值。接收者＝租户管理员＋应用管理者（manage scope），dedupKey 按投稿×用户防重。「偏好关闭者不投递」由 worker 对全部通知统一执行的偏好闸结构性继承（notification-worker 亲读），无 J2 专属定向断言，记入 J2-P3-3 的覆盖补强项，不阻断本条。
12. **回归 — 合。** db 全量（2030013，db-full.log 亲读）：903 测、fail 11＝基线 5 {P3-C, P3-D, R6C-C1, R6C-C3, SG-A-19}＋对齐 5 {W3-04, P4-T5, R5B-04, R5B-08, SG-B-21}＋j2 文件整文件失败 1 件——该件系施工方自家 Turnstile 桩（18777）残留监听致 EADDRINUSE（日志内错误原文亲核、文件级失败未跑任何用例），属编排污染非代码缺陷，申报如实；清理后在增量候选 4910041 重跑 8/8（rerun-j2-db.log），主审自跑亦 8/8。对齐 5 按第 4 批合并树配方（空库＋默认附件根＋worker 在跑）在 4910041 复证全过（rerun-align2-*.log 亲读：W3-04 5/5、P4-T5 2/2、R5B 文件 8/8 含 04/08、SG-B-21 24/24；首轮未齐配方的失败日志 rerun-align-*.log 一并留档，与 EFFICIENCY-LOG 叙述一致）。browser 全量 60 测 fail 恰 {DS-1, Gate 1, B2G-W6}，J2 browser 在全量内通过、增量重跑 1/1（rerun-j2-browser.log）、主审自跑 1/1。迁移 116→117（主审栈实数）、migration.test.cjs 清单同步加入 4 张新表（差分亲核）。audit-integrity 样本 25 唯一 FAIL＝history-vs-revision（正式人口 17 件 problem、seed 固定）——与 B2B-P3-4 同签名，本批不销项，处理正确。
13. **docs — 合。** docs/public-forms.md 落盘：三层闸操作手順、隔离区语义（approve／discard／过期）、与官方形态差異表（直存 vs 隔离区、制限自家口径出处 U-J2-02、附件／返信／保留期逐项）齐备，与实现一致。

## 六处偏离逐项裁断

1. **files.uploadedBy FK 改指 users — 成立（受领）。** 系统主体是 users 行（principal_type='system'，迁移 0072 植入）而非 tenant_members 行，旧 FK 对匿名上传结构性不可成立；全体成员皆为 users 行，故存量行全数继续有效。迁移 0117 改指＋空库全量迁移＋全套件通过亲证。附带项：schema.ts 未同步（J2-P3-1）。
2. **简报外第 4 表 public_form_file_bindings — 成立。** 简报 §3.5.4 冻结了来源校验要求（文件须属本表单发出且未消费），§3.3 的 pending 文件模型需要消费账本承载「归属 form／消费状态／24 小时过期」三项状态——绑定表是该冻结语义的最小实现机制，未新增任何对外语义或面；过期未消费文件的保留清理亦由其 expiresAt 驱动（t7 实证）。
3. **投稿 data 以 fieldId 为键 — 成立。** 简报 §3.3 的操作性不变量是「与 record data 同形」：本代码基的 record data 全程以 fieldId 为键（RecordData、FormLayout、persistCreate），'code' 只是字段创建时标签、从不参与记录寻址。以 fieldId 为键才使 approve 能把 data 原样送入 persistCreate；公开定义面返回的 fieldId 亦是平台布局体系自身的标识。此处以「同形」不变量优先于简报的字面词。
4. **通知 ruleKey 直插而非 NotificationService 新 kind — 成立。** 本代码基的通知体系没有可扩展的 kind 注册表：通知行以 ruleKey 为键，记录事件走 planner、系统事件直插（automation／people 先例在位）。本实现 sourceType='SYSTEM'＋ruleKey 'public_form:submission'＋payload.kind 'public_form_submission'，与简报 §3.4「走 NotificationService 直插新 kind（planner 是记录事件驱动、不硬套）」的原意一致；投递与偏好沿用既有 worker（标准 11 亲核成立）。
5. **审核面 NotFound 转 403 — 成立。** 简报 §3.4 与关闭标准 7 把审核面拒否冻结为 403（「无作成 grant 的成员连列表都不可见，403」），平台 writable() 的 NotFound 是通用惯例、批内冻结口径优先。实现只转换 grant 判定处的 NotFound；grant 通过后投稿不存在仍答 404（loadSubmission 在 grant 之后、按 appId 限定），不掩盖真实不存在。
6. **FeatureGate preview 态按 N1-17 平台语义 — 成立，定版口径以 N1-17 为准。** 关闭标准 1 字面「gate 非 available 时全部端点 404」须按平台状态模型读：N1-17 冻结三态语义（available 全员可用／preview 仅租户管理员／deferred 无人可用），J3 审已按同一读法受领其标准类同款条文。实现与之逐项一致——管理面走 isUsable（preview 管理员可用）、公开面 loadPublicForm 要求 effectiveState 恰为 'available'（preview 下匿名仍 404）。主审探针亲测四组合：preview→管理员 settings 200／公开 GET 404；available→公开 200；deferred→管理员与公开均 404。**定版：凡关闭标准写「非 available 不可见」，一律按 N1-17 状态模型对调用者判定，不作「preview≡deferred」解。**

## 实现路径注记（非缺陷，不立项）

approve 未调 RecordService.create 而直调其共享核 persistCreate（source='import'＋prevalidatedFileIds）：create() 把 source 写死 'api' 且不接受预校验文件集，无法表达本批形态；grant 由同一 writable('create') 取得（经偏离⑤的 403 转换），persistCreate 内的字段校验／ACL／record_events／附件 reconcile 与 create 路径完全同核——满足简报「以审核者 context 走同一 create 路径、source='import'、不许旁路直插 records」的实质，docs 表述「through RecordService」按此读。

## 新登记 P3（filing）

- **J2-P3-1（schema 同步）**：迁移 0117 已把 DB 约束 files.uploaded_by 改指 users，但 schema 正本 packages/db/src/schema.ts 的 files 表 FK 仍声明 tenantMembers——正本与 DB 不一致，后续按 schema 生成迁移会把改指翻回并打断匿名上传。关闭条件：卫生/schema 同步批把 schema.ts 该 FK 改指 users 并全仓核对 0117 其余约束无同类分歧；不阻断本批合流（运行时真值在 DB 约束、空库迁移与全套件已过）。
- **J2-P3-2（记录类）**：EFFICIENCY-LOG「Full run on 2030013: db 781 pass」与正本日志 db-full.log（903 测／892 pass／11 fail）对不上（差 111，无出处）。实质构成（基线 5＋对齐 5＋污染 1）经主审亲读原日志成立，仅数字表记误。关闭条件：订正 EFFICIENCY-LOG 该行数字或注明计数口径，后续包不再发。
- **J2-P3-3（测试覆盖）**：三处定向负例/断言未入套件——①preview 态公开面 404（主审探针已一次性亲证、无套件用例）；②表单建成后 gate 退回 deferred 的公开面 404；③通知偏好关闭者不投递的 J2 断言。关闭条件：后续卫生/测试批补三件套件用例（③若平台偏好 harness 不支持定向断言，以 worker 通用偏好闸的既有覆盖引用结案亦可）。

## 承继 filing

- **B2B-P3-4 不销项 — 处理正确。** audit-integrity check1 同签名（样本 25、正式人口 17 problem、staged 30 除外），其余 7 检查全 PASS（audit-integrity.log 亲读）。J2 未触记录履歴・審計整合代码，本批不背账。

## 主审自跑记录

- 独立 worktree /tmp/j2rev-wt @ cebc99b、sbj2r 栈（PG 15462／API 3040）从空库起栈：migrate 117 条、API health ok。
- 定向 db 8/8 全过（layers／public surface／submissions／limits／attachments／drift+discard／retention／pagination 逐件）；browser 定向 1/1（匿名投稿→收件箱→审核导入全链，vite 5193＋主审自备 accept-all 桩）。
- preview 探针（主审自备脚本，support.cjs 驱动）：preview/admin 200、preview/public 404、available/public 200、deferred/全 404，四组合全中。
- 评审栈已撤收（进程按 pid＋cwd 验明 kill、sbj2r-pg 删除、worktree 移除、端口 3040/5193/18777/15462 全空）；主工作树（exceed/j2）无干渉。

## 合流条件（第 4 批口径）

可合 main。合流轮在 main 上复跑 db 全量：失败集合 ⊆ 基线 5＋对齐 5、且对齐 5 件附单跑 PASS；browser 失败 ⊆ {DS-1, Gate 1, B2G-W6}。超出此集合的新增失败出现则本裁决自动回开。
