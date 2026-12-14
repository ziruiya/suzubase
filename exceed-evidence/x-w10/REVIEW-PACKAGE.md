# X-W10 审查包（第三段：Codex 交付处理＋终验）

- 候选：`e42ea8b97156e5b2557d2cb87f82700a4083d370`（feat: add gated workflow overview and state filtering），父提交 `4a09963`（现行 main），分支 `exceed/x-w10` 已落位（git log/status 读回：HEAD＝exceed/x-w10＝e42ea8b，工作树仅余未跟踪证据目录）。
- 交付链：Codex 临时仓库 bundle `/tmp/xw10-delivery.iPhW53/x-w10.bundle` 经 `git bundle verify` 通过（ref＝refs/heads/exceed/x-w10→e42ea8b，前置＝4a09963）；对象已在 worktree .git 内，本段未运行过候选外代码。
- 简报：XW10-CONSTRUCTION-BRIEF-20261213.md §8 十条。前段材料：codex-audit-existing.log（seg1 对旧工作树的只读审计）、codex-seg2-final.log（seg2 按审计 REMAINING WORK 重做后的自述）。

## 1. 全 diff 审读结论（导入检查门）

`git diff 4a09963..e42ea8b`＝**16 文件、+489/−35**，与交付口径逐项一致；numstat 全为数字（**无二进制**）；文件全集＝apps/api/src（8）、apps/web/src（5）、docs（1）、packages/db/test（1）、test/browser（1）——**全部为 X-W10 范围内的源码/docs/测试文件**；**无 package.json、无 CI、无构建/运维脚本改动、无迁移文件、无 .git 钩子、无仓外路径**。逐文件要点：

- `workflow-overview.ts`（新）：门先行判定（isUsable 在任何数据查询前）、拒绝归一同一 404 文案 `Unknown workflow overview`（门关/来宾/无应用读权/流程未启用/无已发布图五路同文案）、guest 显式拒绝、件数＝调用者可见范围（visibleRecords 合成）∩ 钉当前已发布 workflowId+version 按 stateId 聚合、0 件补齐；端点仅 `@Get(overview)`，路由 `GET /apps/:appId/workflow/overview` 与 §7 冻结形状逐字一致。
- `record-query.ts`：抽出 `workflowStatePredicate(code)`（与既有列表谓词逐字等价：status＝code＋EXISTS）与 `visibleRecords()`（schema.access view＋recordScope 的既有合成），scope() 改走 visibleRecords——行为等价重构。
- `records.ts`/`search.ts`：日历与搜索两入口新增可选 workflowState（先验已发布状态集、未知 code 报 Unknown workflow state），复用同一谓词实现 §8-5 的交集口径；`csv.ts` 对 export 输入 omit workflowState（导出不新增筛选语义，防静默扩张）。
- `app-schema.ts`：access() 新增可选 missingMessage 参数（默认原值 无权限），仅总览路径传统一文案——其余调用方行为不变。
- `main.ts`/`openapi.ts`：注册 WorkflowOverviewController/Service；OpenAPI 仅登记 GET。
- Web：`workflow-overview.tsx`（新，只读面板：GET 拉取、404 即隐藏并清筛选、清除钮、空态文案）；`main.tsx` 新增独立 overviewFilter（与旧 chip 的 statusFilter 互斥、chip 行为不变），经普通列表/搜索/日历三路与视图・分类・搜索条件取交集，列表刷新时联动重取总览；`workflow-diagram.tsx` 三项扩展全为 opt-in props（counts/selectedStateId/onStateClick/legend），旧面（设定预览・详情图）渲染路径不变，marker 改 per-instance useId（修同页多图重复 ID），节点以 onPointerDown stopPropagation 与背景拖拽分离、支持键盘 Enter/Space 与触摸；`style.css` 新增样式全收在 `.workflow-overview` 作用域；`i18n.tsx` 新增 8 键（日中双语齐备，定名与简报 §3 一致：フローチャート総覧/進行ステータス/通常遷移/差戻し遷移/自己遷移/滞留件数/凡例＋空态）。
- 测试：db 定向新测 xw10-workflow-overview（门三态・归一 404・guest/outsider 负例・草稿隔离・发布切换・权限负例件数・版本钉扎・审计行数）；browser 既有 batch2f 文件扩展 X-W10 段（门关无总览・凡例 6 项・0 件徽标・视图∩状态交集的真实请求参数断言・点选/Space/点触三路开关）。
- `docs/workflow-overview.md`（新）：见 §8-10。

## 2. worktree 未提交改动比对

逐文件 cmp 结果（worktree-vs-candidate.log）：**16/16 与候选逐字节一致**——seg2 系在同一工作树就地修复（seg1 审计对象为修复前状态），无不一致处；落位为纯 ref 移动（reset --hard 至 e42ea8b，零文件内容变化）。

## 3. §8 十条逐项对照

| # | 条款 | 判定 | 证据 |
|---|---|---|---|
| 1 | 门 deferred 面不存在 | PASS | db 定向：工厂态下管理员＋成员端点同为 404 且响应体 deepEqual；browser：启用前 `.workflow-overview` 计数 0。既有三面回归见第 9 条（B2F browser 全过、gate2 workflow 三套件全过）。 |
| 2 | 门 preview 管理员限定 | PASS | db 定向：preview 下成员 404＝同一响应体、管理员 200；门态切换走既有管理面 PUT，租户审计 `feature-gate.state.update` 行数＝3 断言通过。 |
| 3 | 门 available 成员口径 | PASS | db 定向：无应用 ACL 的 outsider 404＝同一体；guest（真实邀请接受流）404＝同一体；有 view 权成员 200。 |
| 4 | 只出已发布图 | PASS | db 定向：草稿改名后总览逐字不变（deepEqual）；发布后 version 1→2 且新名出现。 |
| 5 | 点状态筛选联动 | PASS（附第 6 条注记） | browser：选视图后点节点，真实请求同时带 view＋workflowState＝review，交集结果断言（Included 记录消失/恢复）；同节点重点・Space・tap 三路解除；db 定向：同 code 列表结果集＝[可见记录]。 |
| 6 | 滞留件数口径 | PASS＊（判定变迁，见下） | db 定向：权限负例（creator-only 记录 ACL：他人记录不入成员 count）、0 件状态 count＝0 不隐藏、发布新版后旧记录 count 归 0・新记录入新版 count（版本钉扎实证）。 |
| 7 | 定名与凡例 | PASS | i18n 8 键日中齐备；browser 断言凡例 li＝6；rejected 边定名 差戻し遷移/退回迁移 在 i18n 与 docs 双落。 |
| 8 | 只读性 | PASS | 新增端点仅 GET（代码＋OpenAPI 单登记）；面板无写控件（仅筛选开关/清除）；workflow-settings 不在本批 diff 内；B2F browser 的 designer preview 场景全过。 |
| 9 | 回归 | PASS_WITH_FILING（建议，见 §5） | 定向五件全过；db 全量 902/886/16 失败集对账见 §4；browser 全量 60/56/4＝许可集 3＋DS-4（窄幅 2/2 PASS 销账）；journal 117＝基线（本批 0 迁移）。 |
| 10 | docs 落盘 | PASS | docs/workflow-overview.md 收录 §3.1/3.2/3.3 全表、明文「SuzuBase 自家产品定义…不声称与 kintone 官方名称对应」、§6 三态表全文、首段明文「总览筛选选中态 ≠ 单条记录的当前状态」。 |

＊**§8-6 判定变迁（须主审知悉）**：简报 §8-6 字面要求 count 与「以该状态 code 筛选的列表总数」逐一相等，但 §7 对 count 的定义是钉已发布版本；既有列表 code 谓词（B2-F 交付）跨版本，两者在「旧版同 code 记录存在」时不可恒等——seg1 审计第 3 项已指出此点须合同裁决。候选的处理：count 按 §7 钉版实现；docs「滞留件数与验收对账」节明文把对账集合限定为「同一调用者可见、且钉在当前已发布版本的记录」，并明示既有列表谓词仍按 B2-F code 口径、可返回旧版记录；db 定向的相等断言在钉版集合内成立。本段意见：此系按 §7（API 与数据正本节）优先于 §8-6 字面、且以 docs 明文披露的口径，请主审裁断是否接受；若不接受，需另行裁决列表谓词的版本化（属 B2-F 既有面变更，不在本批范围）。

## 4. 终验数字（候选 e42ea8b，自有栈：PG 16561／API 3125／web 5196／桩 18782）

- 定向 db（seg3-targeted-db.log）：xw10 新测＋batch2f-workflow＋gate2-workflow-definition/repair/runtime 五件 **exit 0 全过**；构建（pnpm -r build，含 typecheck 面）与 migrate-from-empty 在 stackup 内通过，journal 读回 **117**。
- db 全量（seg3-db-full.log）：**902 tests／886 pass／16 fail**。失败集对账：基线 5{P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19}✔全在；对齐 5{W3-04、P4-T5、R5B-04、R5B-08、SG-B-21}✔全在；文件级中止 2{j2-public-forms、sample-guest}（18777 被他线桩 pid 2857482 占用、EADDRINUSE 签名，按既有裁决 ④ 口径记账，ATF-P3-1 续挂）；集合外 4{HYG-B2D-1、R5-14 P1-02、R6B-18、R7-K}——裁断见 §5。候选较基线树 +1 test＝xw10 新测（已过）。
- 对齐复证（seg3-align-*.log，正规配方：fresh DB＋API/worker/测试全程 unset ATTACHMENT_DIRECTORY＋worker 在跑）：r5b（R5B-04✔、R5B-08✔）、p4-t5✔、sg-b-21✔、w3-04✔——**对齐 5 件全 PASS**。同轮 r5b 文件内 R5B-07 一度失败（断言 0≠2），其裁断见 §5。
- browser 全量（seg3-browser-full.log）：**60 tests／56 pass／4 fail**＝许可集{DS-1、Gate 1、B2G-W6}＋DS-4（裁断见 §5）；**扩展后的 B2F browser 测试 PASS（14.5s）**。
- audit-integrity 本体（seg3-audit-integrity.log）：**9 检全 PASS、failures 0**；样本量注记：正式人口 sample 25（seed 0.20261123）、0 problem records（分层排除 staged 0、迁移出处 1 由 check2 代偿 PASS）。
- 迁移：journal **117 条**（stackup 与 suite 两次读回一致），本批 0 迁移✔。

## 5. 集合外失败裁断（窄幅复证，日志 seg3-narrow-*）

| 项 | 全量签名 | 窄幅复证 | 裁断建议 |
|---|---|---|---|
| HYG-B2D-1 | 断言 0≠15（38s，负载下 rollup 未完成） | 同栈单跑 ×2 全 PASS | flake 类销账 |
| R7-K 日历截断 | TimeoutError（12.5s） | 单跑 ×2 全 PASS | flake 类销账（注：候选触及 calendarMonth 入参扩展，本项 2/2 干净通过，回归疑虑解除） |
| DS-4 (ja) | 失败（11.8s） | browser 单跑 ×2 全 PASS（ja/zh 各 32–37s） | flake 类销账 |
| R5B-07 | db 全量通过；对齐轮 r5b 文件内断言 0≠2 一败 | 对齐上下文（fresh DB＋unset＋worker）单跑 ×2 全 PASS | flake 类销账 |
| R5-14 P1-02 | TimeoutError（14.4s） | 单跑 ×3 全 TimeoutError、**零断言失败** | **未自行裁断**（见下） |
| R6B-18 F4 | TimeoutError（58.4s） | 单跑 ×3 全 TimeoutError、**零断言失败** | **未自行裁断**（见下） |

R5-14／R6B-18 说明：两项在 2026-12-13 AI 截断修复合流全量（基线 7220066＋c9c360a 树）中均通过（该轮 13 败清单不含此二项，有据可查）；候选 diff 与其路径无交集（R5-14 测搜索索引构建管理面，候选仅动搜索查询入参与 where 合成；R6B-18 测 automation 租约执行器，候选未触 automation）；本轮全部尝试期间本机 load average 15–26（七线套件并行、node --test 进程 24 个），两项均为对 10s 客户端超时敏感的时序型测试。本段建议：按负载 flake 类销账，并把「合流时在合并树上单跑 r5-search／r6b 两文件复证」列为合流条件，以静默窗口的通过记录补齐证据链；若主审不接受，请回开此二项另行处置——本段不自行判 flake 销账。

## 6. 纪律与状态

正式实例 /opt/suzubase 全程未碰（终验后读回：suzubase-postgres-1 维持原 Exited 态）；测试栈已拆净（API 按确切 PID＋cwd 验属单杀、xw10r-pg 容器已删、3125/5196/18782/16561 四端口读回全空）；全程无 pkill/killall/模式杀进程；未合 main、未 push、未部署。browser 首轮因 5195 被 J4 线 vite 占用（本段起栈后他线才占用）被 exact-PID 纪律正确 ABORT，改 5196 续跑，J4 进程未受任何影响。

**本段总结论建议：PASS_WITH_FILING**——§8 十条中九条干净 PASS、第 6 条附判定变迁待主审裁断、第 9 条附 R5-14/R6B-18 两项合流条件建议；候选可合流，合流条件＝合并树上单跑 r5-search＋r6b 两文件复证（或主审另行裁断）。
