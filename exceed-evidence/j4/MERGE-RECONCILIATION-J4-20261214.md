# J4 Merge Reconciliation — 2026-12-14

Merge of `exceed/j4` @ 1ce82a2 into main @ 521186b, executed on the
integration branch `exceed/j4-merge-20261214` in worktree
`/root/dev/suzubase-j4m`. **NOT PUSHED** — two out-of-set items from
the full runs are filed below with remedy evidence for narrow
adjudication before push (per standing discipline, the merge agent
does not self-adjudicate out-of-set failures).

## Commit chain (branch top last)

- `a6456a5` merge --no-ff of exceed/j4 (parents 521186b + 1ce82a2)
- mail-pull wiring fix (see §4)
- `fbbadc2` tooling patch: j4-mail-sharing stub-server close (+15 lines,
  test-only; from exceed/tooling-20261214 evidence patch)
- `89f49ab`..`89494fb` evidence commits (C17 series + both j4 verdicts
  + this reconciliation and all merge logs)

Final branch HEAD at reconciliation time: see git log (89494fb before
the reconciliation commit itself).

## 1. Conflicts (6, all union/registry type)

schema.ts (tail restructure — merged file verified as exact union:
clean common prefix + main's J1 appFormVariants block + j4 mail
block; both-side diffs re-verified line by line), feature-gates.ts,
api index.ts, api main.ts (import union + HEAD list append of
MailSharingController / MailRecordController / MailSharingService),
openapi.ts, drizzle _journal.json (rebuilt programmatically).

## 2. Migration renumber 0118–0121 → 0122–0125

- 0118_j4_mail_core → 0122, 0119_j4_mail_ops → 0123,
  0120_j4_mail_transfer → 0124, 0121_j4_mail_limits → 0125.
- Content md5 identical before/after rename (b752f930…, 946e7be7…,
  72115476…, b6099781…).
- Journal: main's 121 entries + 4 appended (j4 original `when` values
  kept) = 125 entries, idx 0..124 continuous. No snapshot files exist
  after 0031, so no snapshot renames were needed.
- Live check: migrate-from-empty on the merge stack, then
  `__drizzle_migrations` count = **125**.
- migration.test.cjs merged automatically; its expected-table union
  includes the j4 mail tables and passed inside the full run.

## 3. Tooling patch verification (j4-mail-sharing hang fix)

Applied on the merge tree as its own commit. Standalone rerun
(`merge-rerun-j4-mail-sharing.log`): the file process **exited on its
own in 73 s**, exit 0, **20/20 pass** — consistent exit code and
subtest results (previously the file hung the whole suite).

## 4. Merge-semantics fix (mail-pull.ts, own commit, 2 lines)

First stackup build failed TS2554 at the J4 worker-side manual
construction site in `apps/api/src/worker/mail-pull.ts`: it used the
pre-J1 signatures (AppSchemaService missing arg 2, RecordService
missing arg 7 FeatureGateService). The signature changes came from
already-merged batches; J4's own tree never exercised this site (its
suites stub the mail-pull dependencies). Fixed to the production
wiring (mirrors worker.ts: `new FeatureGateService()` at both
sites). No other product-code change. Lesson filed: cross-batch
"new required constructor parameter" sweeps must be checked against
the merged tree, not only the candidate tree.

## 5. Full-run accounting (candidate = merge tree)

### db full (`merge-db-full.log`): 966 tests / 949 pass / 17 fail

- Baseline 3: R6C-C1, R6C-C3, SG-A-19 — as registered.
- Aligned 5 in-phase fails: W3-04, P4-T5, R5B-04, R5B-08, SG-B-21 —
  all re-proved PASS under the canonical recipe (§6).
- Expected in-tree product defects: P3-C B1, P3-D appendix-4 item 4 —
  exactly these two in their files, nothing else (fix batch
  exceed/automation-startedat is approved and queued after this
  merge).
- **OUT-OF-SET 7: J5-1..J5-7** — harness omission by this merge: the
  stackup did not start the Microsoft Graph stub on 18781 and the API
  lacked the SUZUBASE_CONNECTOR_* env (all 7 failed fast with
  `ECONNREFUSED 127.0.0.1:18781`, 1.7–38 ms; the merge diff does not
  touch the connector path). Remedy per the established precedent
  (same omission + remedy in the tooling and startedAt batches):
  connector env added, graph stub started, `j5-connectors.test.cjs`
  rerun standalone — **7/7 PASS, exit 0**
  (`merge-rerun-j5-graphstub.log`). **Filed for adjudication.**

### Aligned reproof — two rounds

- The C17-derived fullrun's aligned phase reuses the suite-populated
  DB: W3-04 exit 1 (known populated-DB signature, actual 0 vs
  expected 10), P4-T5 / R5B / SG-B-21 exit 0.
- Canonical fresh-DB reproof (`merge-rerun2-align-*.log`, fresh DB,
  API+worker+tests with ATTACHMENT_DIRECTORY unset, worker running):
  **W3-04 5/5, P4-T5 2/2, R5B 8/8, SG-B-21 24/24 — all PASS.**

### browser full (`merge-browser-full.log`): 64 tests / 58 pass / 6 fail

- Allowed set: DS-1, Gate 1, B2G-W6 — exactly as registered.
- **OUT-OF-SET 3, all remedy-passed standalone:**
  - J5 browser — same connector harness omission as J5 db; rerun
    with connector env + graph stub: **PASS, exit 0**
    (`merge-rerun-browser-j5.log`).
  - J2 browser — the browser phase had no siteverify stub on 18777
    (the J4-line browserup starts only the 18783 stub; other merge
    stacks also run a 18777 stub during the browser phase — see
    sbxw10m-browserup.sh). Rerun with an always-success 18777 stub:
    **PASS, exit 0** (`merge-rerun2-browser-j2.log`).
  - M-05 T08 — waitForFunction 10 s timeout under load (machine load
    3–4.4 throughout, other lines' suites in parallel); standalone
    rerun: **PASS, exit 0** (`merge-rerun-browser-m05.log`).
  All three filed with the J5 item for adjudication.

### audit-integrity (`merge-audit-integrity.log`)

exit 0, failures 0 (sample 25, seed 0.20261123).

## 6. Process incidents (recorded, not hidden)

1. Derived-harness sed accident: `sed s/15481/15482/g` also rewrote
   the digits inside POSTGRES_PASSWORD in the derived stackup,
   causing one migrate 28P01 failure. Password restored
   programmatically from the source script (value never printed;
   md5-verified), container rebuilt, stackup then passed end to end.
   Lesson: never port-sed a script containing credentials.
2. The fullrun's aligned phase is not the canonical fresh-DB recipe
   (inherited from the C17 script); the canonical reproof was run
   separately (§5) and is the record of truth for the aligned 5.

## 7. State

- Production instance /opt/suzubase untouched and stopped throughout.
- Merge test stack torn down after evidence commit (ports
  3050/3051/5195/18777/18781/18783/15482 verified free).
- Push held pending adjudication of the §5 out-of-set items
  (J5 db ×7 as-run; browser J2/J5/M-05 as-run — all with remedy
  PASS evidence attached).
