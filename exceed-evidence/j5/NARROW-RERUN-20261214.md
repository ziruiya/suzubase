# J5 wave 1 — narrow rerun (tail closure), 2026-12-14

candidate: b6e0b379865f9ff45eb8cf0ece6e5d416f9f4598 (exceed/j5 @ b6e0b37)
tree: /root/dev/suzubase-j5 | runner: main-line narrow-rerun agent
scope: re-verification only; no code changed, nothing pushed, production
instance /opt/suzubase untouched.

## 1. Port 18777 stub (was pid 3353185): NOT an orphan at check time; released by its own line; never touched by this run

- 03:02 JST check: pid 3353185 alive, cmdline "node /tmp/sbb4-turnstile-stub.cjs",
  cwd /root/dev/suzubase-xm1s, started 2026-12-14 02:21:53 — the same stack-up
  minute as the xm1s stack vite on 5192 (pid 3353227, cwd suzubase-xm1s/apps/web).
- The J1-rework line had a LIVE browser suite at check time: pid 3448643
  (cwd /root/dev/suzubase-xm1s, started 02:47, file list includes
  j1-form-variants and j2-public-forms browser tests) with fresh child test
  processes at 03:01-03:03. The EFFICIENCY-LOG line "no live suite behind it"
  was true at its last check but no longer true at 03:02.
- Per the exact-PID discipline the stub was NOT killed and the two-file rerun
  was held. At the 03:10 recheck the xm1s suite had exited and the stub was
  gone — released by the owning line's own teardown; port free.
- Later contention (all left untouched): a transient file-level stub from
  another line (bound and gone within seconds, ~03:13), then the X-S7 line's
  stack stub (pid 3566477, /tmp/xs7-turnstile-stub.cjs, cwd suzubase-xs7)
  held 18777 until a natural window opened at 03:22:22 JST, which run3 used.
  No foreign process was killed, signalled, or displaced at any point.

## 2. j2-public-forms / sample-guest (db files): PASS under the canonical recipe

Both files bind their OWN siteverify stub on 18777 (j2-public-forms.test.cjs:24,
sample-guest.test.cjs:33; good-token passes, wrong/bad-token fails) and require
the API to verify against it: TURNSTILE_SITEVERIFY_URL=http://127.0.0.1:18777/siteverify
plus TURNSTILE_SITE_KEY=test-site-key — the canonical recipe in the sbj2r and
sbj3 env files. sbj5-env.sh instead points SITEVERIFY at 18778 (the always-success
sb2b stub — a J5 browser-phase workaround, EFFICIENCY-LOG friction item 3),
which is wrong for these two db files. Three rounds on this stack:

- run1 (logs narrow-j2pf-run1.log / narrow-sg-run1.log): stackup had been
  invoked without the SITE_KEY export that sbj5-fullrun.sh performs before
  stackup, so the API had turnstileSiteKey=null. j2pf 6/8, sg 2/6.
  Harness artifact of this rerun, not evidence about the candidate
  (same trap as the ai-transport-fix narrow rerun).
- run2 (narrow-j2pf-run2.log / narrow-sg-run2.log): SITE_KEY fixed (API env
  read back from /proc/<pid>/environ), SITEVERIFY still 18778. j2pf 7/8,
  sg 2/6. Every residual failure is turnstile-shaped: bad token accepted
  (201/200 instead of 403) because the API asked the always-success stub;
  sample-session cascades followed (401s).
- run3 (narrow-j2pf-run3.log / narrow-sg-run3.log): fresh stack; API restarted
  (own stack, exact PID, cwd verified) with SITE_KEY=test-site-key and
  SITEVERIFY_URL=18777/siteverify, env read back; port window confirmed free.
  RESULT: j2-public-forms 8/8 PASS (wall 26s), sample-guest 6/6 PASS (wall 12s).

Conclusion: the file-level-abort tail is closed. Both files pass in full on
the J5 candidate; the earlier aborts/failures were port contention plus the
18778 siteverify detour in the J5 harness env — no product-code issue.
Suggested filing: a harness note that db-phase runs of these two files need
SITEVERIFY=18777 (sbj5-env.sh's 18778 serves the browser phase only).

## 3. R6B-18 (r6b.test.cjs): 2/2 PASS — flake characterization sustained

- narrow-r6b18-run1.log: PASS, test duration 36,976 ms (loadavg 1m 9.32 at start)
- narrow-r6b18-run2.log: PASS, test duration 25,120 ms (loadavg 1m 8.99)
- Against the full-load failures (63,114 ms / 93,229 ms, TimeoutError only,
  rerun3/rerun4 logs): same test, clean pass twice in single runs on the same
  candidate and stack. Verdict suggestion: load flake, same family as the
  sibling items that already cleared; no assertion difference ever observed.

## 4. R5-14 (r5-search.test.cjs): still TimeoutError-only in single runs — reported as-is, NOT cleared here

- narrow-r514-run1.log: FAIL 12,664 ms, [TimeoutError: The operation was aborted due to timeout]
- narrow-r514-run2.log: FAIL 14,154 ms, [TimeoutError: The operation was aborted due to timeout]
- Zero assertion differences in either run; the signature is identical to the
  full-load failures (rerun4: 18,261 ms, TimeoutError only).
- Mechanism (from source): the shared test client caps every request at
  AbortSignal.timeout(10000) (packages/db/test/support.cjs:60). R5-14 seeds
  1,200 rows and drives the rebuild through the /search/admin/sync request,
  which must finish inside that 10s window — the test's own comment
  (r5-search.test.cjs:621) states this budget explicitly. On this shared box
  (loadavg 1m 8.0-9.6 / 5m ~15.5 during the runs, four other lines verifying
  in parallel) the 1,200-document projection overruns the window even in
  single runs. The test passed in the clean-main reference run on a quieter
  machine state.
- Status: not cleared by this rerun. The evidence (timeout-only signature,
  zero assertion diffs, clean-main pass, explicit 10s budget in the test
  design) supports the load-flake family, but on the current box state the
  item reproduces 0/2, so it is left to the main line to either accept it on
  the reference-pass + signature basis or schedule one more attempt in a
  genuinely quiet window. It is not attributable to the J5 diff (J5 touches
  connectors, not the search rebuild path).

## 5. Discipline record

- No pkill/killall/pattern kills anywhere. Terminations were only this
  stack's own processes: sbj5-down.sh verified kills (API 3522348, graph
  stub 3522557; cycle 2: API 3550437, graph stub 3550499; cycle 3:
  API 3571337, graph stub 3566311) and one API-only restart
  after cwd verification (/root/dev/suzubase-j5).
- sbj5-down.sh correctly ABORTED on two foreign listeners that had taken
  ports 5196/18782 in the meantime (X-W10 line vite and turnstile stub,
  cwd suzubase-xw10) — left running, untouched.
- Foreign stubs/suites (xm1s, xs7, sb2b-18778) never touched.
- Stack fully torn down at the end: sbj5-pg removed, ports 3122/16471/18781
  free, no process with cwd /root/dev/suzubase-j5 remains.
- All runs pinned with taskset -c 0-3 nice -n 10 (UMIDORI limits).

## Log index (this directory)

narrow-r6b18-run1.log, narrow-r6b18-run2.log,
narrow-r514-run1.log, narrow-r514-run2.log,
narrow-j2pf-run1.log, narrow-j2pf-run2.log, narrow-j2pf-run3.log,
narrow-sg-run1.log, narrow-sg-run2.log, narrow-sg-run3.log
