# REVIEW-VERDICT-R2 — B2-G 返工包差分快审裁决（2026-12-13）

- 候选：exceed/b2g @ 3629404（叠 07ed09f，单提交；代码/测试仅 2 文件：apps/api/src/export.ts、packages/db/test/b2g-seg1-audit-egress.test.cjs）
- 审查者：主会话派独立 Claude 审查者（只审不改、未合 main、未部署）
- 审查方式：差分本体逐行亲读＋export.ts download 全函数与 docs/audit-egress.md 冻结口径亲读＋三份返工日志（rework／mutation／final）逐字核＋审查者自起栈定向自跑 seg1（候选 HEAD 3629404、迁移 114、2/2 PASS，日志 targeted-seg1-rework-review-r2.log）；自跑栈已拆净、端口清零、X-W5 合流栈与 /opt/suzubase 未碰。

## 总裁决：PASS_WITH_FILING

第 1 审唯一阻断 B2G-P2-1 已按关闭标准修复并经变异判别＋三方（施工方两轮＋审查者一轮）定向复跑证实。本批改判 PASS_WITH_FILING（三段关闭口径同第 1 审：段1/段2 关闭、段3 施工关闭待真机门），可合 main。部署仍 NOT_AUTHORIZED。

## B2G-P2-1：关闭 ✔

1. **差分本体**：`ExportService.download` 的 readFile catch 已去掉 `app.package_export.downloaded`＋`denied:true` 误写，sealed 包文件缺失/不可读时只抛 `NotFoundException('Sealed package file is missing')`，不写任何审计条目；注释明引 docs/audit-egress.md 与 B2G-P2-1。关闭标准第一项达成。
2. **正当拒绝记账未误删**：授权阶段（schema.access＋任务查得）的 catch 原样保留——ForbiddenException／隐藏形 NotFoundException 仍写 `denied: true`（export.ts:132）；create 路径的 denied 写入（export.ts:73）亦未动。dist 产物同核：denied 写入仅存此两处，readFile catch 无写入。
3. **冻结口径一致**：docs/audit-egress.md 明文——denied 只记授权拒绝（Forbidden／隐藏形 NotFound）；非拒绝失败（行数上限、超时、版本冲突、未封包下载等）既非成功亦非拒绝、不写条目。文件缺失发生在授权通过之后，属基础设施失败，改后行为与冻结口径逐字相合。
4. **定向断言亲读**：新增两组与任务单一致——①outsider 真权限拒绝下载包 → downloaded 行数 1→2、新行 `detail.result='denied'` 且 `actor_id=outsider.userId`；②先断言包文件存在（existsSync）再 unlink、owner 下载 → 404 且行数不增（仍为 2）。路径推导（EXPORT_DIRECTORY／ATTACHMENT_DIRECTORY 回退）与 packagePath 同源，防路径算错假过的护栏在位。
5. **自跑复现**：审查者在候选 HEAD 3629404 自起栈（PG 15447／API 3010、迁移自空 114 条、health ok）跑 seg1：2/2 PASS、SEG1_EXIT=0（targeted-seg1-rework-review-r2.log）。与施工方 rework（03:38）／final（03:41）两轮 PASS 三方一致。

## 变异判别证据核（第 3 项）：真实成立 ✔

targeted-seg1-rework-mutation.log（2026-12-13T03:40:03+09:00，介于 rework 03:38:39 与 final 03:41:33 之间、提交 03:42:14 之前，时序链闭合）：还原旧 export.ts 后同套件 FAIL 于新断言本体——`a missing sealed package file writes no downloaded entry`，actual 3 !== expected 2，失败点在 test.cjs:177（缺失文件断言）；其在先的 denied 断言（行数 1→2）已通过才走到此处，拒绝路径不回归与缺失静默两向同证。日志抬头 base HEAD 07ed09f＋2 文件 diffstat 与提交 3629404 的代码/测试 diffstat（export.ts 9 行、test 25 行）一致。判别性成立，非自报。

## 缺口裁断（第 4 项，单列）：可受领（附条件）

本轮 db 全量未跑（X-W5 合流全量 sbxw5m-final-db 自 03:23 起仍在跑，审查者实见其进程与栈在位）——**裁断：可受领，不要求先补跑再合流**，理由：
- 本差分为单函数单 catch 的 5 行净删除，直接影响链已全数亲读（见下节），行为面由 seg1 定向（覆盖包下载的成功／拒绝／缺失三路）＋变异判别完全界定；
- 在 UMIDORI（生产＋构建混合机）上与 X-W5 全量并发再起第二套全量，违反错峰纪律且边际证据价值低。

**附条件（约束性）**：B2-G 合流轮在 main 上复跑对账时，db 全量必须实际覆盖 b2g-seg1-audit-egress.test.cjs（其在 packages/db/test/*.test.cjs 通配内、天然覆盖）且日志回 exceed-evidence/b2g/ 存档；若合流轮全量在 seg1／export 影响链出现任何新增失败，B2-G 本裁决自动回开、先处置再议。注：X-W5 正在跑的全量位于 xm1s 克隆（不含 B2-G），不充抵本条件。

## 影响链亲核（第 5 项）：无波及 ✔

download 其余路径逐路亲读，行为与改前一致：
- 正常下载：sha256 校验 → 写 downloaded 条目（jobId＋bytes）→ StreamableFile，未动；
- 授权拒绝：见上，denied 记账保留；
- 未封包/无 sha：BadRequest（readFile 之前），不写条目，未动；
- 校验和不符：BadRequest，不写条目，未动；
- 唯一行为变化即文件缺失路径由「误记 denied」改为「静默抛 404」，正是 P2-1 的关闭标准本身。

## Filing（承继与新增，均不阻断）

- B2G-P3-1（Turnstile 桩 18777 写死撞号）、B2G-P3-2（R6B-18 日志注记）、B2G-P3-4（订阅端点静默转移观察）：承继第 1 审，未销项。
- B2G-P3-3 **部分销账**：其所指「包下载权限拒绝路径未被定向测试行使」已由本轮新增断言①行使并通过；余「包导出 .failed 结果路径」仍未行使，留下次触碰 export.ts 的批次顺手补，filing 维持。
- 新增条件 filing：第 4 项附条件（合流轮全量覆盖＋回 evidence），由合流轮关闭。

## 口径

- 本裁决只及差分快审范围（2 文件差分＋download 直接影响链）；第 1 审其余结论（三段成立、终验「新增失败 0」、B2B-P3-4 未触及）不复议、继续有效。
- 部署 NOT_AUTHORIZED 不变。
