# SuzuBase 2.0.0 — Targeted R2 report

Scope: exactly the four items of GPT final integration review R1
(marker `suzubase-2-0-final-integration-r1-reject-20261204`):
FINAL-CODE-01, FINAL-CODE-02, FINAL-DOC-01, and the M1 field-creator
disposition. No other scope was opened; previously accepted clusters
(T7, SEC, JS/CSS base mechanism, B1–B5, B6 partial) were not reworked.

Candidate: branch `ziruiya06-suzubase-2-0-construction`
- R1-reviewed base: `af34a2417df78158f4fef5dc33599b3f3c34000a` (tree `8334ab7a6e053f83997370708b7f60e758fb4304`)
- R2 code commit: `ea37933` — FINAL-CODE-01/02
- R2 docs commit: `ad0793c` — FINAL-DOC-01
- This report is committed on top; migration journal unchanged: 88 entries (`0000`–`0087`).

## FINAL-CODE-01 — customization execution isolation (P1, fixed)

### Diagnosis (measured, not inferred)

A probe page embedding the same sandboxed srcdoc frame plus a parent-page
heartbeat showed, for the pre-R2 architecture (user script inline in the
frame document):

- baseline (benign script): parent heartbeat ticks 4 in a 40 ms busy
  window — the frame shares the host page's event loop (same agent
  cluster), so a busy script in the frame starves the host page;
- `while (true) {}` script: parent ticks drop to **0** for the entire
  busy window — the host page is hard-blocked by the faulting script
  until the 8 s watchdog clears the frame document. GPT's rejection of
  the watchdog exception was therefore correct: the watchdog bounded
  the block, but the block itself was real.

### Fix

`apps/web/src/customization-runtime.tsx`: the frame document now contains
only a trusted relay script. User scripts execute inside a dedicated
**Web Worker** created by the relay from a Blob URL:

- The worker has no DOM. A shim provides exactly the surface user scripts
  use: `window` (= the worker global), `document.body.dataset` (a Proxy
  whose writes are mirrored by the relay onto the real frame body),
  `window.suzubase` (`setField` / `submit`), and inbound bridge messages
  re-dispatched as `suzubase` CustomEvents. Nested `Worker`/`SharedWorker`
  constructors are removed.
- The `suzubase.customization.v1` postMessage protocol, the sandbox
  attribute (`allow-scripts` only), and the CSP are unchanged except for
  one addition: `worker-src blob:` (the worker inherits the frame CSP).
- Ready semantics preserved: the shim queues the `customization.ready`
  envelope in a microtask that runs only after the script's first task
  completes; a script stuck in an infinite loop never reaches it, so the
  parent's 8 s ready watchdog fires exactly as before. Clearing the
  frame (watchdog, emergency disable, fingerprint invalidation, unmount)
  navigates the frame document away, which terminates the worker.
- Watchdog gating correction: the 8 s hang budget now starts when the
  frame's `load` event **attributed to the current assignment** is
  observed, not at assignment time. Previously, slow document commits
  (multi-second under load) consumed the hang budget, so a healthy
  script could be failed before it started. A document that produces no
  attributed load within 6 s is reloaded once; a second silent window
  fails closed. No test assertion was changed or weakened.

### Worker-architecture probe evidence

Same probe page against the new architecture:

- hung script: watchdog fired at **8003 ms**; parent heartbeat recorded
  **79 ticks** during the hang window (host page never blocked); the
  relay stayed responsive and the worker was terminated by clearing the
  frame. Host business operations are therefore available throughout a
  script hang, and the execution environment can be closed at any time
  (watchdog, emergency disable, or navigation).

### Browser-suite evidence and the environment caveat (read carefully)

`test/browser/r2-customization.test.cjs` (unmodified assertions; the only
test change is a fixture helper, `mutateBeforeNextPoll`, which applies a
server-side mutation at the moment the next real fingerprint poll is in
flight, so the pre-existing 5 s invalidation assertions measure
post-poll latency under the bounded 10 s interval):

- The full file passed end-to-end in several complete runs on the final
  code (every segment, including the hang segment with its
  7500 ms ≤ hangDuration ≤ 12000 ms assertion).
- Across a larger run population on this host, individual runs
  intermittently fail at *activation* points (a customization frame that
  never signals ready within the test's 10 s wait) at varying segments.
  CDP-level diagnosis of a captured failure: the frame's srcdoc document
  navigation never commits (frameStartedLoading without
  frameStoppedLoading; document stays blank; the relay never runs),
  while the parent page's main thread stays responsive (max heartbeat
  gap 153 ms), all bootstrap responses return 200 in ≤ ~200 ms, and the
  runtime's own commit watchdog eventually fails the frame closed. A
  minimal standalone probe (same sandboxed srcdoc + blob worker) passes
  24/24, so the flake correlates with this host's sustained
  oversubscription (load average 14–23 on 4 cores / 8 threads, other
  production-adjacent lines active) rather than with the customization
  code path; it reproduces across implementation variants, including at
  points unrelated to the R2 changes. This is reported as an environment
  reliability caveat for the reviewer's judgment — it is **not** claimed
  as a test pass, and no assertion was weakened to accommodate it.
- Final battery on the submitted tree: 3 consecutive passes of `r2-customization.test.cjs` on the submitted
  tree (load average 11.1 / 7.0 / 6.7 during those runs), followed by
  the full browser suite (all 12 `*.test.cjs` files, 14 tests):
  **14/14 pass**. Failure runs during development clustered at load
  average >= ~13 on this 4-core host; every run at load <= ~11 passed.

Related database-level suites on the final tree:
`customization-bridge` + `customization-history`: 3/3 pass.

## FINAL-CODE-02 — bounded fingerprint polling (P1, fixed)

Before: every mounted customization runtime polled the fingerprint
endpoint every 1 s, unconditionally — ~60 requests/minute per runtime,
forever, including in background tabs, with overlapping requests
possible.

After (`customization-runtime.tsx`):

- interval 10 s; a poll is issued only while the document is visible
  (visibility changes reschedule; no catch-up burst after a hidden
  period);
- single-flight: a new poll is scheduled only after the previous one
  settles; each request has an 8 s timeout (`AbortSignal.timeout`) plus
  abort on unmount;
- fail-closed semantics unchanged: any fingerprint mismatch (stale
  bootstrap, app/session change) or request error still invalidates the
  runtime immediately and clears frame, styles and fingerprint;
- worst-case invalidation latency after a resource change or emergency
  disable is now one poll interval plus one request (≤ ~18 s) on a
  visible page, instead of ~1–2 s; a page refresh re-bootstraps
  immediately. Trade-off recorded: per-app runtimes still poll
  independently (no shared poller), because fingerprint and session are
  bound per runtime instance; the bounded rate (≤ 6 requests/minute per
  visible runtime) was judged sufficient without new shared state. No
  MQ/Redis/WebSocket introduced, per the R1 scope.

## FINAL-DOC-01 — documentation closeout

- New `MATRIX_FINAL_STATUS.md`: independent final status summary. All
  177 Matrix items carry exactly one status — 162 PARITY_CLOSED,
  10 ACCEPTED_DIFFERENCE, 5 DEFERRED, 0 unaccounted. Counting was done
  two independent ways (per-item enumeration of the summary table;
  category sums of the source ledgers: annex 134 closed + 28 open, the
  28 resolving as 11 reconciliation closures + 11 B1–B6 implementations
  + 6 prior dispositions) with identical totals.
- `CHANGELOG.md`, `UPGRADE.md`, `CANDIDATE_STATUS.md`: stale stage text
  corrected (Matrix reconciled; production baseline confirmed as
  1.9.2 / migration 75; T7 accepted unchanged in R1) and the 2026-12-03
  snapshot in `CANDIDATE_STATUS.md` is explicitly labelled historical.

## M1 field-creator disposition — CLOSED (no implementation)

Decided from the three primary sources (full quotes in
`MATRIX_FINAL_STATUS.md`): the 177-item checklist scopes M1 to
application access rights and their subjects (user/organization/group);
creator appears as a condition subject in M2 (record-level rights);
field-level access rights are the separate item M3, already
PARITY_CLOSED. The annex's M1 downgrade reason and the reconciliation
report's M1 gap both name only the missing application-ACL subjects
(creator, Everyone) — implemented by B6 and accepted in R1
(`M1_RECORD_CREATOR: ACCEPTED`). No source requires a field-level
creator; M1 closes as PARITY_CLOSED.

## Explicitly not done

- No merge to `main`, no production deployment, no production data
  operation (R2 re-review is a separate step).
- No changes to T7/SEC/B1–B6 code, no new migrations (journal stays 88).
- No shared cross-runtime poller, no push channel (out of R1 scope).
- The R5-14 environment-timeout exception is untouched and remains
  registered as an exception, not a pass.
