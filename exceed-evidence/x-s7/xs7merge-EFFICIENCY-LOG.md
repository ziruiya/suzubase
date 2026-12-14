# X-S7 merge — efficiency log

candidate: 100bacd5711f9c14f46b31e5b6242e4055ef2fef (merge of main 4f75c87 + exceed/x-s7 @ c353ff5) | run window: 2026-12-14 07:48–09:40 JST (UMIDORI)

- Baseline/candidate verification + worktree + merge + renumber: ~15 min (4 union conflicts, journal rebuilt programmatically with byte-format check).
- Fullrun (install, 2 stackups, db full 945, targeted, aligned-5, browser attempt, audit): ~65 min wall, of which ~25 min lost to two harness incidents (browserup do_wait wedge; stackup#2 API silent death forcing a browser-phase restart from scratch).
- Browser phase needed 3 attempts to reach a valid record: (1) dead API, (2) missing 18777 siteverify stub — a recipe gap in the adapted template (the sbj5m template ran its API against the 18778 always-on stub, so it never had to provide 18777 in the browser phase; the J1m recipe did provide it), (3) corrected recipe — clean allowed-set record plus two standalone-adjudicated extras.
- Standalone adjudication reruns (G1-09, r7-guests, A-M02, X-W5): all PASS, ~15 min total.
- Lesson for the harness doc: the browser phase must start the 18777 siteverify stub whenever the API's TURNSTILE_SITEVERIFY_URL points at 18777; record this alongside Rules 1–3 at the next doc revision.
- Resource discipline held: taskset -c 0-3 + nice -n 10 on all builds/suites, PG container capped 1g/2cpu; no other line's process was touched (two foreign-port/holder checks passed without aborts; the governance line's parallel browser run was identified and left alone).
