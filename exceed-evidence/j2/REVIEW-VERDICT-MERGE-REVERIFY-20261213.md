# REVIEW-VERDICT-MERGE-REVERIFY — J2 合流条件窄幅复核裁决（2026-12-13）

- 项目：SUZUBASE-J2-MERGE-REVERIFY-20261213
- 对象：本地 main @ 0d0704d（合并提交 ca31a02＋证据提交 0d0704d，未 push）；origin/main = f657b7c（主审 ls-remote 亲读，为本地 HEAD 祖先，push 为快进、6 个新可达提交）
- 原裁决：exceed-evidence/j2/REVIEW-VERDICT-20261213.md（PASS_WITH_FILING），合流条件＝main 上 db 全量失败 ⊆ 基线 5＋对齐 5（对齐附单跑 PASS）、browser 失败 ⊆ {DS-1, Gate 1, B2G-W6}，超出自动回开
- 触发：第 1 轮合流全量出现集合外失败 2 件（db「J2 public surface」、browser「J2 匿名投稿全链」），执行者按裁决停手未 push、未自判，请本复核裁断。范围冻结＝此一件，不扩围；原裁决其余部分不动
- 审查者：主会话派出的独立主审（与施工方分离）
- **结论：认修正重跑证据，附条件放行 push**（条件见 §六）。部署仍 NOT_AUTHORIZED，不在本裁决范围

---

## 一、根因亲核 —— 成立：工装编排缺陷，非合并树代码

1. **脚本顺序（亲读原文）**：合流脚本 /root/dev/j2merge-verify.sh 第 34 行先 `bash /root/dev/sbb4-stackup.sh`（拉起 API），第 39–40 行才 `source /root/dev/sbb4-env.sh` 并 `export TURNSTILE_SITE_KEY=test-site-key`。export 在 API 进程启动之后，只及测试 shell、不及已运行的 API；Phase B browser 与 Phase A 共用同一 API 进程，故两件集合外失败同源。
2. **env 正本（亲读全文）**：sbb4-env.sh 定义 TURNSTILE_SECRET_KEY 与 TURNSTILE_SITEVERIFY_URL，**不定义 TURNSTILE_SITE_KEY**；sbb4-stackup.sh 自身亦只 source 该 env 文件，无其他赋值路径——API 全程无站点密钥成立。
3. **值流（代码亲读）**：apps/api/src/public-forms.ts:493 `turnstileSiteKey: process.env.TURNSTILE_SITE_KEY ?? null`（dist 同行）——公开定义面把 API 进程 env 原样下发；测试 packages/db/test/j2-public-forms.test.cjs:225 断言 `definition.body.turnstileSiteKey === 'test-site-key'`，断言对象是 API 响应而非测试自身 env（测试 shell 彼时已有该 export，仍败——正证败因在 API 侧）。
4. **失败原文三处互证**：merge-db-full.log 失败清单（行 9163 起）actual null vs expected 'test-site-key'；merge-targeted.log（同 Phase A、同一 API）同件同断言再败（9 测 8 过 1 败）——同配置下必败、非偶发；merge-browser-full.log 中 J2 browser 等 'Thanks!' 确认态 30 秒超时（j2-public-forms.test.cjs:92）——站点密钥为 null 时公开页无法完成人机验证、投稿永不达确认态，与根因链一致。
5. **候选轮配方对照**：sbb4-fullrun-j2.sh 第 7 行 export 在 stackup 之前；候选轮该两件均在全量内通过（原裁决 §12 亲核在案）。同一代码、两种 env 顺序、两种结果——因果方向闭合。

## 二、修正重跑亲核 —— 成立

- **配方已改（亲读）**：/root/dev/j2merge-rerun.sh 第 32–33 行 source＋export 在第 37 行 stackup 之前，与候选轮配方同序；脚本头注释对根因的叙述与 §一亲核逐项一致。
- **日志本体**：merge-rerun-j2-db.log 与 merge-rerun-j2-browser.log 抬头 candidate 均为 ca31a02b377e…（全哈希与合并提交一致）、started 2026-12-13T07:40Z（晚于第 1 轮 06:54Z）；db 9/9＝j2 文件 8 件逐名（layers／public surface／submissions／limits／attachments／drift+discard／retention／pagination）＋migration 1 件（117 迁移两遍），exit 0；browser 1/1，exit 0。
- **树同一性**：重跑时 HEAD = ca31a02；现 HEAD 0d0704d 相对 ca31a02 的 diff 恰 10 文件、全为 exceed-evidence/j2 证据（git show --stat 亲核），代码树逐字不变——重跑证据对现待 push 树有效。
- **主审自跑互证**：主审以执行者脚本的只读副本（仅改日志落点至 /root/dev/reviewer-j2mr-*.log，配方逐字未动）在现 HEAD 0d0704d 自起栈复跑：db 9/9、browser 1/1、exit 均 0；拆栈读回四端口（3020/15451/5192/18777）全空、无 sbb4-pg 容器、HEAD 与工作树与跑前逐项一致、正式实例未碰。

## 三、对齐 5 合并树复证亲核 —— 成立

四份 merge-reverify-*.log 抬头均为 ca31a02、明示对齐条件（fresh stackup DB／默认附件根／worker 在跑）：r5b-attachments 8/8（R5B-04、R5B-08 逐名 ✔）、p4-t5 2/2、r7-guests 24/24（SG-B-21 逐名 ✔）、batch3c-performance 5/5（W3-04 ✔）。合流条件「对齐附单跑 PASS」在合并树上满足。

## 四、其余集合构成亲核 —— 逐件对平

- db 全量（merge-db-full.log）：910 测／899 过／fail 11，失败清单逐名对平＝基线 5 {P3-C, P3-D, R6C-C1, R6C-C3, SG-A-19}＋对齐 5 {W3-04, P4-T5, R5B-04, R5B-08, SG-B-21}＋集合外 1 {J2 public surface}。
- browser 全量（merge-browser-full.log）：60 测／56 过／fail 4＝允许集 3 {DS-1, Gate 1, B2G-W6}＋集合外 1 {J2 browser}。
- 集合外恰此 2 件且同因，此外无任何异常；EFFICIENCY-LOG 合流段叙述与上述原日志逐项一致。

## 五、与第 4 批合流复核先例（REVIEW-VERDICT-MERGE-REVERIFY-20261213.md）的异同与裁断依据

**同**：①条件字面被触发→执行者停手不自判→主会话派窄幅复核裁断，程序同型；②放行形态同为附条件放行；③实质标准同为先例 §三的立法意图——「合并不得引入新的真实失败」。

**异**：①第 4 批的基线外 5 件是候选阶段已受领定性的环境伪影在合流轮同型再发，复核主要验「同一性」；本批 2 件是候选轮从未出现的新失败，字面触发更实，故本审不靠同型类推，而是对根因做了脚本行号＋env 正本＋代码值流＋三处日志原文的机理级亲核，并以主审自跑同树复证补强。②第 4 批伪影源于全量工装的既定配方（结构性复现）；本批根因是合流专用脚本 j2merge-verify.sh 一次性的 export 顺序写反，修正配方已在 j2merge-rerun.sh 落位并经双跑（执行者＋主审）验证，不构成结构性复发面（但防呆缺失另立 J2-MR-P3-1）。

**为何不取「整轮重跑后再判」**：两件失败的因果链已在工装侧机理闭合，且同合并树、修正配方下两件均 PASS 并经双跑互证；TURNSTILE_SITE_KEY 的全部消费面只有 public-forms 一处（代码亲核），修正 env 对其余 900 余用例无作用面——整轮重跑（约 910＋60 测）不产生新信息，反而可能引入已知 flake 族的新噪声。故取附条件放行。

## 六、放行条件

1. **证据先行提交**：push 前把本裁决提交上 main（与第 4 批条件 1 同口径：远端历史自带完整对账记录）。
2. **树冻结**：push 的 HEAD 必须是本裁决提交后的 main，且自 ca31a02 起代码树零变更（证据／裁决文件除外）；出现任何代码变更，本放行自动失效、须回开复核。
3. **push 后双路读回**：`git ls-remote origin refs/heads/main` 与本地 HEAD 一致，且 fetch 后 origin/main 日志读回确认合并提交 ca31a02 在列，回报主会话。
4. 部署维持 NOT_AUTHORIZED；生产实例未碰的状态不变。

## 新登记 P3（filing，不阻断）

- **J2-MR-P3-1（工装脚本防呆）**：合流验证脚本的环境前置顺序无防呆——export 晚于 stackup 时 API 静默以缺配置运行，失败形态伪装成产品断言失败，本批靠人工归因才定位。关闭条件：后续合流／全量脚本把全部 export 收敛到 stackup 之前（脚本头注释冻结顺序），或在 stackup 后加 API 配置自检（断言关键 env 已在 API 侧生效）；后续任一批合流证据中见其实装即销项。

---

*裁决完。主审亲核：j2merge-verify.sh／j2merge-rerun.sh／sbb4-fullrun-j2.sh／sbb4-env.sh／sbb4-stackup.sh 脚本原文、public-forms.ts:493 与 j2-public-forms.test.cjs:225 代码原文、merge-db-full／merge-targeted／merge-browser-full 失败清单原文、两份 merge-rerun 日志、四份 merge-reverify 日志、EFFICIENCY-LOG 合流段、git 树与远端读回；主审亲跑：修正配方同树复跑 db 9/9＋browser 1/1（/root/dev/reviewer-j2mr-*.log）＋拆栈读回。*
