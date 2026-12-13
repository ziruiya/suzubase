# SuzuBase 卫生批独立主审裁决（2026-12-14）

- 候选：exceed/hygiene-20261214 @ 67bddba（代码）＋7d0ac44（证据），基准 main 4a09963
- 主审方式：只读审查；亲读代码常量、测试断言、同批原始日志；未改代码、未合流、未部署
- **结论：PASS_WITH_FILING**

## 12 项逐项判定（全部真关闭）

1. **W6R-P3-1 ✔**：notification-center.tsx diff 亲读——register() 后改取 `navigator.serviceWorker.ready` 的 registration 再 subscribe，注释与实现一致。
2. **B2BP34-P3-1 ✔（代码覆盖）**：audit-integrity.mjs check2 新增 census 子检查亲读（见下节专述）；audit-integrity.log 实测 28 条带事件迁移记录 0 违规、PASS 在列。
3. **B2BP34-P3-2 ✔**：同 log——30 条迁移来源记录 0 missing source_record_no；代码 record() 判定含 missing_record_no===0。
4. **ATF-P3-2 ✔**：ai-providers.ts diff 亲读——error 变体加可选 `code?`、resolver 与 transport 两路透传，下游只读 category/message，加可选字段无破坏。
5. **J2-P3-1 ✔**：schema.ts:1506 复合 FK [tenantId, uploadedBy]→[users.tenantId, users.id] 亲读在位。**J2-P3-2 ✔**（见纠正③）。**J2-P3-3 ✔**：gate-states 测试在 db 隔离复跑（targeted3，SITEVERIFY 改道 18782）与 hygiene db-full 外的定向记录中 ✔ pass 两见。
6. **J3-P3-3 ✔**：j3-mcp-negatives.test.cjs 新建、hygiene db-full 内整套 ✔ pass（含来宾铸令牌子项）。**SF-P3-1 ✔**：文件头注释钉住力系计划依赖与变异证据指针。**SF-P3-2 ✔**：ERRATA-SF-P3-2.md 已建（归档日志未动，口径正确）。
7. **XW5-P3-2 ✔**：records.ts diff 亲读——mapExternalFailure 仅包装 previewLookup/previewRefresh 两读路径、ExternalCallFailure 才转映射、其余原样透传，写路径未动。**XW5-P3-3 ✔**：timeoutMs 进 schema/zod/客户端/web 表单/i18n，fingerprint 含 config（diff 在案）。**B2G-P3-4 ✔**：push.ts diff 亲读——转移时删 pending/sending deliveries 并 writeTenantAudit('push.subscription.transferred', {fromUserId, droppedDeliveries}) 后 upsert。**B2G-P3-3 余项 ✔**（见纠正①）。
8. **N4-P3-2 ✔**：主审独立 grep——apps/web/src 裸 `toLocaleString()` 在 api.ts 之外 0 命中，与「仅剩 api.ts 注释一处」相符；不动面（API 侧 h23 六处机器语义、date-only 展示点）在 docs 留档。
9. **等待口径同族 ✔**：support.cjs:113 waitFor(description, check, {timeoutMs=60_000, intervalMs=250}) 亲读在位；B2D-1 谓词修正（hourly+daily 守恒）理由成立（种子小时跨日界搬移是真实语义，原断言本身时段性 flake 的判断接受）。
10. **search-performance.cjs ✔**：diff 亲读——CTE INSERT…RETURNING 后同语句写 'created' record_events，与 B2B-P3-4 口径对齐。
11. **合流脚本类 ✔**：docs/merge-verification-harness.md 已建（65 行，Rule 1/2＋十步顺序）；本批 config-selfcheck.log 与 api-log-fullrun.log（3515 行）为两条规则的活样例。
12. **CIFIX-P3-1 ✔（只核不动）**：主审核 diff——r7-ip-policy.test.cjs 零改动，argv 含口令的风险面记录与「仅测试路径」定性成立，本批未动代码，符合条目口径。

## 三处纠正台账旧记——主审亲验结果（全部成立，证据硬度高于旧记）

- **① B2G 终态/次数**：代码正本亲读——automation-webhook.ts:18 `WEBHOOK_MAX_ATTEMPTS = 6`（注释 first attempt + at most 5 retries）；schema.ts:3273 PushDeliveryStatus 枚举无 'failed'、终态为 'dead'。实测亲核——hygiene db-full.log:60 B2G-P3-3 remainder 测试 ✔ pass，该测试断言 calls=6、status='dead'、attempts=6、dead 后 attempted 0。**台账旧记「5 次/failed」确误，纠正成立。**
- **② J3 来宾铸令牌状态码**：j3-mcp-negatives.test.cjs:192 断言 `mint.status === 403`（非 404）；该套件在 hygiene db-full 内 ✔ pass（db-full.log:499 子项「a guest cannot mint one over REST」✔）。**实测 403 成立，台账预估 404 作废正确。**
- **③ J2「781 pass」订正**：j2/EFFICIENCY-LOG.md 订正注在位；主审亲读同批 j2/db-full.log 汇总行——tests 903 / pass 892 / fail 11，与订正数逐一相符；失败枚举 5+5+1=11 对账一致。**订正成立。**

## B2BP34-P3-1 census 逻辑非空转核验

- 代码亲读（audit-integrity.mjs:210-226）：对 import_job_id 非空记录与 record_events 做 JOIN、GROUP BY r.id，全量（无 LIMIT/抽样）计算 max(e.record_revision) 与 bool_or(事件 actor/source/occurred_at 缺失)，再逐行比较 max_event_revision > revision——真查询、真比较，不存在硬编码 PASS 路径。
- 局限（如实明示）：主审尝试亲手复跑 audit-integrity 时本批 PG 栈（16491）已拆除（ECONNREFUSED），**未能活跑复证，亦未能构造违规样本做负对照**。census 能抓违规系由代码结构确证；其在真实数据上的执行证据为施工方 audit-integrity.log（28 条 0 违规、failures 0），主审采信但标注证据等级为「日志亲读」而非「主审活跑」。建议合流批 harness 固定含 audit-integrity 活跑一步（本批 docs 已有此规则，照此执行即可补上）。

## 两项未决——仅登记，不代判，不随本批关闭

1. **对齐 W3-04／R5B-04／R5B-08**：本轮复证仍败（W3-04 rerun-align-w3-04.log 亲读：断言 actual 0 / expected 10 的超时型失败；R5B-04/08 为 attachment token 未达的等待敏感失败），**无 pristine 对照**，低负载窄幅复跑在途。状态：未决，与本批 12 项判定无关，不因本批过审销账。
2. **browser R2 customization**：adjud-browser-r2.log 亲读——复跑仍败（47.2s，断言点 r2-customization.test.cjs:373 资源版本传播 10 秒轮询窗），同期 A-M02 复跑 ✔ pass（负载 flake 裁定成立）；R2 **无 pristine browser 对照**，轮询窗不足仅为疑虑未证。状态：未决，同上。

## pristine 对照证据核验（供 J5／X-W10 两包主审参酌）

- adjud-pristine.log 亲读：pristine main 4a09963 原样测试文件、同栈同 env 单跑——R5-14 TimeoutError（13.8s）、R6B-18 TimeoutError（51.9s），与候选侧失败模式一致（hygiene db-full 内两项亦 TimeoutError 型失败）。
- **结论成立范围**：足以证明两项失败**非本批候选引入**（未改代码的 main 同样失败、失败模式相同），「与候选零差异」就失败模式而言属实。
- **证据强度与局限**：中等。A/B 同栈对照方法正确；但每项 n=1、运行时整机负载未受控（load 8–25），且该证据**不能**证明两项在安静环境下能通过——它只排除候选归因，不构成两项本身的销账依据。J5／X-W10 两包若以此销账 R5-14／R6B-18，须另有低负载复跑通过记录补强。

## 留档项（FILING，不拦本批）

- **P3-文档**：hygiene/EFFICIENCY-LOG 的 db 全量失败对账把「单跑 fail=12」与跨跑（含复跑）项目枚举（基线 5＋对齐 5＋文件级 2＋集合外 5）并列叙述，两套计数口径不同、字面相加不符，易误读。逐项主张经主审抽核均有日志支持，仅计数呈现需在合流证据中分开标注单跑口径与裁定口径。
- **P3-证据**：audit-integrity 主审活跑缺位（栈已拆）与 census 负对照未做，见上节局限段；由合流批 harness 活跑补证，不必为此重开本批。

## 未审范围声明

未复跑 db/browser 全量（终验数字采日志亲读＋失败集逐项对账抽核）；未审本批范围外代码；两项未决与 R5-14／R6B-18 的最终定案不在本裁决范围。
