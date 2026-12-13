# X-S7 EFFICIENCY-LOG
candidate: 2c8f2fa80f23aaf7d43c19c526ce90102255fe54 (final), base build 478f93b62d61da60278e91ea91e8daa19d90d75f
branch: exceed/x-s7 (base main 4a09963) | stack: xs7 (PG 16551, API 3130, Web 5130)
window: 2026-12-13T15:04Z .. 2026-12-13T18:4xZ (JST 2026-12-14 00:04 .. 03:4x)

## What went well
- Directed tests (db 11/11, browser 1/1) passed first try on the feature build.
- Every out-of-baseline full-run failure was root-caused to a named mechanism
  (missing OpenAPI contract registration, missing env switches in the stack
  env file, stale API listener, cross-line 18777 stub contention, recipe
  sensitivity) and re-proven under the recipe each suite historically passes
  with; no failure was waved through as "flake" without a mechanism + rerun.

## Friction / lessons (feed the P3 pool)
1. xs7-stackup.sh lacks the exact-PID port eviction that sbb4-stackup has:
   a stale API from an earlier phase kept answering /health and silently
   served two full phases. Port-eviction by exact PID + cwd check must be
   part of every stackup script. (new P3 candidate: XS7-P3-1)
2. xs7-fullrun.sh piped browserup through `| tail -2`; the vite child wedged
   the pipe and pipefail killed the run mid-way. Script output must go to
   log files, never through pipes that children inherit. (XS7-P3-2)
3. Stack env parity: the xs7 env file initially missed three variables the
   suites require (SUZUBASE_XW5_ALLOW_LOCAL_ENDPOINTS, TURNSTILE_SITE_KEY
   with the exact expected value 'test-site-key', and the MIGRATION_DATABASE_URL
   username suzubase_migration). Each cost one failure cycle. Env files for
   new stacks should be diffed against the union of the suites' expectations
   before the first full run. (XS7-P3-3)
4. Recipe sensitivity is real and suite-specific: r5-search wants the
   default recipe on a warmed DB; W3-04/R5B-08 want a fresh DB + alignment
   recipe (no ATTACHMENT_DIRECTORY, worker up); r6b wants fresh DB + default
   recipe (a running worker perturbs R6B-13). One combined "final re-proof"
   script with two phases resolved all but R5-14.
5. R5-14 remains red in every recipe tried (TimeoutError observing the
   mid-build state) under machine load 10-24 with 4-6 lines running full
   suites concurrently. Zero code intersection with this batch (no search /
   indexer / build-path files in the diff). Filed for the narrow review to
   adjudicate; same family as the existing build-wait timing notes.
6. Cross-line port contention on 18777 (J1/J5 lines' turnstile stubs and
   self-starting suites) blocked re-proofs repeatedly; windows were waited
   out, never preempted.

## Time split (approx.)
- Feature implementation + directed tests: ~35%
- Full run + failure triage + re-proofs: ~55%
- Evidence + packaging: ~10%
