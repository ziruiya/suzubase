# X-W10 合流对账 — MERGE-RECONCILIATION-XW10-20261214

- 合并树：exceed/x-w10-merge-20261214 @ ef131e4（main 52fac51 + exceed/x-w10 @ e42ea8b，--no-ff）
- **状态：合流中止、未 push**（集合外失败 2 件待主会话窄幅复核裁断；远端 main 仍 52fac51）
- 裁决正本：REVIEW-VERDICT-XW10-20261214.md（PASS_WITH_FILING）已随本证据入仓——裁断点①（C6 §7 钉版口径合同解释）按 filing 条件随合流证据留档；裁断点②硬条件见 §5。

## 1. 合并与交集

- 冲突仅 apps/api/src/main.ts 一处（登记表并集型）：取 main 侧清单全保留（Connector/ProfileField 在位），插入 WorkflowOverviewController（WorkflowDefinitionController 之后）与 WorkflowOverviewService（WorkflowDefinitionService 之后），import 两行并集。
- 自动合并 9 文件行数并集算术精确成立（app-schema/openapi/records/search/csv/record-query/i18n/main.tsx/style.css，merged＝main＋xw10−base 逐文件核对）。
- 语义抽核：openapi 第 1000 行 overview GET 登记在位；i18n 8 键在位；main.tsx 总览面板在位；WorkflowOverviewService 仅 Nest DI 构造（deps FeatureGateService＋RecordQueryService 均已注册），MCP/worker 无引用（与裁决 §8-4 出口盘点一致）。
- **迁移/journal：零变化**——合并 diff 不触 packages/db/migrations，journal 121 条（stackup 配置自检读回 121、migrate-from-empty 通过）。

## 2. 合并树全量对账（xw10merge-*.log）

- db 全量：946 测 / 938 过 / **8 败**＝基线 5{P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19}＋对齐 W3-04（对齐段复证 PASS）＋**集合外 2 件（§3）**。
- 对齐 5 件复证（fresh DB、worker 在跑、全程 unset ATTACHMENT_DIRECTORY）：W3-04 PASS、P4-T5 PASS、SG-B-21 PASS；**R5B 首轮 R5B-04 败**（§4）、补跑 attempt 2 PASS（8/8）。
- X-W10 定向：db 五件 12/12 PASS；browser 一件 1/1 PASS。
- browser 全量：63/60/3，恰为许可集 {DS-1、Gate 1、B2G-W6}。
- audit-integrity：exit 0、failures 0（样本 25、seed 0.20261123；迁移人口 1 件，检项按人口条件触发，口径同裁决 P3-2 注记）。

## 3. 集合外失败 2 件（未自判 flake，停手待裁）

- **G1-09**（gate1-auto-number.test.cjs，全量内 4364ms 败）：并发请求全数 500 internal_error、断言止于响应状态行、编号不变量未触及——与 X-S7 合流窄幅复核已裁签名逐字同型（该裁断回开条件＝安静/低负载下同签名再现；本轮全量负载 4–5、多线并行，非安静窗）。同树单跑（fresh DB、worker 停、负载 4.37 起录）**exit 0 PASS**（xw10merge-singlerun-g1-09.log）。
- **G2-12**（gate2-acl-paths.test.cjs:118，全量内 2799ms 败）：`assert.ok(!JSON.stringify(history).includes('4242'))` 为假——盲编辑者视角的记录历史 JSON 中出现标记串 '4242'。同树单跑 **exit 0 PASS**（xw10merge-singlerun-g2-12.log）。注：候选 diff 含 records.ts/record-query.ts/search.ts，与本测试的历史/lookup 路径存在文件级邻接，是否路径级交集请复核亲查（本线不下结论）。

## 4. R5B 对齐复证两轮记录

- attempt 1（全量轮内对齐段）：R5B-04 败——断言 'done' !== 'pending'（r5b-attachments.test.cjs:328，附件抽取状态时序断言，期望 pending 时已 done），其余 7 件 PASS、R5B-08 PASS。
- attempt 2（独立 fresh 栈、worker 在跑、同配方）：**8/8 全 PASS、exit 0**（xw10merge-rerun2-align-r5b.log）。对齐 5 件至此全数复证 PASS。

## 5. 硬条件（裁决点②）状态：未执行、仍为 push 前置

- 合并树安静窗口单跑 r5-search.test.cjs＋r6b.test.cjs 两文件复证——本轮未跑：执行期间他线（治理线）browser 全量持续在跑、无真安静窗口（负载 2.2–5.3），且合流已因 §3 中止。本条件不因 pristine 对照或本对账任何结果免除；窄幅复核放行后、push 前必须在安静窗口补跑留档，任一再现即两项回开。

## 6. 过程事故（如实记）

- browserup 的 bash 本体 do_wait 楔住约 28 分钟（J1-S4-8 同族）：桩/Web/API 三方验活后，按成法以确切 PID（1901342，cmdline 验属本脚本）单杀 bash 本体，vite/桩/API 未受影响、browser 段正常完成。
- web pid 文件所记为 subshell PID、非 vite 本体：拆栈时按监听端口反查确切 PID＋cwd 验属（/root/dev/suzubase-xw10m/apps/web）后单杀，已在拆栈记录注明。
