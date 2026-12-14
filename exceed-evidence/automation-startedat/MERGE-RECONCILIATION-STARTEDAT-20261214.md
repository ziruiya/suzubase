# MERGE RECONCILIATION — automation-startedat (queue-final merge, 2026-12-14)

- Merge branch: `exceed/automation-startedat-merge-20261214`, worktree `/root/dev/suzubase-sam`
- Merge commit: `ecb4c92` (--no-ff; parents `df19fa3` + `f80d8bd`)
- Baseline main: `df19fa3a1fb6376944492796953d2afd65d14fd1` (ls-remote verified before ignition)
- Candidate: `exceed/automation-startedat` @ `f80d8bd` (fix `4f5d808` + evidence `f80d8bd`), merge-base `52fac51`
- Review: PASS, no filed defects (`REVIEW-VERDICT-STARTEDAT-20261214.md`)

## Intersection / semantics

- Files changed by candidate vs files changed on main since base `52fac51`: **intersection is empty**.
  Candidate touches only `apps/api/src/automation.ts`, `packages/db/test/p3-c-date-relative.test.cjs`,
  and its own evidence directory. Main-side diff for both code files since base is empty, so the
  merged `automation.ts` and `p3-c-date-relative.test.cjs` are byte-identical to the candidate
  versions (verified by empty `git diff f80d8bd HEAD` on both paths). Merge completed with zero
  conflicts; no product code was modified by this merge beyond the candidate itself.

## Migrations

- Zero migration change: journal file identical to `origin/main` (128 entries, idx 0–127
  continuous, last tag `0128_xw10_governance_chain_templates`).
- Live check on the merge stack (migrate-from-empty): `SELECT count(*) FROM
  drizzle.__drizzle_migrations` = **128**.

## Harness pre-check (mandatory, fail-fast — recorded in `sammerge-fullrun.out`)

PRECHECK PASS before ignition: all 7 `SUZUBASE_CONNECTOR_*` keys present in the API env,
18781 Graph stub live for the db phase, 18777 siteverify stub live for the browser phase with
`SITE_KEY=test-site-key`, MIGRATION account verified `suzubase_migration`, all stack ports free.
J5 connector tests had zero stub-class failures this round.

## Results on the merged tree (candidate `ecb4c92`)

- **db full** (`sammerge-db-full.log`): 984 tests / 976 pass / **8 fail = exact allowed set**:
  baseline 3 {R6C-C1, R6C-C3, SG-A-19} + aligned-5 in-phase {W3-04, P4-T5, R5B-04, R5B-08,
  SG-B-21}. No other failures.
- **Green verification (core of this batch)**: P3-C B1 (both regressions) and P3-D wave3
  appendix-4 item 4 are **green in the db full run**; the new startedAt pinning test is green;
  no P3-C / P3-D failure of any kind. Baseline set contraction 5 → 3 is now in effect on main.
- **Targeted rerun** (`sammerge-targeted-p3c-p3d.log`): p3-c-date-relative + p3-d-wave3,
  **25/25 PASS, exit 0**.
- **Aligned-5 re-proof** (fresh DB #2, worker running, ATTACHMENT_DIRECTORY unset for
  API+worker+tests): W3-04 5/5, P4-T5 2/2, R5B 8/8, SG-B-21 24/24 — all PASS, exit 0.
- **R5B-07**: did not recur (the R5B-07 test itself passed; no claim-competition
  unique-constraint signature). No escalation.
- **browser full** (`sammerge-browser-full.log`): 66 tests / 63 pass / **3 fail = exact
  permitted set** {DS-1, Gate 1, B2G-W6}. **X-W5 external apps tab end-to-end PASS** (stays green).
- **audit-integrity** (`sammerge-audit-integrity.log`): exit 0, failures 0.

## Out-of-set failures

None. No stop-hand event occurred; no flake adjudication was needed or made.

## Discipline

- UMIDORI limits respected (taskset 0-3 + nice, PG 1g/2cpu).
- `/opt/suzubase` never touched; its postgres container remains Exited (4 days) as before.
- No deployment performed.
- Teardown complete: all stack processes killed by exact PID with /proc cwd/cmdline
  verification, `sbsam-pg` container removed, ports 3050/3051/5195/15483/18777/18781/18783
  all free; the other line's 18778 stub was not touched.
- Harness scripts for this round were generated from the sbtm set by path/prefix
  substitution only; env credentials verified byte-identical (only TEST_API_LOG and
  ATTACHMENT_DIRECTORY values differ), stackup POSTGRES_PASSWORD verified identical —
  no global port sed on credential-bearing scripts.
