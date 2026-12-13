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

## §6 返工追记（2026-12-14，窄幅返工：automation 写路径回归）

- **Rebase**：候选 7b4948c → **669d23f**，叠到现行 main **4a09963**，零冲突（两侧改动面无文件重叠）；证据提交随行 931f6f7。迁移仍 118 条、0118 序号无冲突未 renumber（两次 stackup 读回均为 118）。
- **构造点定位（§3 未定项的答案）**：生产接线无缺——Nest DI（main.ts / mcp.ts 的 providers 含 FeatureGateService）与 worker.ts:219 的手工构造均已由 J1 正确补线。缺参实例是 **db 测试在进程内自建的 automation 引擎**：9 个文件共 10 处 `buildEngine` 仍用 J1 之前的 5 参构造 `new RecordService(schema, authorization, new RecordQueryService(schema, authorization), new FileService(...), planner)`，第 6 参 external 与第 7 参 featureGates 均为 undefined；同处 `new AppSchemaService(authorization)` 亦缺其 gates 参。resolveFormVariant 在 persistCreate/persistUpdate 入口无条件先调 gates.isUsable → 任一 automation 记录写入即 TypeError。tsc 未拦住的原因：测试为 .cjs 直引 dist JS、无类型检查。
- **修法（提交 6cc5c78，产品代码零改动）**：10 处构造统一补到 worker.ts 生产接线同口径——`new AppSchemaService(authorization, new FeatureGateService())`、共享 `new ExternalDataService(schema, authorization)`、RecordQueryService 补第 3 参、RecordService 补第 6/7 参。涉及文件：p3-b-actions、p3-closure、p3-c-date-relative、p3-d-wave3、r3-spaces（×2）、p3-d-automation-m1、p3-c-schedules、p3-d-webhooks、p3-c-scale-smoke（后四者为同型潜伏点，本轮未炸但同批补齐，即 §EFFICIENCY-LOG 教训 3 的正面执行）。Gate 语义在 automation 路径真实生效：引擎持有真实 FeatureGateService，变体解析实走 isUsable，不是可选链糊弄。**§1 C5 对 automation 的保留声明自此解除**（但见下新发现）。
- **重验数字（候选 6cc5c78，证据 rw-*.log）**：
  - 簇内 5 文件定向：48 测 46 过。真簇 10 件全过（P3-B A-1/A-3/C3×2、P3 closure C4、P3-D wave3 S-c/S-d/V-05/3c、R3-8）。
  - **归因订正（对 §2/§3）**：原计入「同根因簇 12」的另 2 件——P3-C B1 与 P3-D wave3 item 4——实为基线项 P3-C / P3-D 被重复计数：其失败签名在原轮 diag 中即为 adoption 终局 LATE（非 FAILED/TypeError），且在 main 自身历轮全量失败清单中按同一测试名在册（B2B sbb34、ATF 合流、J2 合流日志可查）。机理：adoption 迟到判定以 run.started_at（DB 墙钟）对 fixture due_at（2026-12-10），真实日期越过宽限即恒 LATE——既有基线、与 J1 无关。真簇为 10 件、已全修。
  - 对齐 3 项定性：**非同根因**。P4-T5/R5B/SG-B-21 的 diag 签名分别为包文件定位、附件索引、暂存绑定清理，属 ATTACHMENT_DIRECTORY 对齐条件族。正规配方复证（全新栈、API+worker+测试全程 unset ATTACHMENT_DIRECTORY、worker 在跑）：W3-04 5/5、P4-T5 2/2、R5B 8/8、SG-B-21 24/24 **全 PASS**（rw-align-*.log）。
  - db 全量：908 测 890 过 18 败。已记账 12＝基线 5{P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19}＋对齐 5{W3-04、P4-T5、R5B-04、R5B-08、SG-B-21}＋文件级中止 2{j2-public-forms、sample-guest，EADDRINUSE 18777——x-s7 线桩占用，隔离 PASS 已见原轮 diag}。集合外 6 件逐件裁定：SESSION_SECRET 窄幅单跑 PASS（spawnSync ETIMEDOUT，负载 flake）；R7-K 窄幅单跑 PASS（flake）；R5-14、R6B-18 两轮均为 TimeoutError（13.9s/15.6s、61.8s/66.6s，五线并行饱和下的超时类，窄幅亦超时、无 PASS 实证，签名与负载一致）；HYG-B2D-1 为 JST 00:00–02:00 时窗敏感（statistics-rollup 日步进把租户本地日界前的桶直接折入 daily，源码头注释＋执行时戳双证；与候选无关的既有问题）；J1 lifecycle 见下新发现。
  - browser 全量：首轮无效（browserup 因 18777 被 x-s7 线桩占用中止、60/61 为基建失败，整轮作废）；有效重跑 61 测 56 过 5 败＝{DS-1、Gate 1、B2G-W6}＋A-M02、DS-4(ja)；后两件窄幅单跑 8/8 PASS（rw3-narrow-browser.log），属负载 flake。许可集内收口。
  - **audit-integrity 本体：PASS**（9/9 检查全过、sample 25、seed 0.20261123、0 problem records，rw-audit-integrity.log）——§2 记的 B2B-P3-4 人口失败已随 rebase 带入的夹具修复消失，符合预期。
  - 拆栈：三轮 runner 均按确切 PID＋cwd 拆净、端口全空、/opt/suzubase 未碰；browserup 的 do_wait 挂起复现 1 次（25 分钟，按原轮成法杀其 bash 本体、vite/桩无恙续跑）。
- **新发现（请主审裁，超出本返工范围未修）——J1 变体同顺位裁决不确定性**：j1-form-variants lifecycle 测试在同 priority 并列断言（test 第 179 行）间歇失败（本轮 3/3 败、原轮全过）。DB 实证：publish 后新草稿物化时，旧变体被复制重插，与新变体的创建落在同一事务——复制行与新行 created_at 完全相同（事务 now()），解析排序（priority→createdAt→id）遂落入 UUID 序抽签。原候选过审系抽签运气。此为 J1 产品侧缺陷：草稿复制未保留原始作成顺。建议修法（未实施）：复制时保留原 created_at，或为变体排序加单调序号。候选代码该处与原候选逐字一致，非 rebase/返工引入。
- 效率注记：本轮墙钟主要耗在五线并行饱和下的全量时长（db 全量约 100 分钟）与 18777 桩串行等待（44 分钟）；定向与裁定环节本身无返工。

## §7 lifecycle 修复追记（2026-12-14，窄幅修复：变体同顺位排序不确定性）

- **缺陷与机理**：即 §6 末尾「新发现」。`beginDraft` 与草稿首个变更同事务执行：`copyVariantRows` 复制旧变体时未传 created_at，落库走 `defaultNow()`＝复制事务的 now()；同事务内新建的变体同得该 now()，同 priority 时排序（priority→createdAt→id）落入 UUID 抽签，lifecycle 同顺位断言（test 第 179 行）间歇失败（返工轮 3/3 败、原轮全过系运气）。
- **修法（提交 c596cc4，产品代码 1 文件）**：`apps/api/src/form-variants.ts` 的 `copyVariantRows` 插入副本时显式带 `createdAt: row.createdAt`，并在函数注释中写明机理。仅动该物化路径，未扩围。
- **取舍说明**：备选「单调序号」需新增列＋新迁移（迁移须保持 118，且改动面更大），不采；保留 created_at＋既有的 id 保留，使副本的解析顺序与源版本逐项恒等——源行之间若同 priority 同 created_at，原靠 id 定序，副本 id 不变、定序亦不变；副本行相对同事务新建行则恢复真实作成先后（源行 created_at 必早于新建行）。updated_at 不保留：副本的 updatedBy 已改写为开启草稿的 actor，updated_at 取复制时刻与之语义一致，且排序不依赖 updated_at。
- **重验数字（脚本 sbb4-j1lc.sh，日志 lc-*.log）**：
  - **lifecycle 连跑**：stackup（fresh 重建＋迁移自空库）后，`j1-form-variants.test.cjs` 全文件连跑 **5 次全过**（每次 7/7，lifecycle 用例每次 ✔；lc-j1-run1..5.log）。db 全量内同用例再过 1 次，合计 6 次连续通过——对照返工轮 3/3 败，间歇性已消除。
  - **db 全量**：920 测 909 过 **11 败**（lc-db-full.log）。逐件对账，全部落在返工轮已裁定集合内：基线 5{P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19}＋对齐 5{W3-04、P4-T5、R5B-04、R5B-08、SG-B-21}＋超时类 R6B-18{签名 [TimeoutError]、与返工轮同型}。**集合外新增 0 件**。附带改善：R5-14 本轮全量内通过（18.2s）；j2-public-forms、sample-guest 本轮正常跑完并通过（18777 无占用，未走文件级中止记账）；HYG-B2D-1 通过（运行时段在其 JST 00:00–02:00 敏感窗外，与其时窗机理一致）。
  - **audit-integrity 本体：PASS**（exit 0、failures 0，lc-audit-integrity.log）。
  - **迁移计数 118**（stackup 自空库迁移后读回，lc-stackup.log）。
  - 拆栈：API 按确切 PID＋cwd 停、sbb4-pg 删除、四端口全空、/opt/suzubase 未碰（lc-fullrun.log）。
  - 效率注记：本轮 db 全量约 40 分钟（返工轮饱和时约 100 分钟）；无桩等待。

### 送审标注（按补审裁决追加要求，逐字落实）

1. **本包主审须亲跑 j1-form-variants.test.cjs 全文件一次**——本修复包的稳定性结论以主审亲跑该文件全量一次为送审条件之一；施工方连跑 5 次证据（lc-j1-run1..5.log）随包附上，不替代主审亲跑。
2. **§4 补审裁决不得替代对 lifecycle 用例整体稳定性的判定（失败点不在 §4 六项路径）**——§4 中间 6 项补审关闭只及 §4 六项自身；lifecycle 用例的失败点（变体复制物化路径的 created_at 定序）不在 §4 六项路径之内，其整体稳定性须由本修复包按上列连跑证据＋主审亲跑独立判定，不得援引 §4 补审裁决视为已判。
