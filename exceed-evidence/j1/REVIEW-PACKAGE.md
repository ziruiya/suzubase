# J1 审查包（Web 侧场景表单，乙案）

- 候选（代码）：**7b4948c8b56b12ba2d7197c88b96deeaea39dd17**，分支 exceed/j1，基准 main bb1811a
- 纪律：未合 main、未 push、未部署；正式实例 /opt/suzubase 未碰（终验后读回确认）；X-W10 零改动（其 gate 与 workflow-diagram 系文件不在本候选 diff 内）
- **总结论：候选不可合流。** 定向与 browser 全量达标，但 db 全量查出 J1 自有回归 1 项（P1 级，下 §3），须返工修复并重跑受影响套件后再审。

## §1 §8 关闭标准十条逐项对照

| 条 | 内容 | 状态 | 证据 |
|---|---|---|---|
| C1 | 变体表/迁移 0118/CRUD（复合 FK 至 app_versions） | ✅ 定向过 | db 定向 7/7（seg1-targeted5.log） |
| C2 | 保存校验（422、interface 兼容、必填包含、未知字段拒） | ✅ 定向过 | 同上；面板侧另修真缺陷 2 处（行 id UUID、必填锁死） |
| C3 | 解析规则（主体 user/group/org/everyone、priority 升序、同顺位作成顺） | ✅ 定向过 | 同上（含 group 主体用例） |
| C4 | 负例（停用回落、优先级冲突、未命中回落标准表单） | ✅ 定向过 | 同上 |
| C5 | 写路径强制（作成/更新/batch 单字段；变体外字段拒） | ⚠️ **部分未达** | REST 路径定向过；automation 执行路径因 §3 回归整体失效——CSV import/J2 approve/automation「同受约束」的声明对 automation 不成立 |
| C6 | 消费面全链（设计器建变体→发布→成员变体表单渲染/步进/签名/保存/读回；他人标准表单） | ✅ 定向过 | browser 定向 1/1（seg3-browser8.log EXIT=0）；全量 browser 内同测通过 |
| C7 | FeatureGate j1-form-variants（deferred 工厂态、关时 404、面板提示、往返） | ✅ 定向过 | db 定向 C7 用例 + browser 内 gate-off 断言 |
| C8 | 未命中时 getPublished 逐字一致（不加键） | ✅ 定向过 | db 定向 C8 用例 |
| C9 | docs（解析顺序/接口表/kintone 差异/自家扩展明文标注/不做项及理由） | ✅ | docs/form-variants.md（候选内） |
| C10 | 审计（app-config.set 事件流 + componentHash/digest） | ✅ 定向过 | db 定向 C10 用例（审计计数 ≥5）；实现解释见 §4 |

## §2 终验数字

- **全量 browser**（browser-full.log）：61 测，58 过，**失败恰为 {DS-1、Gate 1、B2G-W6} = 许可基线集，零集合外新增** ✅
- **全量 db**（db-full.log）：905 测，883 过，**22 败** ❌ 超出许可集（基线 5＋对齐 5）：
  - 基线名义一致 3：R6C-C1、R6C-C3、SG-A-19
  - 对齐 5（全量内失败、需复证）：W3-04、P4-T5、SG-B-21、R5B-04、R5B-08
  - 同根因新失败簇 12（§3）：P3-B A-1、P3-B A-3、P3-B C3 ×2、P3 closure C4、P3-C date-relative B1、P3-D wave3 ×5、R3-8
  - 文件级 2：j2-public-forms、sample-guest
- **隔离复跑**（diag-*.log，fresh 栈）：j2-public-forms ✅ PASS、sample-guest ✅ PASS（判全量内干扰，非回归）；其余簇文件（p3-b-actions、p3-closure、p3-d-wave3、p3-c-date-relative、r3-spaces）隔离仍败。
- **对齐复证**（正配方 fresh+worker，align2-*.log）：W3-04 ✅ PASS；P4-T5、R5B（04/08）、SG-B-21 ❌ 仍败（未达对齐；是否同 §3 根因未逐项定性——R5B/P4-T5/SG-B-21 的失败明细未及深挖，如实标未定性）。
- **migration 清单**：stackup 迁移计数 **118** ✅；migration.test.cjs 在全量内通过（不在失败清单）。
- **audit-integrity 本体**（audit-integrity.log）：sample **25**、seed 0.20261123；8 项检查 7 PASS，1 败 = history-vs-revision（正式人口样本 25 中 17 problem records）——即 **B2B-P3-4 本体，维持未关闭、不销项**（按简报口径注记于此）。
- **拆栈**：runner 终验后 ALL SBB4 PORTS FREE、sbb4-pg 已删、/opt/suzubase untouched；诊断用 repro 栈亦已拆净（00:0x 读回同上）。

## §3 回归缺陷（阻断合流，须返工）

- 现象：automation 的 CREATE_RECORD / UPDATE_FIELDS 动作整体失败，run 状态 FAILED，链式执行 0 次。
- 地面真值（automation_runs.last_error 原文）：`CREATE_RECORD_EXECUTION_FAILED: Cannot read properties of undefined (reading 'isUsable')`、`UPDATE_FIELDS_EXECUTION_FAILED: Cannot read properties of undefined (reading 'isUsable')`。
- 定性：J1 给 RecordService 新增必填构造参数 FeatureGateService 并在 persistCreate/persistUpdate 调用 resolveFormVariant→gates.isUsable；automation 执行所经的 RecordService 实例该参数为 undefined，任一记录写入即 TypeError。REST 路径实例注入正常（定向与大量既有测试通过），漏的是 automation 执行路径的构造/注入点——**确切构造点未及定位（收尾令止）**，返工第一步即定位并补线（或在 Nest DI 上消除循环依赖导致的 undefined 注入），修复后须重跑：p3-b-actions、p3-closure、p3-d-wave3、p3-c-date-relative、r3-spaces 五文件 + 对齐 3 项（P4-T5/R5B/SG-B-21，先定性是否同根因）+ db 全量对账。
- 连带：C5 对 automation 的强制声明未成立（见 §1）；J2 approve 与 CSV import 走 API 进程 persist 路径，定向/既有测试未见异常，但返工时应一并复核其执行实例。

## §4 申报项（请主审裁）

1. 复合 FK 命名适配：变体表 FK 至 app_versions 复合主键 (tenant_id, app_id, app_version)（app_versions 无单一 id 列）。
2. C10 审计实现解释：变体不进 CarriedComponent 封闭集；走既有 'app-config.set' 事件 + writeVersionAuditEvent，details 含 component:'formVariants'、before/afterHash（componentHash）、自备 digest{count, ids}、revision=headRevision+1。
3. C5 保持语义修复：全量更新命中变体时，变体外可编辑字段的现存值并入 candidate 保留（原实现会清空）——本批实质修复。
4. 保存校验失败用 422（对齐简报字面；代码库 ai-features 有先例）。
5. 设计器段 2 为结构化编辑器（非全拖拽画布）：名称/色/priority/enabled/主体多选/字段勾选/interface 下拉/实时预览。
6. 变体强制的镜像范围：import/J2 approve/automation 与 UI 同走 persistCreate/persistUpdate（docs 已明记；其中 automation 一路因 §3 实际失效，修复前不得按已成立宣称）。
7. 面板真缺陷 2 处随本批修复：合成行 id 改 crypto.randomUUID（原 'variant-'+fieldId 被 zod z.uuid 拒）；必填字段强制包含（原 included 初始空集 + 必填勾选 disabled，含必填字段的应用永远存不了变体）。
8. harness 观察（非 J1 代码）：sbb4-browserup.sh 新启 vite 后 bash 不退出（do_wait），经管道调用挂死，本批按精确 PID 解开 1 次；runner 等待判据 `pgrep -f "node --test"` 会被命令行含该字面的僵尸 shell 误命中——两项建议主线排修，明细在 EFFICIENCY-LOG。

## §5 证据索引（exceed-evidence/j1/）

seg1-targeted5.log（定向终版）、seg3-browser8.log（browser 定向终版）、db-full.log、browser-full.log、audit-integrity.log、diag-*.log / align2-*.log（隔离与复证）、fullrun2.log（终验 runner 全程）、EFFICIENCY-LOG.md、CHECKPOINT-20261213-1930.md / -2015.md。
