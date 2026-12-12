# REVIEW-VERDICT-REWORK — 第 4 批（X-C1／X-C2）返工差分快审裁决（2026-12-13）

- 项目：SUZUBASE-BATCH4-REWORK-REVIEW-20261213
- 候选：exceed/batch4 @ ee874c3（返工提交 9e2ff1c＋证据提交 ee874c3）；基准 main@ab91ae9（主审读回未动）
- 原裁决：REVIEW-VERDICT-20261213.md（FAIL 窄返工：B4-P2-1／B4-P2-2／B4-P3-1 本批必修）
- 审查者：主会话派出的独立主审（与施工方分离）；范围冻结＝三件必修项＋返工差分＋直接影响链，不扩围
- **结论：PASS** —— 三件必修项逐项关闭（主审亲读 diff＋亲起栈自跑四份单跑全过），无新立项。**候选可合 main**（合流轮条件见 §五）。部署仍 NOT_AUTHORIZED，不在本裁决范围。

---

## 一、主审亲核清单

亲读：
- 返工提交 9e2ff1c 全 diff（4 文件，+35/−11）：openapi.ts 1 行、people.tsx 19 行、migration.test.cjs 3 行、browser 冒烟 +22 行；证据提交 ee874c3 仅 exceed-evidence 文件（7 件），无夹带。
- 冒烟新增段全文（取消点赞／删评论／删帖三路径断言本体）。

亲跑（UMIDORI 本树自起 sbb4 栈，日志 /root/dev/sbb4rev-*.log，与施工方留档分开）：
- stackup 从零：构建成功、迁移 **116 条**全应用、API health ok。
- gate1-openapi 单跑 **1/1 PASS**（主审自跑，exit 0）。
- migration 单跑 **1/1 PASS**（116 applied、重跑幂等）。
- batch4 db 定向 **7/7 PASS**（B4-01～B4-07 不回归）。
- B4-UI 单跑 **1/1 PASS**（8.8s，与施工方留档 8.4s 同量级，互相印证）。
- 活体 /docs-json 主审自取：见 §二-1。
- 拆栈：API(3020)／vite(5192)／桩(18777) 均按确切 PID＋cwd 验属本树后单杀，sbb4-pg 按名 stop/rm；四端口读回全空、无 sbb4 容器残留；全程无 pkill；正式实例 /opt/suzubase 未碰；候选工作树零改动、HEAD 仍 ee874c3、未 push（无远端分支包含 ee874c3）、未合 main（main 仍 ab91ae9）。

## 二、逐项关闭判定

### 1. B4-P2-1（GF-11）—— ✅ 关闭
- diff：openapi.ts 中 GET /people/files/{fileId} 注册由 `reply: z.unknown()` 改为 `download: [application/octet-stream]`，与仓内下载先例同形态，改动恰 1 行。
- gate1-openapi 主审自跑 PASS（548 live operations with response schemas）。
- 活体亲验：主审自取 /docs-json，该 op 200 content **仅** application/octet-stream，schema＝{type:string, format:binary}，Content-Disposition 头在册；与施工方留档 rework-docs-json-people-files.log 逐项一致。

### 2. B4-P2-2（Web／API 字段名错位）—— ✅ 关闭
- 方向合裁决建议：**改 Web 侧、API 合同零改动**（返工提交未触 people.ts 及任何 API 合同文件）。
- 代码级确认：people.tsx 本地类型删除永不下发的 liked／mine（CommentView／PostView／MessageView）；Post.likedByMe 由 API 原样下发、Web 直读——toggleLike 以 likedByMe 分支 PUT／DELETE、aria-pressed={post.likedByMe}；mine 一律派生：删帖钮 post.authorId === selfId、删评论钮 entry.authorId === selfId（selfId＝session.profile.userId）、线程自他标注 entry.senderId === session.profile.userId。全文件 grep `\.liked\b`／`\.mine\b` 零命中（无残留旧字段消费）。
- 三条 UI 路径（取消点赞、作者删帖、评论作者删评论）渲染与调用现均可达；冒烟已扩覆盖三路径（主审亲读断言本体：点赞 (1)→点→(0)、评论删除后 detached、帖删除后 detached）；B4-UI 主审自跑 PASS 1/1。

### 3. B4-P3-1（migration 清单）—— ✅ 关闭
- migration.test.cjs 预期清单按字母序（password_history 与 permission_audit 之间）补入 11 张 people_* 表；主审与 0116 迁移 SQL 逐名对平：0116 恰 11 个 CREATE TABLE，表名与清单完全一致。
- migration 主审自跑 PASS；自起栈从零 116 条迁移全应用（双证）。

## 三、证据真实性

施工方四份 rework 日志抬头均带返工 hash 9e2ff1c 与时间戳，结果（gate1 1/1、migration 1/1、db 定向 7/7、B4-UI 1/1）与主审自跑结果逐份一致，真实性成立。EFFICIENCY-LOG 返工段的拆栈口径（确切 PID＋cwd、无 pkill、正式实例未碰）与主审本轮实操及读回状态一致。

## 四、新立项

无。返工差分内未见属五种合法来源的新问题；browserup do_wait 楔住属施工方已在 EFFICIENCY-LOG 如实登记的既知环境注记（本轮主审自跑未复现），不立项。

## 五、合流放行与条件

- 候选 exceed/batch4 @ ee874c3 **可合 main**。
- 合流轮条件（沿原裁决口径）：在 main 上复跑 db 全量，fail 须**恰为基线 5**{P3-C、P3-D、R6C-C1、R6C-C3、SG-A-19}，多一即回开本裁决。
- db 全量本审按裁决口径未要求跑（留合流轮）。

---
*裁决完。主审亲跑：stackup 从零 116 迁移、gate1-openapi 1/1、migration 1/1、batch4 定向 7/7、B4-UI 1/1、活体 docs-json 自取；亲读：返工全 diff、冒烟新增段、0116 表清单对平、四份留档日志。*
