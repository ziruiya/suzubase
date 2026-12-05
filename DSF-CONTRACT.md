# DS-F 施工单｜公式函数引擎扩展（2026-12-05）

仓库：ziruiya/suzubase，分支 designer-ds1（基线 f692511）。施工克隆：/opt/suzubase-designer。
背景：引擎真值只有 9 个函数（SUM/AVERAGE/MAX/MIN/COUNT/ROUND/ROUNDUP/ROUNDDOWN/ABS），且全部只接受数值参数（apps/api/src/formula.ts、packages/shared-types/src/fields.ts:64-72）。用户亲令「要加上各种函数」，呈现层只出中日名、不出现 fx 记号与英文主呈现；内部函数 ID 用英文大写。本批把引擎扩到够用：逻辑、文字、日期三类补齐，并为 IF 补上比较运算符。

## 1. 新增函数（内部 ID，共 17 个；总数 9 → 26）

逻辑：
- IF(条件, 真值, 假值)：恰 3 参。条件必须是 boolean 操作数（见 §3），返回被选分支的操作数本身（kind 不变）。
- IFS(条件1, 值1, 条件2, 值2, ...)：偶数个参数、≥2。返回第一个条件为真的值；无一命中 → 空（null）。
- AND(布尔, ...)：≥1 参，全部 boolean → boolean。
- OR(布尔, ...)：≥1 参，全部 boolean → boolean。
- NOT(布尔)：1 参 → boolean。

文字：
- CONCAT(任意, ...)：≥1 参，任意 kind。数字按其规范十进制字符串、boolean 按 true/false、null 按空串拼接，结果为 text。结果长度上限沿用既有 & 运算符的 10,000 字规则（超限 → null）。
- LEFT(文字, 个数)：个数为 ≥0 整数；超长自动截断到全文。
- RIGHT(文字, 个数)：同上。
- MID(文字, 起始, 长度)：起始为 1 基、≥1；长度 ≥0；越界自动截断（起始超全文 → 空串）。
- LEN(文字)：返回 Unicode 码点数（[...str].length），结果为 number。
- CONTAINS(文字, 查找)：子串包含判断 → boolean。查找为空串 → true。

日期（日期/时刻字段在引擎里是 text 操作数，格式 YYYY-MM-DD 或 ISO 时刻字符串）：
- TODAY()：0 参。返回求值时 API 服务器本地时区的当天日期，text 形式 'YYYY-MM-DD'。
- DATE(年, 月, 日)：3 个整数参，必须是真实日历日（2026-02-30 非法）。返回 text 'YYYY-MM-DD'（零填充）。
- YEAR(日期) / MONTH(日期) / DAY(日期)：1 参（日期或时刻 text），返回 number。
- DATEDIF(开始, 结束)：2 参（日期或时刻 text，只取日期部分），返回整数天数（结束 − 开始，可为负），number。

## 2. 比较运算符（新增 6 个，写入 formulaOperators）

'='、'!='、'<'、'<='、'>'、'>='。求值产生 boolean 操作数：
- 两侧都是 number → Decimal 数值比较；两侧都是 text → 码元字典序比较；两侧都是 boolean → 只许 '=' 与 '!='，其余报错。
- 两侧 kind 不一致 → 报错（校验期拦下；运行期与既有类型错误同一处理方式）。
- 任一侧为 null → 结果为空 boolean（null）。

## 3. 类型与空值规则（引擎纪律，不许自行放宽）

- Operand 新增 kind 'boolean'，value 为 'true' | 'false' | null。
- 空值传播：除 CONCAT（null 作空串）外，任何新函数收到 null 参数 → 返回对应结果 kind 的空值；比较运算符同 §2；IF 条件为 null → 结果空（kind 取真值分支的 kind，两分支 kind 不同且条件为 null 时返回 text 空值即可——实现时选一种并在测试中固定）；IFS 全部条件为 null/假 → 空。
- 严格类型：AND/OR/NOT/IF/IFS 的条件必须是 boolean kind，数字/文字直接当条件 → 报错（错误信息形如 "IF requires a boolean condition"）。LEFT/RIGHT/MID/LEN/CONTAINS 的文字参必须是 text kind、计数参必须是 number kind 整数，类型不符 → 报错。日期函数参数必须是可解析的日期 text，不可解析 → 校验期报错、运行期返回空（与既有 ROUND 位数越界的 validating/blank 双轨一致）。
- IF/IFS 分支求值沿用既有急切求值（参数先全部求值再调用）；除零等既有空值约定保证未选分支不抛错——测试须覆盖这一点。
- 参数个数校验在 callFunction 内逐函数执行（与既有 arity 风格一致）；zod schema 的函数 args 改为 min(0)，以便 TODAY() 合法，除 TODAY 外的 0 参由 callFunction 报错（保持既有「SUM() 报错」行为与测试预期）。
- 子表作用域公式自动适用同一求值器，不另做实现。calculateFields 对 boolean 结果按 'true'/'false' 字符串存储（calculation 字段），text 结果沿用既有归一化。

## 4. 呈现层（apps/web 公式编辑器）

- 函数面板新增全部 17 个，按四组陈列：数值（既有 9）、逻辑（IF/IFS/AND/OR/NOT）、文字（CONCAT/LEFT/RIGHT/MID/LEN/CONTAINS）、日期（TODAY/DATE/YEAR/MONTH/DAY/DATEDIF）。每项：中日双语名＋一句话说明（见仓库 FUNCTION-NAME-MAPPING.md，本批同步更新该文件为全 26 个＋运算符全表），点选插入、带参数槽位引导（沿用 DS-1 编辑器机制）。界面主呈现只许中日名，不出现英文函数名与 fx 记号。
- 运算符面板新增 6 个比较运算符按钮，标签以文字为主：中文 等于/不等于/小于/小于等于/大于/大于等于；日文 等しい/等しくない/より小さい/以下/より大きい/以上（可附带 = 等符号作辅助，但文字为主呈现）。
- 双语名与说明（本批定稿，写入映射表）：
  - IF 如果 / もし〜なら；IFS 多条件判断 / 条件で切り替え；AND 并且 / すべて満たす；OR 或者 / いずれか満たす；NOT 取反 / 〜でない
  - CONCAT 拼接文字 / 文字をつなげる；LEFT 取左侧文字 / 左から取り出す；RIGHT 取右侧文字 / 右から取り出す；MID 取中间文字 / 途中から取り出す；LEN 文字长度 / 文字の長さ；CONTAINS 包含文字 / 文字を含むか
  - TODAY 今天 / 今日；DATE 构造日期 / 日付を作る；YEAR 年 / 年を取り出す；MONTH 月 / 月を取り出す；DAY 日 / 日を取り出す；DATEDIF 日期差 / 日数の差
  一句话说明由施工方按此风格补齐中日各一句（说清「拿它干什么」），验收时逐条审。

## 5. 不纳入清单（必须写入 FUNCTION-NAME-MAPPING.md，逐项带理由，不许默默缺席）

- TEXT、YEN、DATE_FORMAT：不纳入——都是显示格式化，归字段显示属性管，不进计算引擎。
- NOW：不纳入——TODAY 已覆盖日期需求；时刻级结果易变、快照不可复现。
- REPLACE、SUBSTITUTE、UPPER、LOWER、TRIM、VALUE：不纳入本批——kintone 公式口径无此组，列为候选，后续按真实需求再议。
- DATEDIF 的年/月单位：不纳入本批——先落天数差（最常用），年月差口径（整年整月算法）另行定义后再加。

## 6. 测试（packages/db/test 新增 dsf-functions.test.cjs，沿用 gate1-schema.test.cjs 的 provision/login/createApp/call 帮助函数风格）

- 每个新函数至少 1 个正例并断言精确快照值；含组合用例：IF(比较+AND)、IFS 多分支与无命中为空、CONCAT(字段&文字常量)、LEFT/MID/LEN 对日文文字列、CONTAINS 真/假、DATE+DATEDIF 定值（DATE(2026,1,1) 与 DATE(2026,1,11) 差 10）、YEAR/MONTH/DAY 取值、DATEDIF(TODAY(),TODAY())=0（唯一允许依赖当日的断言）、IF 未选分支含除零不报错。
- 负例（发布被拦或保存报错，断言错误信息关键字）：IF 数字条件、AND 文字参、LEFT 负数计数、DATE(2026,2,30)、YEAR(非日期文字)、比较两侧 kind 不一致、IFS 奇数个参数、TODAY 带参数、SUM() 0 参仍报错（回归）。
- 全量回归：pnpm test（packages/db/test 全套）＋ web typecheck ＋ web build 必须全过；既有 D5 用例（gate1-schema）不许改断言。

## 7. 交付与纪律

- 在 /opt/suzubase-designer 于 designer-ds1 上施工（基线 f692511），完成后提交并推送 origin designer-ds1；提交信息英文、说明批名 DS-F。
- 改动面应限于：packages/shared-types（函数/运算符枚举）、apps/api/src/formula.ts、apps/web 公式编辑器相关文件、FUNCTION-NAME-MAPPING.md、新增测试文件、DSF-REPORT.md（交付报告：函数清单、语义决定、测试结果）。
- 不碰生产 /opt/suzubase；不改迁移；不改既有 9 函数语义；不放宽任何既有校验。
