# SuzuBase X-S7 合流窄幅复核裁决（2026-12-14，独立主审）

- 对象：本地分支 exceed/x-s7-merge-20261214（合并 100bacd＋证据 8540aa5），未 push（主审亲核：远端 main 仍 4f75c879a55d6731f4bb7cf6f13b330bc31bd1bc，与对账正本一致）。
- 范围：只裁合并树 3 件集合外失败（G1-09、A-M02、X-W5 browser）是否可按环境性销账放行；不重审 X-S7 本体（候选 2c8f2fa PASS_WITH_FILING、P2-1 修复 PASS 在案）。
- 主审方式：只读核查——亲读对账正本全文、3 件全量内败原始日志与同树单跑日志、合并 diff 全量文件清单、卫生批合流复核先例裁决；亲验 md5/journal/远端 main；未改代码、未代 push、未动生产栈。
- **结论：放行**（二值明确）。3 件全件按环境性销账，可机械 push；P3 留档注记 3 件，均不拦放行。

## 1. 已成立部分抽核（主审亲验）

- renumber 0121 内容字节不变：主审亲跑 md5——源 0118（c353ff5 版）与合并树 0121 均为 1ef68d416a3c7b843073cdde9acb2436，一致。
- journal：主审亲读 meta/_journal.json——121 条、idx 0..120 连续，末条 tag=0121_xs7_profile_fields、when=1797140000000（原值保留）。活体 migrate 实查 121 见对账正本读回，db 全量内 migration.test.cjs 通过（不在 7 败之列），互证成立。
- 合并 diff 交集亲核：非证据文件仅 X-S7 本体面（profile-fields.ts／directory-api.ts／main.ts／openapi.ts／directory.tsx／people.tsx／i18n.tsx／profile-fields.tsx／schema.ts／index.ts／0121 迁移／journal／migration.test.cjs／xs7 测试）；schema.ts 唯一删除行为 import 行重排，语义纯加性。与 3 件被测路径（auto-number、form-designer/track-a、xw5 external-apps）的产品代码与测试文件**零交集**。
- X-S7 定向：browser 1/1 PASS 亲读成立；db 亲数订正——测试文件实有 12 件、单跑日志 12/12、db 全量内 XS7 亦 12 件全过，对账正本「13/13」计数多 1（见 P3-1），全过实质不变。
- 对齐 5 件本体：主审亲读日志——W3-04 PASS（47,236ms）、P4-T5 2/2、R5B 8/8、SG-B-21 本体 PASS，均成立。
- audit-integrity 合并树活跑：failures 0 亲读成立（exit 0）。

## 2. 待裁 3 件逐件裁断

### 2.1 G1-09（db，gate1-auto-number，全量内 4103ms 败）——环境性销账，**放行**

- 失败签名亲读：并发 5 件作成请求全数返回 500 internal_error（通用体、无语义细节），断言止于 test 第 21 行「响应全 ok」，编号不变量本身未被触及——无编号语义层面的断言差异。
- 交集：合并 diff 与 auto-number 产品代码、record 作成路径、该测试文件零交集（§1）。
- 同树单跑反证：单跑日志头负载 7.59（高于全量期 4.0–5.9），1/1 PASS（2109ms），且实证完整不变量——20 attempts／20 unique／删后不复用（G-0028）。
- 历史全量通过：同一代码在 J1 合流轮 db 全量内 PASS（1589ms）、J5 合流轮 db 全量内 PASS（2415ms），主审亲读两轮原始日志。
- 同轮负载旁证：本轮 db 全量内基线败 R6C-C1／C3 为纯 [TimeoutError]、另有 elevation sweep 的 DrizzleQueryError 由查询 TimeoutError 引起——本轮 DB／API 在多线并行负载下发生请求级超时属实，5 件并发请求同窗全 500 与该形态一致。
- 诚实注记：db 全量所用 API 实例的服务端堆栈未被日志快照覆盖，500 的机序未直证；但「同树单跑通过（更高负载）＋两轮前序全量通过＋零交集＋同轮超时旁证」的链条达到卫生批先例的销账证据标准。
- 回开条件：安静窗口或低负载下同签名（并发作成全 500）再现，即回开立项走根因专项。

### 2.2 A-M02（browser，track-a-r2，全量内 10350ms 败）——环境性销账，**放行**

- 失败签名亲读：locator.waitFor Timeout 5000ms（等 [data-testid="draft-invalid-input"] 可见），纯等待超时、零断言内容差异——与已定案的负载 flake 同族（等待敏感、高负载超窗）。
- 同轮旁证：同文件兄弟件「A-M02 race」在全量内耗时 26,585ms 仍通过，本轮 browser 全量总时长 987s，负载下整体迟延显著。
- 同树单跑反证：整文件单跑 6/6 PASS（A-M02 本体 5373ms），日志头负载 3.86／5.23／5.88。
- 历史全量通过：J1 合流轮（4921ms）、J5 合流轮（5170ms）browser 全量内均 PASS，亲读原始日志。
- 交集：form-designer／track-a 路径零交集（§1）。

### 2.3 X-W5 browser（xw5-external-apps，全量内 4440ms 败）——环境性销账，**放行**（附 P3-2）

- 失败签名亲读：locator.waitFor strict mode violation——getByText('検証済み') 同时命中 2 元素：検証面板的 <p role="status">検証済み</p> 与一覧徽章 <span class="muted">検証済み</span>。两元素均为该测试页自身 DOM（検証点击后状态行与徽章本可同存），命中与否取决于 waitFor 轮询时刻状态行是否已退场——属时序依赖的定位歧义，非产品行为错误。
- 同树单跑反证：单跑 1/1 PASS（3421ms），日志头负载 4.88／5.21／5.82。
- 历史全量通过：J1 合流轮（3879ms）、J5 合流轮（3475ms）browser 全量内均 PASS，亲读原始日志。
- 交集：xw5 产品代码与测试文件零交集（§1）；X-S7 候选期 reverify-xw5 亦 PASS 在案。

## 3. 过程事故定性（主审亲核）

1. **stackup#2 API 静默死亡**：处置干净——第一轮 browser 证据（attempt1-deadapi／attempt2-partial）完整留档且明示作废不用，API 重启后全部 browser 证据重取；对齐轮 r7-guests 两件失败（SG-B-23 1879ms、favorite 271ms，快速失败形态与 API 已死一致）落死亡时间窗内，同文件活 API 下整文件单跑 24/24 PASS（主审亲读两份日志），对账成立。死亡本身无日志无 OOM、根因未定，记 P3-3 留档；若安静条件下再现，升级专项。本批 API 代码变更仅 profile-fields 追加，定向 browser 在重启后 API 上通过，不构成本批缺陷。
2. **browserup do_wait 楔死**：J1-S4-8 既知同族，按既定法以确切 PID 杀 browserup bash 本体、vite/stub/API 未受影响，处置与记录均合口径，不立项。
3. **首轮 browser 漏 18777 桩致 J2 假败**：attempt3-no18777 日志亲读——63/59/4＝许可集 3＋J2，与对账一致；补桩（自有 pid、已登记）后整套重跑 J2 通过，旧日志以 -no18777 后缀留档，处置干净。桩配方关系：本合流轮 config 自检亲读为 SITEVERIFY=http://127.0.0.1:18777/siteverify（正典配方）；18777／18778 指针漂移属既有工具批事项（gov-env 侧），与本合流批无涉，不作本批缺陷。

## 4. P3 留档注记（均不拦放行）

- P3-1（文档精度）：对账正本 X-S7 定向 db「13/13」应订正为 12/12（主审亲数：文件 12 件、单跑 12/12、全量内 12 件全过）。后续审查包计数请以日志 ℹ tests 行为准。
- P3-2（测试脆弱性）：X-W5 browser 测试 getByText('検証済み') 未限定范围，状态行与徽章同存时必触发 strict mode violation；建议后续测试卫生批将定位器限定到徽章或面板一侧。不属产品缺陷，本轮不动代码正确。
- P3-3（未定根因）：stackup#2 API 静默死亡根因未定（无日志无 OOM），留档观察；安静条件下再现即升级。

## 5. 放行条件与 push 后读回要求

- **可机械 push**：exceed/x-s7-merge-20261214（100bacd＋8540aa5）直接 push，无附加前置。
- push 后双路读回（执行者照例执行并留档）：①远端 main 哈希与本地尖端（8540aa5）一致（git ls-remote）；②远端树上 meta/_journal.json 121 条连续、0121_xs7_profile_fields.sql 在列且 md5 不变。
- 本裁决只裁合流放行，不构成部署批准；部署前「安静窗口单跑 R5-14 通过并归档」硬门不因本裁决免除或销减（卫生批合流裁决 §3 同口径）。

## 6. 未审范围声明

未重审 X-S7 本体功能与 P2-1 修复（已过审在案）；未复跑任何套件（证据链已足，循卫生批合流复核先例）；未审治理链、J4、J5 等其他批次；未触生产栈与正式实例（/opt/suzubase 全程未动，对账正本在案）。
