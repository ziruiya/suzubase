# X-S7 merge reconciliation — merged tree (main 4f75c87 + exceed/x-s7 @ c353ff5)

Merge commit: 100bacd (branch exceed/x-s7-merge-20261214, --no-ff)
Candidate verified: 100bacd5711f9c14f46b31e5b6242e4055ef2fef
Pre-merge readbacks: remote main = 4f75c879a55d6731f4bb7cf6f13b330bc31bd1bc (unchanged), candidate tip = c353ff56a634c96f7104f15a6240d76c7b7f4b86.

## Conflicts & intersection semantics (4 conflicts, union-resolved)
- packages/db/migrations/meta/_journal.json: main entries kept verbatim (file re-dump verified byte-identical formatting), X-S7 entry appended as idx 120. See Migrations.
- packages/db/src/index.ts: both export lines kept (appFormVariants + userProfileFields/userProfileValues/ProfileFieldType/ProfileFieldVisibility).
- apps/api/src/openapi.ts: both import lines kept (formVariantsHttp + profileFieldHttp).
- apps/api/src/main.ts: HEAD (main) controller/provider lists kept whole (incl. J5 ConnectorController/ConnectorService) with ProfileFieldAdminController/ProfileFieldMemberController appended to controllers and ProfileFieldService appended to providers; the profile-fields import line auto-merged and verified present.
- Auto-merged schema.ts verified four-way: appFormVariants (J1), connectorConnections (J5), hygiene files-FK/timeoutMs changes, userProfileFields/userProfileValues (X-S7) all present; diff vs main is additive (+60/-1 stat at merge time).
- migration.test.cjs expected-table list carries all of app_form_variants, connector_connections, user_profile_fields, user_profile_values (one occurrence each).

## Migrations (renumber)
- 0118_xs7_profile_fields.sql renamed to 0121_xs7_profile_fields.sql; content byte-identical (md5 1ef68d416a3c7b843073cdde9acb2436 both sides). Journal tag updated to 0121_xs7_profile_fields, idx 120, original `when` preserved. No snapshot file exists for migrations past 0031 in this repo, so no snapshot item required renaming.
- Journal: 121 entries, idx 0..120 continuous.
- Live DB (fresh container, migrate-from-empty): SELECT count(*) FROM drizzle.__drizzle_migrations = 121; user_profile_fields and user_profile_values tables present.

## Harness recipe (per docs/merge-verification-harness.md)
- One env file sourced before stackup (Rule 1); config self-check recorded (xs7merge-config-selfcheck.txt): SITEVERIFY=http://127.0.0.1:18777/siteverify, TURNSTILE_SITE_KEY=test-site-key, ATTACHMENT_DIRECTORY unset throughout (API, worker, tests).
- Rule 3: stackup POSTGRES_PASSWORD vs env ADMIN_DATABASE_URL password compared by SHA-256 hash — match.
- Ports: API 3136 / PG 16486 / Web 5206 / siteverify 18777 / Graph stub 18781 (canonical port, unmodified) / browser turnstile stub 18787. All six verified free before start; teardown verified all six free again, container sbxs7m-pg removed, no stack processes remain (exact-PID + cwd discipline throughout).

## Results (logs: xs7merge-*.log in this directory)
- db full: 945 tests / 938 pass / 7 fail = baseline 5 {P3-C, P3-D, R6C-C1, R6C-C3, SG-A-19} + W3-04 (aligned family) + **G1-09 (OUT OF SET — see adjudication items)**.
- Aligned-5 re-proof (stackup#2 fresh DB, worker running, ATTACHMENT_DIRECTORY unset): W3-04 PASS, P4-T5 PASS, R5B (04+08) PASS, SG-B-21 itself PASS. The r7-guests file exited 1 on two sibling tests (SG-B-23, guest-favorite) — see process incident below; standalone rerun of the whole file with API+worker live: 24/24 PASS (xs7merge-rerun-r7guests2.log).
- X-S7 targeted: db xs7-profile-fields 13/13 PASS in-suite and standalone exit 0; browser xs7-profile-fields-ui PASS (standalone, corrected recipe).
- browser full (corrected recipe, rerun 2): 63 / 58 / 5 fail = allowed set {DS-1, Gate 1, B2G-W6} + **A-M02 and X-W5 browser (OUT OF SET — see adjudication items)**; both pass standalone (xs7merge-rerun-am02.log, xs7merge-rerun-xw5browser.log, exit 0 each).
- audit-integrity (merged tree, live run): exit 0, failures 0.
- API log snapshots: xs7merge-api-log-fullrun.log, xs7merge-api-log-final.log (Rule 2).

## Process incidents (all recorded, none hidden)
1. **stackup#2 API died silently mid-run.** The API started by stackup#2 (pid 1366531, healthy 08:26:43, profile-field routes mapped) vanished without log trace or OOM record at some point during/after the aligned phase; confirmed dead at 08:47 (no listener on 3136). The first browser-full attempt ran against the dead API and was aborted by exact-PID kills of this stack's own runners only; its partial logs are preserved as *-attempt1-deadapi / *-attempt2-partial and are NOT used as evidence. The aligned-phase r7-guests sibling failures (SG-B-23 at 1879ms, favorite at 271ms — fast failures) fall inside the window in which the API died; the file passes 24/24 standalone with a live API. API restarted (new pid, health ok) for all browser-phase evidence.
2. **browserup do_wait wedge (J1-S4-8 family).** browserup bash hung after stub+web were verified live; resolved per the established method by exact-PID kill of the browserup bash itself (pid 1379808, cmdline verified); vite/stub/API unaffected.
3. **First corrected browser rerun lacked the 18777 siteverify stub.** The API's TURNSTILE_SITEVERIFY_URL points at 18777, whose stub the browser phase must provide (the browser j2 test header states this expectation); without it the J2 browser test failed in the full run and standalone. An accept-any stub was started on 18777 (own pid, recorded) and the suite re-run: J2 browser passes. Superseded logs preserved as *-no18777.

## Adjudication items (out-of-set; NOT self-adjudicated — push withheld)
Per the standing rule, failures outside the adjudicated set are reported, not written off by the merge executor. Three items, each with a standalone pass on the same merged tree and a healthy stack:
- G1-09 (db full, gate1-auto-number, 4103ms): standalone rerun exit 0, 1/1 PASS (xs7merge-rerun-g1-09.log).
- A-M02 (browser full rerun 2, track-a-r2, 10350ms): standalone rerun exit 0 (xs7merge-rerun-am02.log).
- X-W5 browser (browser full rerun 2, xw5-external-apps, 4440ms): standalone rerun exit 0 (xs7merge-rerun-xw5browser.log).
Machine load was elevated throughout (1-min load 4.0–5.9; several other lines' stacks active on UMIDORI). The merge branch is committed locally only; push is withheld pending narrow merge-review adjudication of the three items above, following the hygiene-merge precedent.

## Discipline
- Formal instance /opt/suzubase untouched throughout (postgres container remained Exited); no deployment; no product-code changes in the merge tree beyond conflict unions and the migration renumber.

---

## 订正注记（2026-12-14，push 收尾时追加，不改上文原文）

- **定向 db 计数订正（主审 P3-1）**：上文对账中 X-S7 定向 db「13/13」系计数多 1；主审亲数实为 **12/12**（测试文件 12 件、单跑日志 12/12、db 全量内 XS7 12 件全过）。全过实质不变。
- **合流放行**：窄幅复核裁决 MERGE-REVIEW-XS7-20261214.md 结论为放行（3 件集合外失败全件按环境性销账，无附加前置），本分支随本证据提交机械 push 至 main。
