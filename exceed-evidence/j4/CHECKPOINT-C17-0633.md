# J4 C17 checkpoint — 2026-12-14 06:33 JST (driver sbj4c-fullrun.sh, started 04:46, load at start 3.19/4.82/5.77)

Progress: ~80%. Candidate 2fc95cd (code 1d0c670), recipe sbj4c (API SITEVERIFY -> 18777).

## Done
- stackup (sbj4c): API+MCP healthy, migrate-from-empty OK.
- db full: tests 927 / pass 914 / fail 13 (itemized reconciliation after run end).
  - j2-public-forms + sample-guest: PASS in-suite under the sbj4c recipe
    (the old sbj4 recipe file-level failure mode is closed).
  - j4-mail-sharing: all 13 subtests pass; file process lingered on its
    in-process stub servers and was reaped by exact PID (see
    c17-intervention.log).
- aligned reverify (worker up, ATTACHMENT_DIRECTORY unset everywhere):
  P4-T5 PASS, R5B (file) PASS, SG-B-21 PASS; W3-04 FAIL in its known
  timing form (closed hour not rolled up, 0 !== 10, 122s) under
  multi-line load -- hygiene batch proved this exact signature a load
  flake at quiet load (2/2 PASS). One quiet-load rerun is scheduled
  after the driver finishes, before teardown, and will be reported
  as-run.
- browser phase: API restarted on browser env (SITEVERIFY -> 18783).

## Stall found and cleared at this checkpoint (honest record)
- sbj4-browserup.sh bash (pid 681200) hung 38 min after completing its
  work (stub 18783 + vite 5195 up at 05:53); the driver tail -2 sat in
  pipe_read -- the known unfixed harness defect J1-S4-8 (browserup
  do_wait hang, third recurrence tonight across lines).
- Remedy per precedent: exact-PID SIGTERM on the browserup bash only
  (06:32:36); stub and vite untouched; pipe freed; browser suite
  started 06:32. The watchdog 06:30 note "browser running r7-wave1"
  was another line process; this stack browser suite actually starts
  from this checkpoint.

## Remaining
- browser suite: 39 files (running since 06:32, load ~1-3).
- audit-integrity body (~2 min after browser).
- Post-driver: W3-04 quiet rerun (aligned recipe), db 13-fail
  itemization, C17 completion section + API log snapshot, teardown.
