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
- Full run on 2030013: db 781 pass; failures = baseline 5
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
