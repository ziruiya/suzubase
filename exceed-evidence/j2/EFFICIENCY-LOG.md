# J2 EFFICIENCY LOG — external public forms ( exceed/j2 )

Candidates: 2030013 (main build, migration 0117) + 4910041 (inbox cursor
pagination delta). Base: main @ f657b7c. Branch not merged, not pushed.

## What went well
- Recon-first build: every platform seam (FeatureGate registry, SECURITY
  DEFINER token resolution precedent, FileService.reconcile contract,
  persistCreate signature, notification direct-insert precedent) was read
  from source before writing code; no mid-build redesign was needed.
- Directed tests were written against the brief's 13 closing criteria
  one-to-one; all 7 db tests + 1 browser test passed on the first full
  directed run after two small fixes (NestJS POST default 201 in test
  expectations; subtable attachment addressed by subfield id).

## Friction / mistakes (owned)
1. Leftover Turnstile stub: a manually started browser-phase stub on
   18777 was left listening when the full run's db phase began, so
   j2-public-forms.test.cjs failed with EADDRINUSE in the full run
   (orchestration pollution, not a code defect). Clean rerun passed 8/8.
   Lesson: before any db phase, assert 18777 is free (stackup does not
   check it). Also: the sbb4-stub.pid / sbb4-web.pid files both contained
   the same stale pid — never trust the pid files; verify by listener
   PID + cwd/cmdline, which was done for every kill in this batch.
2. Killing the local exec session did NOT stop the remote full run
   (tailscaled session persists). Ground truth was re-read over SSH
   before concluding anything; the run was allowed to finish and only
   its j2-file result was discarded as tainted.
3. browserup hangs at exit in this environment (script bash sits in
   do_wait on its vite child while both ports already serve). Twice
   released by SIGTERM to the exact browserup bash pid after verifying
   stub + web returned 200; vite survived both times. The stack scripts
   themselves were not modified.
4. Alignment re-proof, first attempt: single-file reruns without the
   worker failed W3-04/P4-T5/R5B/SG-B-21. Second attempt with the worker
   up still failed P4-T5/R5B/SG-B-21. The missing ingredient was the
   API restart WITHOUT the ATTACHMENT_DIRECTORY override (default
   attachments root), per the batch4 merge-reverify recipe found in
   /root/dev/sbb4-merge-reverify.sh. Third attempt under the exact
   recipe (fresh stackup DB + aligned API env + worker up) passed all
   four files. Failed attempts are preserved in rerun-align-*.log;
   passing runs in rerun-align2-*.log.
5. Two patch attempts over SSH heredocs were mangled by shell quoting
   (single quotes inside the python source broke the ssh argument).
   Switched to writing patch scripts as files and scp-ing them; no
   partial edits resulted (asserts failed before any write).

## Verification summary
- Full run on 2030013: db 892 pass / 903 tests / 11 fail
  [corrected 2026-12-14, hygiene batch J2-P3-2: this bullet
  originally read "db 781 pass", a figure with no source in this
  batch's evidence; the batch's own db-full.log reports tests 903,
  pass 892, fail 11 (db-full.log lines 9080-9083), and the failure
  enumeration in this bullet accounts for exactly those 11];
  failures = baseline 5
  {P3-C, P3-D, R6C-C1, R6C-C3, SG-A-19} + alignment 5
  {W3-04, P4-T5, R5B-04, R5B-08, SG-B-21} + the tainted j2 file
  (item 1 above). Zero out-of-set failures.
- Browser on 2030013: 57 pass; failures = {DS-1, Gate 1, B2G-W6}
  (baseline exactly). J2 browser test passed inside the suite.
- audit-integrity on 2030013: sample 25 (seed 0.20261123); the only
  FAIL is the known B2B-P3-4 history-vs-revision signature.
  B2B-P3-4 is NOT closed by this batch.
- Delta verify on 4910041: j2 db file 8/8 pass (incl. the new inbox
  pagination test), j2 browser test pass, alignment five re-proved
  PASS under the batch4 recipe (rerun-align2-*.log).
- Migrations: 117 applied from empty (116 -> 117); migration.test.cjs
  expected-table list updated and passing.
- Teardown: worker + aligned API killed by exact PID + cwd; ports
  3020/5192/18777 verified free; production instance /opt/suzubase
  untouched and still stopped.

## Merge round (main: f657b7c + exceed/j2, merge commit ca31a02)
- Pre-checks: origin/main = f657b7c7ada8..., exceed/j2 tip =
  1b6bff107696... (verdict commit on branch), working tree clean.
  Merge --no-ff: zero conflicts. Migration journal = 117 entries
  (last 0117_j2_public_forms); 117 SQL files.
- Merge verification round 1 (script /root/dev/j2merge-verify.sh,
  HEAD ca31a02): db full 910 tests, 899 pass, 11 fail = baseline 5
  {P3-C, P3-D, R6C-C1, R6C-C3, SG-A-19} + alignment 5 {W3-04, P4-T5,
  R5B-04, R5B-08, SG-B-21} + ONE OUT-OF-SET failure: "J2 public
  surface" (merge-db-full.log, merge-targeted.log: 8/9). Browser full
  60 tests, 56 pass, 4 fail = {DS-1, Gate 1, B2G-W6} + ONE
  OUT-OF-SET failure: "J2 browser: anonymous submit lands in the
  inbox" (merge-browser-full.log). Per the verdict wording this is
  an automatic reopen trigger; the executor did NOT self-discharge
  and push is WITHHELD pending main-line adjudication.
- Root cause (executor script defect, not product code): the merge
  script exported TURNSTILE_SITE_KEY only AFTER sbb4-stackup.sh had
  already launched the API, and sbb4-env.sh does not define it, so
  the API ran with no Turnstile site key. Direct evidence: db
  assertion at j2-public-forms.test.cjs:225, actual null vs expected
  test-site-key (the API serves the site key from its own env);
  browser submit never reached the Thanks! state (30s timeout at
  j2-public-forms.test.cjs:92). The candidate-round recipe
  (sbb4-fullrun-j2.sh) exports TURNSTILE_SITE_KEY BEFORE stackup.
- Corrected targeted rerun (evidence only; script
  /root/dev/j2merge-rerun.sh, same merged tree ca31a02, env order
  fixed to mirror sbb4-fullrun-j2.sh): j2 db file + migration 9/9
  PASS (merge-rerun-j2-db.log); j2 browser 1/1 PASS
  (merge-rerun-j2-browser.log).
- Alignment five on the merged tree (Phase C of round 1, fresh
  stackup DB, API without ATTACHMENT_DIRECTORY override, worker up):
  r5b-attachments 8/8, p4-t5-package-binding 2/2, r7-guests 24/24,
  batch3c-performance 5/5, all PASS (merge-reverify-*.log). Prior
  same-recipe re-proofs also on record: searchfix merge round
  (exceed-evidence/searchfix/merge-reverify-r5b-attachments.log) and
  J3 merge round (exceed-evidence/j3/merge-reverify-*.log).
- Teardown (both rounds): API/worker/web/stub stopped by exact PID +
  cwd verification only (no pkill/killall/pattern kills); Turnstile
  stub removed with its stack; ports 3020/15451/5192/18777 verified
  empty; sbb4-pg container stopped and removed. Foreign processes
  untouched (staffagency API on :3101 and its containers verified
  read-only only). Production instance /opt/suzubase untouched and
  still stopped. Nothing deployed.
- Status at log time: merge commit ca31a02 and this evidence are
  committed on local main only; NOT pushed. Awaiting main-line
  adjudication on the round-1 out-of-set failures.
