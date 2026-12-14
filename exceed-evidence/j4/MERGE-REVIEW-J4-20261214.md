# J4 合流窄幅复核裁决 — 2026-12-14

- 主审：主会话派出的独立 Claude 审查者（与合流执行者分离）。只审不改，未修改合并树、未 push、未部署。
- 对象：UMIDORI /root/dev/suzubase-j4m，分支 exceed/j4-merge-20261214 @ 73b672a（工作树干净）；远端 main 仍 521186b（主审 ls-remote 亲核，未 push 属实）。
- 对账正本：exceed-evidence/j4/MERGE-RECONCILIATION-J4-20261214.md（全文已读）。
- 先例：工具批裁决（exceed-evidence/tooling/REVIEW-VERDICT-TOOLING-20261214.md）、startedAt 修复批裁决 §7（exceed-evidence/automation-startedat/REVIEW-VERDICT-STARTEDAT-20261214.md）。

## 总裁决：PASS_WITH_FILING — 10 件集合外全件环境性销账，89494fb 亲验通过，可机械 push

## 1. 已成立部分抽核（主审亲验）

- renumber 0122–0125 四文件 md5 与 J4 源树 0118–0121 逐字一致（b752f930…／946e7be7…／72115476…／b6099781…，与对账记载前缀全合）；journal 125 条、idx 0..124 连续、末四条为 J4 四件；merge-db-full.log 三处实证「Drizzle migrations complete (125 applied in total)」。
- j4 桩 patch（fbbadc2）：与工具批已审证据 patch（j4-mail-sharing-hang-fix.patch）正文逐行同一（diff 比对为空）；合并树单跑日志 merge-rerun-j4-mail-sharing.log＝20/20、duration 72.58s 进程自退（对账记 73s，一致）。
- db 全量 966/949/17，17 败逐名构成与对账一致：基线 3（R6C-C1、R6C-C3、SG-A-19）＋对齐 5（W3-04、P4-T5、R5B-04、R5B-08、SG-B-21）＋在树产品缺陷 2（P3-C B1、P3-D item4）＋J5×7。
- 对齐 5 正典配方复证（merge-rerun2-align-*.log）：W3-04 5/5、P4-T5 2/2、R5B 8/8、SG-B-21 24/24，全 PASS。
- audit-integrity：failures 0（merge-audit-integrity.log 尾部亲读）。

## 2. 待裁 10 件逐件裁断（全件环境性销账）

| # | 件 | 败因签名（主审亲查） | 补正证据（主审亲查） | 裁断 |
|---|---|---|---|---|
| 1–7 | J5 db ×7（J5-1..7） | merge-db-full.log 中恰 7 处 ECONNREFUSED 127.0.0.1:18781，单件 2.6–37.9ms 快败；合并 diff 与 connector 路径零交集（git diff --name-only 521186b..73b672a 中 connector/graph 相关仅证据日志文件名）；sbj4m-env.sh 中 SUZUBASE_CONNECTOR_* 键 0 个、sbj4m-stackup.sh 与 sbj4m-fullrun.sh 中 18781/graph 提及 0 次——合流栈配方根本未带桩与连接器配置 | merge-rerun-j5-graphstub.log＝7/7 PASS；补正 env（sbj4m-j5env.sh）恰含七键（ALLOW_LOCAL_ENDPOINTS／ENTRA_BASE_URL／ENTRA_CLIENT_ID／ENTRA_CLIENT_SECRET／GRAPH_BASE_URL／MONTHLY_STEP_CAP／REDIRECT_URI） | 环境性销账 |
| 8 | browser J5 | merge-browser-full.log：locator.waitFor 15s 超时、等「認証を開始」文案不现——连接器未配下授权开始在服务端失败的 UI 表征，与 db 侧同因 | merge-rerun-browser-j5.log＝1/1 PASS（连接器 env＋Graph 桩在岗） | 环境性销账 |
| 9 | browser J2 | locator.waitFor 30s 超时、等 'Thanks!' 不现；sbj4m-browserup.sh 仅 18783（6 处）、无 18777，而他线合并栈 sbxw10m-browserup.sh 含 18777（5 处）——J4 线 browser 阶段缺 siteverify 桩；首轮补跑（merge-rerun-browser-j2.log）同签名再败 0/1，恰证无桩必败 | merge-rerun2-browser-j2.log＝1/1 PASS（always-success 18777 桩在岗） | 环境性销账 |
| 10 | browser M-05 T08 | page.waitForFunction 恰 10000ms 超时——测试客户端全局 10s 上限在负载下超窗的既定签名（R5-14 机制口径）；全量时段负载 3–4.4 为执行者报告，主审未独立复测负载值，但签名与补正已足定性 | merge-rerun-browser-m05.log＝6/6 PASS（整文件单跑） | 环境性销账（附 §6 回开条件同型口径：安静/低负载下同断言再败即升真缺陷） |

## 3. 与 startedAt 批回开条件的关系（明示）

startedAt 裁决 §7 的回开条件是「J5 在 Graph 桩**确认在岗**的全量运行中再败，本销账自动失效」。本件中桩确认**不在岗**（配方零接线、env 零键，主审亲查如上），不触发该条件，startedAt 销账不失效、本件销账独立成立。定性：本件非新形态，而是**同一环境缺口的第三次复发**（工具批、startedAt 批、本次合流）——缺口不在产品代码，而在每栈派生配方（env/stackup/browserup）反复漏带桩集与连接器配置。此复发事实即 §4 常设化裁断的依据。

## 4. harness 常设化裁断（立项为前置检查，不再逐案处置）

三例同型后裁断：**全量/合流运行配方强制带桩集与连接器配置，并设 fail-fast 前置检查**，落点为各栈 fullrun 配方脚本（sbXX-fullrun.sh 及其 env/stackup/browserup 派生脚本）：

1. API env 必须含 SUZUBASE_CONNECTOR_* 七键（键名清单以 sbj4m-j5env.sh 为准）；
2. db 与 browser 阶段开始前 18781 Graph 桩必须在监听；
3. browser 阶段开始前 18777 siteverify 桩必须在监听；
4. fullrun 脚本在点火前自检上述三项（端口探活＋键存在性），缺一即当场中止并明示缺项，不许再烧一轮全量才发现。

本裁断落地前逐案处置口径暂续；落地后同型再发即按 harness 流程缺陷立项，不再作环境性新例销账。本条由专线在下一合流/全量批前落实并在证据中引用本节。

## 5. 合流语义修复 89494fb 亲验（通过）

- diff 本体亲读：apps/api/src/mail-pull.ts 两行——AppSchemaService 补第 2 参 new FeatureGateService()、RecordService 补第 7 参 new FeatureGateService()。与生产 worker.ts 同口径逐字一致（worker.ts:216 同型 AppSchemaService 构造；worker.ts:220 的 RecordService 七参构造与修复后 mail-pull 逐参同构）。
- 签名逐参对齐：AppSchemaService 构造＝(authorization, featureGates)（app-schema.ts:660-663）；RecordService 构造＝(appSchema, authorization, query, files, notifications, external, featureGates)（records.ts:108-116），第 7 参确为 FeatureGateService。修复两点参数个数与类型均合。
- 全仓构造点扫齐（主审在合并树亲 grep）：产品 src 内 AppSchemaService 构造点共 10 处（worker.ts×6、notification-worker.ts、governance.ts、runtime-index-worker.ts、mail-pull.ts），全为两参新签名；RecordService 构造点共 2 处（worker.ts、mail-pull.ts），全为七参新签名；本合流新服务 MailSharingService 构造点（mail-pull.ts）与其签名 (gates, appSchema, recordsService, fileService) 对齐。**产品代码内无第二处旧签名残留。**
- 测试侧（.cjs 不经类型检查）RecordService 构造点 4 处（p3-c-date-relative、p3-d-automation-m1、r3-spaces×2）全为七参新签名；AppSchemaService 构造点有 2 处一参旧形（packages/db/test/r6a-notifications.test.cjs:75、p3-c-admission.test.cjs:30）——经 git show 521186b 亲核，两处在基线 main 上逐字既存、本合流未触、且不在本轮失败集内，属基线既存潜伏项而非合流引入，记 P3 留档（见 §7），不拦本合流。

## 6. 放行条件

- 10 件全销账且 89494fb 亲验通过，**放行：可机械 push＋双路读回（远端 main 哈希应为 73b672a、journal 125）**，读回结果由执行者回报专线留档。
- **R5-14 安静窗口单跑硬门不因本裁决免除**：全部合流后安静窗口单跑 R5-14 通过并归档之前不得部署，本裁决不构成部署批准。
- M-05 T08 与对齐类项目沿用既有回开条件：安静/低负载条件下同断言再败，即按真缺陷立项，不再援引本销账。

## 7. 留档（P3，不拦放行）

- P3-1：对账 §4 将修复文件路径写作 apps/api/src/worker/mail-pull.ts，实际为 apps/api/src/mail-pull.ts（主审以 git show 89494fb 为准）——文面不确，请专线在对账正本订正或加注。
- P3-2：测试侧两处一参 AppSchemaService 构造（r6a-notifications.test.cjs:75、p3-c-admission.test.cjs:30）为基线既存潜伏项：featureGates 在 JS 运行时为 undefined，所涉路径若将来触及门控方法将运行时报错；建议随 §4 harness 批一并补齐两参，或在构造器侧显式防御，二选一由专线定，记入下一批台账。
- P3-3：J2 首轮补跑失败日志（merge-rerun-browser-j2.log）对账正文未引、仅 rerun2 入引；两日志均在树内留存、且首轮失败恰为因果链 corroboration，不构成隐瞒，记注记即可。

本裁决只放行 J4 合并树（73b672a）的机械 push 与双路读回，不构成 R5-14 硬门免除、部署批准或上线授权。
