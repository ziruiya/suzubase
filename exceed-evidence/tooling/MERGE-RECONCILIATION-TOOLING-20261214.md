# Tooling batch — merge reconciliation (2026-12-14)

- Base main: 66a9536a19e2ff787d4ee438281deb6f1cd95e79 (ls-remote read back before ignition)
- Candidate: exceed/tooling-20261214 @ 51fd6348dee43394fabaf89e95bf52c4dec4bc21 (verdict PASS_WITH_FILING, REVIEW-VERDICT-TOOLING-20261214.md)
- Merge branch: exceed/tooling-merge-20261214, merge commit 1855e6e6bd06dc64ae9bc223a3e311455da1ca95 (--no-ff)
- Merge shape: zero file intersection between candidate changes and main-side changes since the candidate base (52fac51); merge completed with no conflicts. The seven J1R-P3-1 test files and the X-W5 test in the merged tree are byte-identical to the candidate versions. The candidate construction-point form (AppSchemaService + FeatureGateService second argument) matches the merged tree current signatures (the same form the J4 merge semantic fix 89494fb applied to the worker construction points).
- j4-mail-sharing hang patch: evidence-only in this batch. Its content was already applied to the product test file by the J4 merge (test.after stub-close hook present at j4-mail-sharing.test.cjs:283 in base main); it was NOT re-applied and produced no duplicate change. The merged-tree db full run completed without any file-process hang, re-proving the fix on this tree.
- Run: fullrun started 2026-12-14T11:39:27Z on the merged tree (stack prefix sbtm, PG 15483, API 3050, MCP 3051, web 5195), UMIDORI limits respected (taskset 0-3 + nice, PG 1g/2cpu). /opt/suzubase untouched and left stopped; no deployment.

## Harness pre-check (mandatory, fail-fast) — PASS before ignition

- All 7 SUZUBASE_CONNECTOR_* keys present in the API env.
- 18781 Graph stub started and live for the db phase (probe answered; J5 suites consumed it — zero stub-class failures this run).
- Browser phase: 18777 siteverify stub live (probe returned success JSON) + TURNSTILE_SITE_KEY=test-site-key.
- MIGRATION account verified suzubase_migration (decoded from MIGRATION_DATABASE_URL).
- Ports 3050/3051/5195/18777/18781/18783 all free at pre-check; Rule 3 stackup/env password hash agreement verified before stackup.
- Self-check result: "PRECHECK PASS" recorded at the head of the run log (sbtm-fullrun.out) and summarised here as required.

## Migrations — zero change

- Journal: 128 entries, idx 0-127 continuous, last entry 0128_xw10_governance_chain_templates.
- Live migrate-from-empty on the merged tree: 128 applied; __drizzle_migrations count read back = 128.

## db full (toolmerge-db-full.log): 983 tests, 973 pass, 10 fail — exactly the allowed set

Baseline 3: R6C-C1, R6C-C3, SG-A-19. Expected pre-fix 2: P3-C B1 (date-relative replay), P3-D appendix-4 item 4 (startedAt fix batch not yet merged; both files show no other failure). Aligned 5 in-phase: W3-04, P4-T5, R5B-04, R5B-08, SG-B-21.
No other failures. In particular: zero J5 connector stub-class failures (pre-check effective), the candidate-changed p3-c-admission / p3-c-system-actor / r6a-notifications / r2-charts / p3-a / p3-b / b2b-seg4 files all pass except the registered P3-C B1 item, and R5B-07 (claim-race unique-constraint signature) did NOT recur — r5b-attachments failures are only the aligned 04/08 items, and the aligned rerun is fully green, so no escalation is triggered.

## Aligned-5 re-proof (fresh DB #2, worker up, ATTACHMENT_DIRECTORY unset for API+worker+tests)

- align-w3-04 exit 0, align-p4-t5 exit 0, align-r5b exit 0 (8/8), align-sg-b-21 exit 0 — all PASS (toolmerge-rerun-align-*.log).

## Browser full (toolmerge-browser-full.log): 66 tests, 63 pass, 3 fail — exactly the permitted set {DS-1, Gate 1, B2G-W6}

- **X-W5 carry-over verification (hard condition): PASS.** "X-W5 browser: external apps tab end-to-end" is green on the merged tree with the tightened div.panel-scoped locator (3675ms). The same-signature strict-mode failure did NOT recur, so no re-filing is triggered; the J5-guard merge write-off closes clean.

## audit-integrity (toolmerge-audit-integrity.log): exit 0, failures 0

Sample: 25 formal-population records (seed 0.20261123), 0 problem records.

## Evidence set

toolmerge-db-full.log, toolmerge-rerun-align-{w3-04,p4-t5,r5b,sg-b-21}.log, toolmerge-browser-full.log, toolmerge-audit-integrity.log, api-log-aligned-phase.log, api-log-browser-phase.log (Rule 2 snapshots), REVIEW-VERDICT-TOOLING-20261214.md, this reconciliation.

## Verdict

All reconciliation items inside their allowed sets; X-W5 green; no out-of-set failure; no stop-and-report trigger fired. Cleared for evidence commit + push.
