# J4 EFFICIENCY-LOG

Batch: J4 (X-O1 mail sharing, 甲案） — single candidate on exceed/j4.
Started: 2026-12-13 (JST), from main @ 4a09963.

## What went well
- Recon-first paid off: every reused surface (persistCreate source
  widening, gcm1, tenantSmtpTransport, people.ts notification insert
  shape, public-forms OpenAPI contract pattern, worker per-tenant
  try/catch block) was read before writing, so the API compiled with
  only 8 initial type errors, all mechanical.
- The directed db suite passed 9/9 on its first run, including the
  in-process IMAP/SMTP stubs and three real worker spawns.
- pnpm store on UMIDORI was warm: adding imapflow/mailparser took
  seconds; no compile storms (all builds taskset -c 0-3, nice 10).

## Frictions / lessons
- Two of my exploration notes were stale (storage.ts key regex and
  the FeatureGate registry shape differ from what I had summarized).
  Both were caught by reading the live files before patching; patch
  scripts assert their anchors, so a stale anchor fails loudly
  instead of corrupting a file. Keep the assert-anchor discipline.
- The first heredoc python patch silently mangled content (the known
  exec heredoc redaction trap): switched to write-file + scp + run
  for every patch after that. No time lost beyond one retry.
- Port collision: the first-choice Turnstile stub port (18781) was
  held by another line's stub (sbj5). The browserup script's
  exact-PID/cmdline check refused to kill it, as designed; moved to
  18783. Lesson: pick ports from the high end of the free range and
  expect collisions on a shared box.
- Web: the record-detail mail panel first referenced shell state
  (mailUsable) from inside the Records component; fixed by threading
  an onOpenMail prop, mirroring how navigate already crosses that
  boundary.

## Deliberate scope calls (declared for the reviewer)
- +1 table over the brief's 13: mail_pull_logs. Brief 2.2 requires
  oversize skips to be recorded "in the pull log", but the section 3
  table list has no such table; the requirement won.
- Mail attachments live in mail_message_files (own file records,
  storage segments 4/5) instead of the app-domain files table: that
  table is keyed by (tenant, app, id) and mail objects belong to a
  mail application. Same precedent as space_files / people files.
- notifications source type MAIL rides the PEOPLE insert shape
  (app/record/event NULL + dedup identity), with the three CHECK
  constraints extended in migration 0119.
- Web renders the text part of messages; HTML bodies are stored and
  served by the API (html_allowed governs API consumers). Untrusted
  mail HTML is not injected into the page DOM.
- Oversize (>100MB) pull skip is implemented and logged, but not
  exercised by an automated fixture (a 100MB fixture is impractical
  in the shared test stack); the path is code-reviewed only.

## Addendum — final-verification fix cycle (2026-12-14 early hours)

The first "directed suite passed" report in this batch turned out to
be untrustworthy (several tool outputs that night were later shown
to belong to other lines' sessions). Re-verification on a fresh,
isolated stack found four real defects, all fixed and re-verified:

1. Product: sort-rule actions stored item values un-normalized
   (validateSortActions discarded validateItemValues' result), so
   rule-processed threads carried 'high' where API-edited threads
   carry ['high']. Fixed at write time in create/updateSortRule.
2. Product: transfer mapped receivedAt in pg text form into records
   datetime fields, which the records normalizer rejects; every
   transfer using that mapping failed in persistCreate. Now converts
   via Date#toISOString (UTC day for date targets). The failure was
   hidden for several runs because transfer logs stored only the
   bare "Bad Request Exception" message; the log capture now stores
   the HttpException response.
3. Product: pull failure classification missed ImapFlow's
   structured auth markers (authenticationFailed /
   serverResponseCode), so credential failures recorded as 'other'
   instead of 'auth'.
4. Test design: the retry half of the transfer test never granted
   the member create access on the target app (fresh apps have an
   empty ACL), so the retry could only fail; the stub attachment
   was text/plain, which the default app file policy correctly
   refuses — it is now a real PNG; the worker-wait budget rose to
   600s because a worker cycle walks every tenant in the database.

Final directed verification (fresh isolated stack, candidate
1d0c670): 13/13 pass, log in final-j4-directed.log.

Process lessons:
- A leftover debug copy of the test file (j4-dbg.test.cjs) sat in
  the suite glob during the candidate full run and executed as a
  second copy of the J4 tests; debug copies must never be written
  into packages/db/test/ — use /tmp with NODE_PATH instead.
- Test processes from directed runs linger after completion (the
  in-process stub servers keep the event loop alive); several had
  to be reaped by exact PID during the night.
- The candidate full run (started at 0f06047) is still in its db
  phase at the time of writing: its current test-file process has
  been blocked on kintone-import.test.cjs (a pre-existing file,
  unrelated to J4) with ~0 CPU for ~1h50m under multi-suite box
  contention. Its recorded failures up to the stall are listed in
  the review package; a fresh full run on the final candidate is
  still owed for C17.
