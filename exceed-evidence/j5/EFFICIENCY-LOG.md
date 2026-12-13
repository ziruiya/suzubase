# J5 wave 1 — EFFICIENCY-LOG

Construction window: 2026-12-13 23:5x – 2026-12-14 03:0x JST (UMIDORI,
shared with the J1 / X-S7 / X-W10 / J4 parallel lines; load average
peaked at 33 during final verification).

## What went well
- Brief-first construction: the code-surface survey (feature-gates,
  external-apps, automation engine, notifications, schema/migration
  mechanics, test support) was completed before writing code, so the
  implementation landed in one pass per file with no re-surveys.
- Mock-contract design (Graph/Entra stub + mode switchboard) let the
  whole OAuth/failure surface be proven without any real M365 tenant,
  per the brief's deferred-live-verification ruling.

## Friction and countermeasures taken
1. ssh heredoc with single quotes silently stripped quotes in two
   files (env file, schema.ts block). Countermeasure: all code moved
   via local staging files + scp, patches via file-based python
   scripts with asserted anchors. Two unasserted replaces also failed
   silently once (target-method HTTP translation) — every patch after
   that carried count assertions.
2. Three product-side defects were found by the new directed suite
   and fixed in-batch: (a) SYSTEM notifications require a synthetic
   sourceEventId (notifications_dedup_check) — followed the existing
   break-glass/public-form pattern; (b) the monthly step counter SQL
   used the drizzle property name instead of the physical column
   (actions_json); (c) marking a connection expired inside the
   transaction that then rolled back on the rethrown failure — moved
   to a separate post-failure transaction.
3. The full-run harness assumed exclusive machine ownership: the
   stock browserup aborted on foreign stubs (18782 XW10, 18778 B2B)
   and port 5196 was taken by the XW10 web server mid-run. Worked
   around without touching foreign processes: browser phase ran on
   port 5199 with TEST_WEB_URL overridden; siteverify stayed on the
   always-success 18778 stub. One false start (vite without env ->
   API proxy pointed at :3000) was caught by the all-fail signature
   and fixed by restarting vite with the stack env sourced.
4. Verification contention: with 4 lines verifying in parallel, the
   db-full run accumulated timeout-class failures in untouched
   subsystems. Classification method: diff against the clean-main
   reference full run (ai-transport-fix-merge evidence), then
   per-file reruns. All outliers were proven environmental except
   four items still open at wrap-up (below) — every one of them is
   TimeoutError-only or port-blocked, none shows an assertion diff.

## Open at wrap-up (for a quiet-window narrow rerun)
- R6B-18 and R5-14: pass in the clean-main reference run; on this
  stack they fail only with TimeoutError under load 16–33 (3 rounds;
  sibling tests R6B-13, R5-01/09/10 passed in round 3).
- j2-public-forms and sample-guest db files: file-level abort because
  the shared 18777 stub port is held by an orphaned stub from the
  xm1s line (pid 3353185, /tmp/sbb4-turnstile-stub.cjs, no live suite
  behind it at last check). Not this line's process — left in place
  per the exact-PID discipline; the main session can reap it and
  rerun the two files.
