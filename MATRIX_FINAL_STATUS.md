# SuzuBase 2.0.0 — Matrix final status summary (177 items)

Independent final status summary for the 2.0.0 candidate, produced for
FINAL-DOC-01 of the GPT targeted R2 review. Every one of the 177 Matrix
items carries exactly one status; the counts below are the per-item
enumeration in this document, cross-checked against the category sums
of the source ledgers (two independent derivations, same totals).

- Repository / branch: `ziruiya/suzubase` / `ziruiya06-suzubase-2-0-construction`
- Code candidate: HEAD `ea37933` (on top of the R1-reviewed `af34a24`); this summary is committed on top of it.
- Migration journal: 88 entries (`0000`–`0087`).
- Production baseline: **1.9.2 / migration 75** (GPT production sign-off, 2026-12-03, unconditional PASS).
- Upgrade rehearsal 75 → 88 on an isolated copy: tenant/user/member (incl. guest)/space/app counts unchanged, record payloads byte-identical, RLS policy set identical to a fresh 88 database (108 policies).
- Review status: GPT final integration review R1 = REJECT with two P1 code items and one documentation item (marker `suzubase-2-0-final-integration-r1-reject-20261204`); the R2 targeted fixes are implemented in `ea37933`; R2 re-review is pending. This summary does not claim merge or deployment approval.

## Status totals

| Status | Count |
|---|---|
| PARITY_CLOSED | 162 |
| ACCEPTED_DIFFERENCE | 10 |
| DEFERRED | 5 |
| **Total** | **177** |

Cross-check: the Matrix annex ledger parses to 134 PARITY_CLOSED + 28 OPEN
+ 10 ACCEPTED_DIFFERENCE + 5 DEFERRED = 177. The 28 OPEN resolve as:
11 closed by the 22-item reconciliation (four-layer evidence), 11
implemented by batches B1–B6, and 6 disposed by separate construction
(T7 security batch; JS/CSS customization items R3, R4, R6, G6, S5).
134 + 11 + 11 + 6 = 162 PARITY_CLOSED; 162 + 10 + 5 = 177. No item is
left without a status and no item is counted twice.

## M1 disposition (field-level creator)

GPT R1 left `M1_FIELD_CREATOR` as DISPOSITION_PENDING pending the Matrix
source scope. The primary sources decide it as record-level only:

- 177-item checklist, section M: item M1 is `アプリのアクセス権：閲覧/登録/編集/削除/書き出し/アプリ管理 × ユーザー/組織/グループ` (application access rights and their subjects). Creator appears in item M2 (record-level access rights: conditions including 作成者). Field-level access rights are a separate item, M3 (`フィールドのアクセス権：閲覧/編集の主体別制御`), which the R0 final Matrix already judged 追平 (parity) and the annex closes as PARITY_CLOSED.
- Matrix annex, item M1: the R0 downgrade reason is that the application ACL subjects were only user/group/organization, lacking 「作成者」 and 「Everyone」 subjects — an application-ACL subject gap, with no field-level requirement stated.
- Reconciliation report, item M1: the gap is recorded as 「アプリ ACL 主体に「作成者」「Everyone」なし」 (application ACL subjects), and it explicitly notes that record-level field subjects are a different layer, not part of M1.

Conclusion: M1's original scope requires the creator and Everyone
subjects at the application/record ACL layer, which batch B6 implements
(GPT R1: `M1_RECORD_CREATOR: ACCEPTED`). No source requires creator as a
field-level subject; field-level access control is item M3, already
PARITY_CLOSED. M1 is therefore closed as PARITY_CLOSED without a
field-level creator implementation, and no ACCEPTED_DIFFERENCE or
DEFERRED disposition is needed.

## Section A (8 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| A1 | 全体搜索（跨应用） | PARITY_CLOSED | R5结案 rework-r5-closeout-20261130；marker suzubase-r5-04-fix-review-20261130 |
| A2 | 门户公告区 | PARITY_CLOSED | R1结案 brief-rework-r1-v1（R1-08 门户外壳/租户公告）；R4 门户 announcements 组件 |
| A3 | 门户通知区细节（後で読む/絞り込み） | PARITY_CLOSED | FGJ簇结案 rework-r7-w2fgj-closeout-20261202；marker suzubase-r7-w2fgj-code-r4-pass-20261202 |
| A4 | 门户未処理聚合（未处理工作箱） | PARITY_CLOSED | R1结案 brief-rework-r1-v1（R1-04） |
| A5 | 门户空间区 | PARITY_CLOSED | R3结案 brief-rework-r3-v1（空间模型）；R4 门户 space-list 组件 |
| A6 | 门户应用区（收藏/分类筛选） | PARITY_CLOSED | Implemented in B3 on the 2.0.0 construction branch; GPT R1 integration review |
| A7 | 多页门户＋Widget 拼装 | PARITY_CLOSED | R4 施工单 brief-rework-r4-v1；R4 交付事实见预签正本 rework-r5-r7-prefreeze-20261130（A8 复核条） |
| A8 | 门户区域配置 | PARITY_CLOSED | B簇结案 rework-r7-w2b-closeout-20261202；marker suzubase-r7-w2b-code-r3-pass-20261202 |

## Section B (8 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| B1 | 空间公开/私有＋封面 | PARITY_CLOSED | R3结案 brief-rework-r3-v1（R3-01/02 空间模型＋空间设置：可见性/封面预设+上传） |
| B2 | 空间成员管理 | PARITY_CLOSED | R3结案 brief-rework-r3-v1（成员管理：用户/组织含下级/组＋角色） |
| B3 | 空间首页（主题视图＋右侧栏） | PARITY_CLOSED | R3结案 brief-rework-r3-v1（B3/B4 主题帖子） |
| B4 | 空间主题（线程） | PARITY_CLOSED | R3结案 brief-rework-r3-v1；附件部分 SPA簇结案 rework-r7-w2spa-closeout-20261202；marker suzubase-r7-w2spa-code-r1-rework-pass-20261202 |
| B5 | 应用归属空间/更改所属空间 | PARITY_CLOSED | R3结案 brief-rework-r3-v1（R3-03 应用移动 move-space） |
| B6 | 来宾空间 | PARITY_CLOSED | 子门B发布预备 rework-r7-sgb-release-prep-20261201；marker suzubase-sgb-code-r1-final-signoff-20261201 |
| B7 | 空间模板 | PARITY_CLOSED | E簇结案 rework-r7-w2e-closeout-20261202；marker suzubase-r7-w2e-code-r3-pass-20261202 |
| B8 | 空间删除恢复（14 天） | PARITY_CLOSED | R3结案 brief-rework-r3-v1（B-01 空间删除四时点：删除→404→14 天恢复→purge） |

## Section C (7 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| C1 | 空白创建＋表单编辑器 | PARITY_CLOSED | Matrix 正本 R0 终局（R0 后无变更） |
| C2 | 模板目录/应用商城 | PARITY_CLOSED | R1结案 brief-rework-r1-v1（R1-09：三维分类＋≥4 内置模板） |
| C3 | Excel 导入建应用 | PARITY_CLOSED | D簇结案 rework-r7-w2d-closeout-20261202；marker suzubase-r7-w2d-code-r2-pass-20261202 |
| C4 | CSV 导入建应用（向导） | PARITY_CLOSED | D簇结案 rework-r7-w2d-closeout-20261202；marker suzubase-r7-w2d-code-r2-pass-20261202 |
| C5 | 重复利用其他应用（复制应用） | PARITY_CLOSED | R1结案 brief-rework-r1-v1（R1-10） |
| C6 | 模板文件导入/导出 | PARITY_CLOSED | Matrix 正本 R0 终局（超越点清单 C6/X3/X5） |
| C7 | AI 建应用 | DEFERRED | 预签正本 rework-r5-r7-prefreeze-20261130（R7-D/45 项对账：DEFERRED_CONDITIONAL） |

## Section D (24 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| D1 | 单行文本 | PARITY_CLOSED | Implemented in B1 on the 2.0.0 construction branch; GPT R1 integration review |
| D2 | 多行文本 | PARITY_CLOSED | matrix-22-reconciliation-20261203 (four-layer evidence) |
| D3 | 富文本 | PARITY_CLOSED | matrix-22-reconciliation-20261203 (four-layer evidence) |
| D4 | 数值 | PARITY_CLOSED | matrix-22-reconciliation-20261203 (four-layer evidence) |
| D5 | 计算 | PARITY_CLOSED | Implemented in B1 on the 2.0.0 construction branch; GPT R1 integration review |
| D6 | 单选框 | PARITY_CLOSED | matrix-22-reconciliation-20261203 (four-layer evidence) |
| D7 | 复选框 | PARITY_CLOSED | matrix-22-reconciliation-20261203 (four-layer evidence) |
| D8 | 下拉菜单 | PARITY_CLOSED | matrix-22-reconciliation-20261203 (four-layer evidence) |
| D9 | 多选 | PARITY_CLOSED | matrix-22-reconciliation-20261203 (four-layer evidence) |
| D10 | 选择用户 | PARITY_CLOSED | Implemented in B2 on the 2.0.0 construction branch; GPT R1 integration review |
| D11 | 选择组织 | PARITY_CLOSED | Implemented in B2 on the 2.0.0 construction branch; GPT R1 integration review |
| D12 | 选择组 | PARITY_CLOSED | Implemented in B2 on the 2.0.0 construction branch; GPT R1 integration review |
| D13 | 日期 | PARITY_CLOSED | matrix-22-reconciliation-20261203 (four-layer evidence) |
| D14 | 时间 | PARITY_CLOSED | matrix-22-reconciliation-20261203 (four-layer evidence) |
| D15 | 日期时间 | PARITY_CLOSED | matrix-22-reconciliation-20261203 (four-layer evidence) |
| D16 | 链接（Web/电话/邮件） | ACCEPTED_DIFFERENCE | 预签正本 rework-r5-r7-prefreeze-20261130（R7-C：登记关闭 ACCEPTED_DIFFERENCE） |
| D17 | 附件（缩略图 4 档） | PARITY_CLOSED | 第一波结案 rework-r7-wave1-code-final-gpt-20261201；marker suzubase-r7-wave1-code-r1-final-20261201 |
| D18 | 记录编号（系统字段） | PARITY_CLOSED | Matrix 正本 R0 终局 |
| D19 | 创建人（系统字段） | PARITY_CLOSED | Matrix 正本 R0 终局 |
| D20 | 创建时间（系统字段） | PARITY_CLOSED | Matrix 正本 R0 终局 |
| D21 | 更新人（系统字段） | PARITY_CLOSED | Matrix 正本 R0 终局 |
| D22 | 更新时间（系统字段） | PARITY_CLOSED | Matrix 正本 R0 终局 |
| D23 | 字段共通属性（名称/字段代码） | PARITY_CLOSED | matrix-22-reconciliation-20261203 (four-layer evidence) |
| D24 | 字段类型变更 | PARITY_CLOSED | Matrix 正本 R0 终局（超越点清单 D24） |

## Section E (5 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| E1 | 表单拖拽布局 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| E2 | 组合（分组） | PARITY_CLOSED | Matrix 正本 R0 终局 |
| E3 | 标签 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| E4 | 空白栏 | PARITY_CLOSED | C簇结案 rework-r7-w2c-closeout-20261201；marker suzubase-r7-w2c-code-r2-pass-20261201 |
| E5 | 边框 | PARITY_CLOSED | C簇结案 rework-r7-w2c-closeout-20261201；marker suzubase-r7-w2c-code-r2-pass-20261201 |

## Section F (12 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| F1 | 新建/编辑表单与校验 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| F2 | 列表行内编辑 | PARITY_CLOSED | R1结案 brief-rework-r1-v1（R1-01） |
| F3 | 记录删除（软删除） | PARITY_CLOSED | Matrix 正本 R0 终局 |
| F4 | 一括削除（批量删除） | PARITY_CLOSED | R6简报 brief-rework-r6-v1（R6-5/M-03 定版）＋R6结案 rework-r6-closeout-20261201；marker suzubase-r6-190-final-release-20261201 |
| F5 | 记录复制（重复利用） | PARITY_CLOSED | 第一波结案 rework-r7-wave1-code-final-gpt-20261201；marker suzubase-r7-wave1-code-r1-final-20261201 |
| F6 | CSV 导入向导 | PARITY_CLOSED | Implemented in B4 on the 2.0.0 construction branch; GPT R1 integration review |
| F7 | 変更履歴与恢复（戻す） | PARITY_CLOSED | R1结案 brief-rework-r1-v1（R1-07 履歴恢复 UI） |
| F8 | 排他控制（リビジョン冲突） | PARITY_CLOSED | Matrix 正本 R0 终局 |
| F9 | 记录标题 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| F10 | 列表内联编辑开关 | PARITY_CLOSED | R1结案 brief-rework-r1-v1（R1-01 明示 F10 就此交付） |
| F11 | 下書き（草稿） | PARITY_CLOSED | Matrix 正本 R0 终局（超越点清单 F11） |
| F12 | 记录排他锁 | PARITY_CLOSED | Matrix 正本 R0 终局 |

## Section G (9 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| G1 | 视图切换与创建 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| G2 | 筛选运算符 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| G3 | 可排序字段 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| G4 | 视图字段/列宽/列固定 | PARITY_CLOSED | R1结案 brief-rework-r1-v1（R1-02 列宽/首列冻结） |
| G5 | 日历视图 | PARITY_CLOSED | R1结案 brief-rework-r1-v1（R1-03）；月范围端点 R2-05 顺带交付（brief-rework-r2-v1） |
| G6 | 自定义视图（HTML/JS） | PARITY_CLOSED | Disposed by separate construction batch (T7 security / JS-CSS customization), GPT-reviewed |
| G7 | 一覧印刷入口 | PARITY_CLOSED | 第一波结案 rework-r7-wave1-code-final-gpt-20261201（P4 一覧印刷 W1-CODE-03 CLOSED） |
| G8 | 既定（デフォルト）一覧 | PARITY_CLOSED | Matrix 正本 R0 终局（R0 待实查清零落定追平） |
| G9 | 视图级权限 | PARITY_CLOSED | 预签正本 rework-r5-r7-prefreeze-20261130（R6 首审 G9=PARITY/NO_CONSTRUCTION/CLOSED） |

## Section H (11 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| H1 | 条形图 | PARITY_CLOSED | R2结案 brief-rework-r2-v1；marker suzubase-r2-final-signoff-20261130 |
| H2 | 柱形图 | PARITY_CLOSED | R2结案 brief-rework-r2-v1；同上 marker |
| H3 | 折线图 | PARITY_CLOSED | R2结案 brief-rework-r2-v1；同上 marker |
| H4 | 曲线图 | PARITY_CLOSED | R2结案 brief-rework-r2-v1；同上 marker |
| H5 | 面积图 | PARITY_CLOSED | R2结案 brief-rework-r2-v1；同上 marker |
| H6 | 曲面图 | PARITY_CLOSED | R2结案 brief-rework-r2-v1；同上 marker |
| H7 | 饼图 | PARITY_CLOSED | R2结案 brief-rework-r2-v1；同上 marker |
| H8 | 表（集計表） | PARITY_CLOSED | R2结案 brief-rework-r2-v1（R2-02 图表定义保存/管理）；同上 marker |
| H9 | 交叉表 | PARITY_CLOSED | R2结案 brief-rework-r2-v1；同上 marker |
| H10 | 分组集計与图表联动 | PARITY_CLOSED | R2结案 brief-rework-r2-v1（R2-01 Aggregation Planner）；同上 marker |
| H11 | 定期报表 | PARITY_CLOSED | R2结案 brief-rework-r2-v1（R2-04 快照＋站内查看）；同上 marker |

## Section I (5 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| I1 | Lookup 配置 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| I2 | Lookup 搜选/回填 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| I3 | 关联记录列表 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| I4 | アプリアクション（记录动作按钮） | PARITY_CLOSED | R1结案 brief-rework-r1-v1（R1-06） |
| I5 | Lookup 与 API 令牌权限 | PARITY_CLOSED | Matrix 正本 R0 终局（超越点清单 I5/AI-API） |

## Section J (4 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| J1 | 子表本体 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| J2 | 子表可入字段制约 | ACCEPTED_DIFFERENCE | C簇结案 rework-r7-w2c-closeout-20261201；marker suzubase-r7-w2c-code-r2-pass-20261201 |
| J3 | 子表内附件 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| J4 | 子表集計口径 | PARITY_CLOSED | C簇结案 rework-r7-w2c-closeout-20261201；marker suzubase-r7-w2c-code-r2-pass-20261201 |

## Section K (10 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| K1 | 流程启用与状态列表 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| K2 | 状态排序与流程图 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| K3 | 状态动作定义 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| K4 | 执行者四来源 | PARITY_CLOSED | Implemented in B5 on the 2.0.0 construction branch; GPT R1 integration review |
| K5 | 动作条件分支 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| K6 | 会签（全员同意） | PARITY_CLOSED | R6简报 brief-rework-r6-v1（R6-3/M-02 定版）＋R6结案 rework-r6-closeout-20261201；marker suzubase-r6-190-final-release-20261201 |
| K7 | 驳回（退回先前状态） | PARITY_CLOSED | Matrix 正本 R0 终局 |
| K8 | 流程通知到达口径 | ACCEPTED_DIFFERENCE | C簇结案 rework-r7-w2c-closeout-20261201；marker suzubase-r7-w2c-code-r2-pass-20261201 |
| K9 | 流程操作履歴 | PARITY_CLOSED | Matrix 正本 R0 终局（超越点清单 K9） |
| K10 | 一括推进（批量推进） | PARITY_CLOSED | R6简报 brief-rework-r6-v1（R6-3/M-02 定版）＋R6结案；marker 同 K6 |

## Section L (8 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| L1 | 应用级条件通知（5 触发） | PARITY_CLOSED | R6简报 brief-rework-r6-v1（R6-1）＋R6结案 rework-r6-closeout-20261201；marker suzubase-r6-190-final-release-20261201 |
| L2 | 记录级条件通知 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| L3 | 提醒（リマインド） | PARITY_CLOSED | Matrix 正本 R0 终局（超越点清单 L3） |
| L4 | 邮件通知 | PARITY_CLOSED | R6简报 brief-rework-r6-v1（R6-2 邮件批）＋R6结案；marker 同 L1 |
| L5 | 通知既读管理 | PARITY_CLOSED | Matrix 正本 R0 终局（R0 改判追平）；R1-05 实查既有实现完整（brief-rework-r1-v1） |
| L6 | 评论提醒/@提及通知 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| L7 | 桌面通知/移动推送 | PARITY_CLOSED | FGJ簇结案 rework-r7-w2fgj-closeout-20261202；marker suzubase-r7-w2fgj-code-r4-pass-20261202 |
| L8 | 通知去重/整合 | PARITY_CLOSED | R6简报 brief-rework-r6-v1（R6-1/M-01 合并定版）＋R6结案；marker 同 L1 |

## Section M (8 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| M1 | 应用级权限 | PARITY_CLOSED | Implemented in B6 on the 2.0.0 construction branch; GPT R1 integration review |
| M2 | 记录级权限 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| M3 | 字段级权限 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| M4 | 实效权限预览 | PARITY_CLOSED | Matrix 正本 R0 终局（超越点清单 M4） |
| M5 | 类别（分类树） | PARITY_CLOSED | Matrix 正本 R0 终局 |
| M6 | 应用组 | PARITY_CLOSED | R6简报 brief-rework-r6-v1（R6-4）＋R6结案；marker 同 L1 |
| M7 | 权限棚卸し（跨应用） | PARITY_CLOSED | R6简报 brief-rework-r6-v1（R6-4）＋R6结案；marker 同 L1 |
| M8 | 来宾用户体系 | PARITY_CLOSED | 子门B发布预备 rework-r7-sgb-release-prep-20261201；marker suzubase-sgb-code-r1-final-signoff-20261201 |

## Section N (7 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| N1 | 评论本体 | PARITY_CLOSED | Implemented in B5 on the 2.0.0 construction branch; GPT R1 integration review |
| N2 | 评论提及 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| N3 | 评论删除 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| N4 | 変更履歴（字段级差分） | PARITY_CLOSED | Matrix 正本 R0 终局 |
| N5 | 履歴保留开关（無効化） | ACCEPTED_DIFFERENCE | B簇结案 rework-r7-w2b-closeout-20261202；marker suzubase-r7-w2b-code-r3-pass-20261202 |
| N6 | 変更履歴 API/迁移 | PARITY_CLOSED | Matrix 正本 R0 终局（超越点清单 N6） |
| N7 | 评论迁移保真 | PARITY_CLOSED | Matrix 正本 R0 终局（超越点清单 N7） |

## Section O (6 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| O1 | 应用内搜索 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| O2 | 全体搜索结果页 | PARITY_CLOSED | 预签正本 rework-r5-r7-prefreeze-20261130（结果页随门一落地）＋R5结案 rework-r5-closeout-20261130 |
| O3 | 独立条件检索面 | PARITY_CLOSED | FGJ簇结案 rework-r7-w2fgj-closeout-20261202；marker suzubase-r7-w2fgj-code-r4-pass-20261202 |
| O4 | 検索対象字段口径 | PARITY_CLOSED | O4簇结案 rework-r7-w2o4-closeout-20261202；marker suzubase-r7-w2o4-code-r2-pass-20261202 |
| O5 | 搜索权限过滤 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| O6 | 日本語検索挙動 | DEFERRED | 预签正本 rework-r5-r7-prefreeze-20261130（R7-F：PENDING_VERIFICATION 验收型） |

## Section P (9 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| P1 | 附件本体（上限/状态机） | PARITY_CLOSED | Matrix 正本 R0 终局 |
| P2 | 缩略图设定 | PARITY_CLOSED | 第一波结案 rework-r7-wave1-code-final-gpt-20261201；marker suzubase-r7-wave1-code-r1-final-20261201 |
| P3 | 记录印刷 | PARITY_CLOSED | 第一波结案 同上 marker |
| P4 | 一覧印刷 | PARITY_CLOSED | 第一波结案 同上 marker（W1-CODE-03） |
| P5 | CSV 导出 | PARITY_CLOSED | Implemented in B4 on the 2.0.0 construction branch; GPT R1 integration review |
| P6 | Excel 直出 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| P7 | CSV 导入（错误处理） | PARITY_CLOSED | Matrix 正本 R0 终局 |
| P8 | 附件随导出 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| P9 | 容量/公平限流数值 | PARITY_CLOSED | 预签正本 rework-r5-r7-prefreeze-20261130（R7-J：并入 R6 加固 1，R6 验收后登记关闭）＋R6结案（6C 限流严格治理） |

## Section Q (12 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| Q1 | 设定页签（表单/列表） | PARITY_CLOSED | Matrix 正本 R0 终局 |
| Q2 | 视图设定面 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| Q3 | 图表设定面 | PARITY_CLOSED | R2结案 brief-rework-r2-v1（R2-02 图表定义/保存）；marker suzubase-r2-final-signoff-20261130 |
| Q4 | 应用一般设置 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| Q5 | 通知设定集中化 | PARITY_CLOSED | R6简报 brief-rework-r6-v1（R6-1 租户级通知設定面）＋R6结案；marker 同 L1 |
| Q6 | 自定义・整合设定组 | PARITY_CLOSED | R6简报 brief-rework-r6-v1（R6-4 Q6）＋R6结案；marker 同 L1 |
| Q7 | 访问权限设定面 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| Q8 | 高级设置逐项 | PARITY_CLOSED | B簇结案 rework-r7-w2b-closeout-20261202；marker suzubase-r7-w2b-code-r3-pass-20261202 |
| Q9 | アクション設定面 | ACCEPTED_DIFFERENCE | 预签正本 rework-r5-r7-prefreeze-20261130（R7-C：登记关闭 ACCEPTED_DIFFERENCE，预签 M-04 补正） |
| Q10 | 操作管理（维护模式等） | PARITY_CLOSED | B簇结案 rework-r7-w2b-closeout-20261202；marker suzubase-r7-w2b-code-r3-pass-20261202 |
| Q11 | 应用删除与恢复 | PARITY_CLOSED | Q11簇结案 rework-r7-w2q11-closeout-20261201；marker suzubase-r7-w2q11-code-r3-pass-20261201 |
| Q12 | 管理者メモ | PARITY_CLOSED | R6简报 brief-rework-r6-v1（R6-4 Q12）＋R6结案；marker 同 L1 |

## Section R (6 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| R1 | 插件登记（.zip） | ACCEPTED_DIFFERENCE | 范围定稿 scope-decisions-20261130（不做清单第 1 项定稿）；预签正本（R7-H：EXPLICIT_NOT_DO） |
| R2 | 插件设定面 | ACCEPTED_DIFFERENCE | 范围定稿 scope-decisions-20261130；预签正本（R7-H：EXPLICIT_NOT_DO，对象不存在） |
| R3 | JS/CSS 自定义（应用范围/槽位） | PARITY_CLOSED | Disposed by separate construction batch (T7 security / JS-CSS customization), GPT-reviewed |
| R4 | JS/CSS 适用范围 | PARITY_CLOSED | Disposed by separate construction batch (T7 security / JS-CSS customization), GPT-reviewed |
| R5 | 插件市场承接领域 | ACCEPTED_DIFFERENCE | 范围定稿 scope-decisions-20261130（不做清单第 2 项定稿）；预签正本（R7-H：EXPLICIT_NOT_DO） |
| R6 | 自定义禁用（止血） | PARITY_CLOSED | Disposed by separate construction batch (T7 security / JS-CSS customization), GPT-reviewed |

## Section S (6 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| S1 | 移动浏览器表示 | DEFERRED | 预签正本 rework-r5-r7-prefreeze-20261130（R7-I：PENDING_VERIFICATION 真机） |
| S2 | 官方移动 App | ACCEPTED_DIFFERENCE | 预签正本 rework-r5-r7-prefreeze-20261130（R7-I：RECOMMEND_NOT_DO，GPT 附议，登记 EXPLICIT_NOT_DO）；NON-GOALS 节 |
| S3 | 拍照→添付 | DEFERRED | 预签正本（R7-I：PENDING_VERIFICATION 真机） |
| S4 | 移动端流程承認 | DEFERRED | 预签正本（R7-I：同 S3） |
| S5 | 手机专用 JS/CSS 槽 | PARITY_CLOSED | Disposed by separate construction batch (T7 security / JS-CSS customization), GPT-reviewed |
| S6 | 第 2+ 页门户移动不可见 | ACCEPTED_DIFFERENCE | 预签正本 rework-r5-r7-prefreeze-20261130（R7-I：登记关闭 ACCEPTED_DIFFERENCE） |

## Section T (12 items)

| Item | Name | Status | Basis |
|---|---|---|---|
| T1 | 组织/用户管理 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| T2 | 组织管理 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| T3 | 组（ロール）管理 | PARITY_CLOSED | Matrix 正本 R0 终局 |
| T4 | 安全性（IP 制限/SAML） | PARITY_CLOSED | 子门A生产签收 rework-r7-sga-prod-final-gpt-20261202；marker suzubase-sga-191-prod-final-signoff-20261202（UNCONDITIONAL_PASS，1.9.1 已部署） |
| T5 | 监控/审计日志面 | PARITY_CLOSED | R6简报 brief-rework-r6-v1（R6-4 T5）＋R6结案；marker 同 L1 |
| T6 | API 令牌管理 | PARITY_CLOSED | R6简报 brief-rework-r6-v1（R6-4 棚卸＋R6-5 扩展）＋R6结案；marker 同 L1 |
| T7 | OAuth 客户端登记/授权服务器 | PARITY_CLOSED | Disposed by separate construction batch (T7 security / JS-CSS customization), GPT-reviewed |
| T8 | Webhook 设定面 | PARITY_CLOSED | R6简报 brief-rework-r6-v1（R6-4 T8）＋R6结案；marker 同 L1 |
| T9 | 使用情况仪表板 | PARITY_CLOSED | FGJ簇结案 rework-r7-w2fgj-closeout-20261202；marker suzubase-r7-w2fgj-code-r4-pass-20261202 |
| T10 | 系统管理面残差 | PARITY_CLOSED | FGJ簇结案 同上 marker |
| T11 | 一括备份/还原 | PARITY_CLOSED | Matrix 正本 R0 终局（超越点清单 T11） |
| T12 | 试用/契约信息 | PARITY_CLOSED | 预签正本 rework-r5-r7-prefreeze-20261130（R7-J：PARITY_CLOSED 不适用登记） |
