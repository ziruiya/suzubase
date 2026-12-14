# J5 守卫批合流窄幅复核裁决 — MERGE-REVIEW-J5GUARD-20261214

- 主审：独立主审（与施工方分离），2026-12-14。
- 对象：合并树 exceed/j5-guard-merge-20261214 @ 0dcf8d1（合并提交 c9f1900），worktree /root/dev/suzubase-j5gm；远端 main 仍 55bd914（未 push，主审亲核 ls-remote/rev-parse 一致）。
- 对账正本：exceed-evidence/j5/MERGE-RECONCILIATION-J5GUARD-20261214.md（已读全文）。

## 总裁决：PASS_WITH_FILING —— 放行机械 push＋双路读回

## 已成立部分（主审抽核，全数成立）

- 合流无冲突：合并 diff 与守卫批候选（52fac51..e0a782c）逐字比对，产品代码 diff 完全一致，同为 14 文件 +10270/−1（connectors.ts +34/−1、j5-connectors.test.cjs +81、证据 12 文件）。
- journal：合并树 packages/db/migrations/meta/_journal.json 共 128 条、idx 0..127 连续；活体 migrate 实查 128 见对账记录，树侧一致。
- Harness 前置检查：sbj5gm-fullrun.out 冒头实录「PRECHECK PASS: 7 connector keys present, migration user suzubase_migration, SITE_KEY=test-site-key, ports 3050/3051/5195/18777/18781/18783 free」，在 graph stub 与 stackup 点火之前；fullrun.sh 内 fail-fast 逻辑在位。本轮 J5 零桩类失败（同型事故未复发）。
- db 全量 983/973/10：失败名单主审逐名核对，恰为允许集——基线 3 {R6C-C1、R6C-C3、SG-A-19}＋P3-C B1＋P3-D appendix-4 item 4＋对齐 5 in-phase {W3-04、P4-T5、R5B-04、R5B-08、SG-B-21}，无集合外。
- 对齐 5 正本配方复证：W3-04 5/5、P4-T5 2/2、R5B 8/8、SG-B-21 24/24，全 exit 0；R5B-07 的 pk 冲突签名未见（R5B 文件 8/8 全过），未复发成立。
- J5 定向 8/8 PASS；audit-integrity failures=0。

## 待裁 1 件：X-W5 browser「external apps tab end-to-end」

亲验四点，全数成立：

1. **签名一致**：j5gmerge-browser-full.log 中该测试败因为 locator.waitFor strict mode violation——getByText('検証済み') resolved to 2 elements：`<p role="status">検証済み</p>` 与 `<span class="muted">検証済み</span>`，出错点 xw5-external-apps.test.cjs:105:52，与对账所述逐字一致。（日志中另一处 getByLabel strict 违规属 Gate 1（management.test.cjs:134），在许可集内，与本件无关。）
2. **零交集**：本批 diff 仅 API connectors.ts 的 DELETE 路径＋j5 db 测试＋证据文件，与 X-W5 的 Web UI 定位器及「検証」フロー无任何交集；合并树上该测试第 105 行仍为未收紧的页级 getByText（修复前形态）。
3. **修复在途属实**：工具批候选 51fd634 确含本文件修复（+8/−3）：新增 appPanel＝`page.locator('div.panel').filter({ hasText: 'Stub Items' })`，三处断言与検証点击全部收进面板，根因注释在码；工具批裁决 §③ 已定性为测试定位器脆弱性（非产品缺陷）且主审亲跑修复版 1/1 PASS，该批自身 browser 全量恰为许可集。51fd634 经主审 merge-base 核对：不是 main 55bd914 的祖先、也不在合并树内——队列在本批之后、尚未合流，属实。
4. **首现属实**：治理链合流轮（55bd914）browser 全量中 X-W5 ✔ 通过、失败恰为许可集 3 件（主审亲核 governance/merge-browser-full.log）；本轮为合流轮首现此签名。

## 裁断：按既知缺陷（修复在途）销账，放行

- 性质：测试定位器脆弱性，非产品行为缺陷（工具批已定性，本审复核维持，不升级）。两元素同存是既有产品 UI 行为（页级 status 行＋面板徽章同示「検証済み」），本批 diff 未触及；失败是否触发取决于断言时刻页级 status 行的内容（时序依赖），与守卫批的正确性无因果路径。
- **不以本树单跑复证为放行条件**：未修复的测试在本树单跑只能测出时序运气，测不出本批对错；修复版已由工具批主审亲跑绿、且修复批自身全量恰为许可集，证据链已闭合。若本线自愿单跑：绿＝记为同一既知缺陷的时序型显现，销账不变；同签名红＝记为本树确定性显现，仍属同一既知缺陷、销账不变但须注记；**异签名红＝新的集合外失败，停手另行立项**。
- 结转条件（硬性）：工具批（51fd634）合流后，含该修复的首次 browser 全量中 X-W5 必须转绿；若合流后仍以同一签名失败，**自动重立项为真实事项，不得再按环境性/既知缺陷径行销账**。本轮显现记为该签名在合流轮的首现，守卫批本身不因此件带任何产品含义。

## 放行条件

- 可机械 push origin main，push 后双路读回：远端 main 哈希与合并树一致＋journal 128 不变，读回结果留档。
- **R5-14 安静窗口单跑硬门不因本裁决免除**，照旧列部署前清单。

主审署名：独立主审（SuzuBase 线 J5 守卫批合流窄幅复核，2026-12-14）——本裁决只放行 J5 守卫批合并树（0dcf8d1）的机械 push 与双路读回，不构成 R5-14 硬门免除、部署批准或上线授权。