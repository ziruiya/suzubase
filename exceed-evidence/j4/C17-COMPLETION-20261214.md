# J4 C17 full-verification completion — 2026-12-14 (executor: C17 continuation agent)

Candidate: exceed/j4 @ 2fc95cd (code 1d0c670). Driver: /root/dev/sbj4c-fullrun.sh
(sbj4c recipe), started 2026-12-14 04:46 JST after the no-concurrent-fullrun
window opened (waiter log /tmp/j4c17-waiter.log). Load at start 3.19/4.82/5.77,
at end 2.57/2.66/2.69. Formal instance /opt/suzubase never touched.

## Headline numbers
- db full: tests 927 / pass 914 / fail 13 (final-db-full.log)
- browser full: tests 61 / pass 58 / fail 3 (final-browser-full.log)
- audit-integrity: exit 0, 9/9 checks PASS, failures 0 (final-audit-integrity.log)
- aligned reverify in driver: P4-T5 PASS, R5B file PASS, SG-B-21 PASS,
  W3-04 fail in-driver (see item A3 for the full chain and fresh-DB PASS)

## db 13-fail reconciliation (itemized, no self-judged flakes)
Baseline 5 — all present, as registered: P3-C (date-relative B1),
P3-D (wave3 item 4), R6C-C1, R6C-C3, SG-A-19.
Aligned 5 — all present in the default-env full run, recipe outcomes:
  A1 P4-T5: driver aligned rerun PASS (final-rerun-align-p4-t5.log)
  A2 R5B-04 + R5B-08: driver aligned rerun, file PASS (final-rerun-align-r5b.log)
  A3 SG-B-21: driver aligned rerun PASS (final-rerun-align-sg-b-21.log)
  A4 W3-04: driver aligned rerun FAIL (122.4s, "closed hour not in hourly
     table, 0 !== 10"); quiet-window rerun on the SAME populated DB at
     load ~2.0 FAIL again, identical signature/duration (122.2s,
     final-rerun2-align-w3-04.log); FRESH-DB aligned rerun (fresh stackup
     DB, same candidate, same recipe) PASS 5/5, W3-04 in 47.2s
     (final-rerun3-align-w3-04-fresh.log) — the hygiene narrow-rerun
     passing profile (46-48s) reproduced. Reading: the test convergence
     window (~120s) vs the worker rollup cycle over the full-suite-
     populated DB; candidate code identical in both outcomes and the
     candidate diff does not touch the rollup path. Counted inside the
     aligned set on the fresh-DB recipe evidence; the populated-DB
     double failure is recorded here verbatim for the reviewer.
File-level 1 — packages/db/test/j4-mail-sharing.test.cjs: all 13 declared
  subtests pass in the log; the file process then lingered on its
  in-process stub servers (this batch documented failure mode) and was
  reaped by exact PID after cwd/cmdline/ppid verification
  (c17-intervention.log). J4 directed criteria C1-C16 were also covered
  by the builder 13/13 directed run (final-j4-directed.log).
Finding F1 (candidate test defect, GOV-D2 twin) — migration.test.cjs
  "all Drizzle migrations run from an empty PostgreSQL database":
  in the full run it died early with PG 42501 (see F2); once F2 was
  corrected it runs the full journal from empty and fails the table-list
  assertion: actual has exactly the 14 J4 mail tables that the expected
  list in migration.test.cjs lacks (mail_accounts, mail_application_grants,
  mail_applications, mail_folders, mail_item_defs, mail_message_files,
  mail_messages, mail_pull_logs, mail_settings, mail_signatures,
  mail_sort_rules, mail_threads, mail_transfer_configs,
  mail_transfer_logs); zero expected tables are missing, i.e. the
  migrations themselves are complete — the candidate test file expected
  list was not updated for this batch new tables (deterministic;
  final-rerun-migration.log). Same shape as governance GOV-D2. NOT fixed
  here (verification-only mandate); goes back with the review package.
Finding F2 (J4-line harness env defect) — P4-fix C4 and the full-run
  instance of F1 both failed with PG 42501 "permission denied for
  database" on scratch databases: sbj4-env.sh AND sbj4c-env.sh set
  MIGRATION_DATABASE_URL user to "suzubase_migrator" while every other
  line env (atfm/sbhyg/sbj5) and the code canonical role (migrate.js
  preamble, p4-fix preamble grants) use "suzubase_migration" (proven by
  sha256 username-hash comparison across env files, no secrets read).
  Grants land on suzubase_migration; connections arrive as
  suzubase_migrator. Corrected copy left at /root/dev/sbj4c2-env.sh
  (only the username differs). With it: P4-fix file rerun 3/3 PASS
  (final-rerun-p4fix.log), and F1 advanced to its real assertion.
Registered separately, NOT closed by this run:
  - R5-14 and R6B-18 both PASSED inside this full run (exclusive window);
    R5-14 quiet-window pass remains a pre-deployment hard gate owned by
    the main line per the X-S7 verdict — recorded, not adjudicated here.
  - HYG-B2D-1 passed in-suite; this run window (04:47-05:49 JST) is
    outside its known JST 00:00-02:00 sensitive window — noted per
    standing instruction.

## browser 3-fail reconciliation
Exactly the allowed set: DS-1, Gate 1, B2G-W6. Nothing else.

## Process incidents during this run (all in logs)
- Waited ~50 min for the no-concurrent-fullrun window (3 other lines
  full suites in flight at handover).
- j4-mail-sharing lingering process reaped by exact PID (above).
- sbj4-browserup.sh bash hung 38 min after finishing its work
  (J1-S4-8 do_wait defect, third recurrence tonight); exact-PID SIGTERM
  on the bash only, stub/vite untouched, browser suite then ran
  (CHECKPOINT-C17-0633.md).
- API log snapshot caveat: the driver truncates sbj4-api.log at the
  browser-phase API restart, so the db-phase API log segment was lost;
  snapshots archived: final-api-log-aligned-phase.log,
  final-api-log-browser-phase.log, final-api-log-w3fresh.log
  (ATF-MR-P3-1 family — harness should snapshot per phase).

## C17 conclusion (executor statement)
The full verification owed for C17 has been executed end-to-end on the
final candidate: db full + aligned recipe reverification + browser full
+ audit-integrity, with every failure itemized above. Two findings exit
with the package: F1 (candidate test defect, deterministic, fix = add
the 14 tables to migration.test.cjs expected list) and F2 (J4-line env
defect, corrected copy on disk). Whether C17 closes with F1 filed is
for the reviewer; with F1 unfixed, migration.test.cjs fails
deterministically on this candidate in any correct-env stack.
