# DS-0 存量兼容样本冻结清单

- 冻结日期：2026-12-05
- 冻结人：本线施工协调员
- 位置：`test/designer-compat/`（样本 `samples/*.json`，校验 `validate.cjs`）
- 入口条件对应：方案稿 §10 DS-0 / R2 收敛第 6 条「先用存量应用清单做兼容验证样本，不许先开工再发现装不下」

## 样本清单

| 样本 | 来源 | 字段 | 布局行 | 覆盖特征 |
|---|---|---|---|---|
| showcase-customers.json | 展示实例实机导出（顧客管理） | 14 | 6 | related×2、多字段同行（6+6） |
| showcase-deals.json | 展示实例实机导出（案件・商談管理） | 11 | 5 | lookup、related |
| showcase-invoices.json | 展示实例实机导出（請求管理） | 14 | 7 | lookup×2、全字段入布局 |
| showcase-tasks.json | 展示实例实机导出（タスク管理） | 9 | 5 | lookup |
| showcase-test-nippo.json | 展示实例实机导出（テスト日報） | 2 | 0 | **空布局**（completeLayout 兜底追加）边界 |
| synthetic-group-layout.json | 合成（形状对齐 shared-types） | 9 | 6 | group 分组（groupFieldId）、label/separator 版式元素、同行并列 |
| synthetic-subtable-formula.json | 合成 | 4 | 3 | table 子表（内嵌 calculation）、SUM/ROUND 公式 |
| synthetic-lookup-formula.json | 合成 | 7 | 4 | lookup、related、MAX/COUNT 复合公式 |

展示实例本身没有分组/子表/公式应用（2026-12-05 实查：5 个应用 groups=0、tables=0、formulas=0），故该三类特征以合成样本补齐，形状逐项对齐 `packages/shared-types` 的 FormLayout/TableConfiguration/Formula 定义与真实 lookup/related JSON 结构。

## 校验

`node test/designer-compat/validate.cjs` → **PASSED**（2026-12-05）：全部样本布局引用完整、宽度合法（∈{3,4,6,8,9,12}）、行宽和 ≤12、分组引用合法、公式令牌只用引擎已知函数且引用字段存在。

## 冻结纪律

- 样本文件冻结后不得修改；SHA256 见同目录 `SHA256SUMS`。
- DS-1 起每批验收必须重跑 validate.cjs 且保持全过；新设计器对每份样本须能打开、渲染、保存回读布局等价（字段集合与行结构不丢字段、不改字段 ID）。
- 发现样本不够用时新增样本文件并在本清单追加一行，不改旧样本。
