# SuzuBase searchfix 小批（J3-P3-1 既存缺陷修复）— 独立主审裁决（G5）

候选：exceed/searchfix @ 860068b（修复 541f874＋证据），基准 main@e13daa6。
主审：独立主审（与施工方分离）。审查方式：亲读 diff、独立 worktree
/root/dev/suzubase-sfxr @ 860068b 自备栈（PG 15462／API 3033、空库 116 迁移）
亲跑复现／变异／定向套件／对齐抽跑，施工方证据只作线索。

## 结论：PASS_WITH_FILING

无 P0／P1／P2。新登记 P3 两件（SF-P3-1、SF-P3-2），均不阻断合流。
J3-P3-1 销项：成立（见 §2 闭环）。

## §1 修复本体 — 成立

- diff 亲读：代码恰 2 文件——apps/api/src/global-search.ts 两处
  （主查询 :227、snippets() :365）同一改动，附件 JOIN 的
  split_part(d.doc_key,':',2)::uuid 外包 CASE WHEN
  d.source_kind='attachment' THEN … END；外加新测试 1 件。证据文件外无夹带。
- 语义等价亲核：原 JOIN 本有 d.source_kind='attachment' 连接条件，
  意图即只对附件行连接；PG 不保证合取项求值顺序才发症。CASE 是 PG
  文档化的求值顺序屏障：非附件行得 NULL 自然不连接，附件行求值与
  原式逐字相同。排序、授权 visibility 过滤、N1-20 排除均在 diff 之外，
  未动（全文 diff 仅此 2 行）。
- 弃 doc_key 规范化的取舍成立：JS 侧另有消费（global-search.ts:325
  doc.doc_key.split(':')[1] 亲读确认），规范化需索引存量迁移；
  CASE 方案零迁移、两行差分，优于规范化路线。
- 与 exceed/j3 文件交叠：主审 comm 实测为空集，独立小批成立。

## §2 复现→修复闭环 — 主审亲跑成立（双向）

主审独立栈实测（同一栈、同一数据累积过程）：
- 修复代码：探针 SESSION 200／TOKEN 200、结果集逐字相等
  （needle 记录 sources=[comment, field]）；SEARCHFIX-1 PASS。
- 还原基准代码（仅 global-search.ts 回 e13daa6、重建、重启 API、
  以 dist 内容与进程启动时刻双证生效）后：探针 SESSION 500／
  TOKEN 500，API 日志 invalid input syntax for type uuid 恰 2 条；
  SEARCHFIX-1 FAIL（500 !== 200）。
- 在同一数据量上恢复修复：200／200、结果集相等、uuid 错误 0。
- 计划依赖解释成立——且主审亲身复现其两面：本栈在数据量低时基准
  代码亦 200／200（良性计划），数据累积后计划翻转、双路 500。
  与 J3 轮（token 500／session 200）、施工方本轮（双 500）三栈
  三形态互证：危害系计划依赖、非路径依赖，施工方注记属实。

## §3 变异验证 — 成立

- SEARCHFIX-1 在未修代码 FAIL、修复后 PASS，主审双向亲跑（§2）。
- 两处 SQL 覆盖亲核：字段+评论双命中查压主查询（:227）；
  评论独有词 uniqueword 查专程压 snippets()（:365）；
  且代码亲读确认 snippets() 于每次命中搜索均被调用（:304），
  第二处不存在绕行路径。

## §4 回归 — 成立

- 定向套件主审全量自跑：searchfix 1/1、b2g-seg2 1/1、gate1-search
  1/1、gate1-search-isolation 1/1、r5-search 14/14，全过。
- db 全量（施工方 db-full.log 主审逐件核）：874 测、fail 10 ＝
  基线 5 {P3-C, P3-D, R6C-C1, R6C-C3, SG-A-19} ＋ 对齐 5
  {W3-04, P4-T5, R5B-04, R5B-08, SG-B-21}，与 J3 轮构成逐件一致、
  零新增；SEARCHFIX-1 在全量内 PASS。
- 对齐 5 件引用口径：**受领**。主审抽跑 SG-B-21 于对齐条件
  （空库＋默认附件根＋worker 在跑）PASS；并留反证一条：同一测试
  在非对齐附件根下以环境原因 FAIL（staged object exists before
  cleanup），正面对照证明对齐三条件即 B4／J3 两轮复证口径本身，
  引用成立。本批未重跑其余 4 件不构成缺口（本批差分与该 5 件
  功能面无交集，且合流轮仍须按 §6 复跑兜底）。

## §5 新登记 P3（filing，不阻断）

- SF-P3-1（测试稳健性）：SEARCHFIX-1 的钉住力系计划依赖——良性
  计划环境下未修代码亦可 PASS（主审首轮变异亲历）。修复本身按
  构造与计划无关、缺陷类已除；但该测试在某些环境下对未来守卫
  回退可能静默放行。建议在测试头注释中注明此性质，或后续卫生批
  评估以 EXPLAIN 断言／数据量夹具强化。本批不返工。
- SF-P3-2（证据措辞）：verify-after-fix.log 中「API log uuid
  error lines (total incl. pre-fix run): 0」措辞误导（修复前轮
  实记 2 条，修复后轮应系新日志）。实质已经主审独立复证，
  仅记录级瑕疵，留档即可。

## §6 合流条件

可合 main。审查期间 J3 已合流（main@948b028），「排 J3 之后」
前置已满足；候选与 j3 零文件交叠，合流无需解冲突。
合流轮沿前批口径：在 main 上复跑 db 全量，失败集合 ⊆ 基线 5＋
对齐 5、且对齐 5 件附对齐条件单跑 PASS、SEARCHFIX-1 必须 PASS；
超出集合的新增失败出现则本裁决自动回开。
未 push、未部署系审查时状态，合流动作由专线按序执行。

## 主审自跑记录与收尾

- 栈：worktree /root/dev/suzubase-sfxr @ 860068b、sfxr-pg
  （15462）、API 3033、worker（对齐抽跑时启）。
- 亲跑清单：探针 ×4 轮（修复／基准低数据量／基准高数据量／
  修复同数据量）、SEARCHFIX-1 ×3（修复 PASS／基准 FAIL／
  修复 PASS）、定向其余 4 套件、SG-B-21 ×3（非对齐 FAIL→
  对齐 PASS，含一次同条件复跑 FAIL 归因附件根）。
- 审查中主工作树被 J3 合流线切至 main，主审中途改走独立
  worktree 隔离，未干涉主树；评审栈已撤收（进程按 cwd 验明
  kill、sfxr-pg 删除、worktree 移除），主工作树无干渉。
