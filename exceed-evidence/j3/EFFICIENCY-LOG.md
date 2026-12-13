# J3 EFFICIENCY-LOG (2026-12-13, candidate e14c207)

## What was built
- MCP gateway as the third API entry point (`apps/api/src/mcp.ts`,
  `mcp-auth.ts`, `mcp-tools.ts`): stateless Streamable HTTP, official
  SDK 1.32.2, 29 tools equivalent to the official kintone local MCP,
  all adapters over the existing service layer.
- Credentials: OAuth (sbo1_) primary / sb1_ secondary / sbg1_
  search-only; grading enforced at call time; FeatureGate `j3-mcp`
  (factory deferred); compose `mcp` service; `docs/mcp.md`.
- 0 migrations (116 unchanged, confirmed in every stackup).

## Verification numbers
- New suites: seg1 11/11, seg2 8/8, seg3 9/9 (28 total), also green
  inside the full run.
- Full db: 901 tests, 891 pass, 10 fail = baseline 5 {P3-C, P3-D,
  R6C-C1, R6C-C3, SG-A-19} + 5 aligned-condition extras {W3-04,
  P4-T5, R5B-04, R5B-08, SG-B-21}; all 5 re-proved PASS under aligned
  conditions (fresh DB, default attachment root, worker up) in
  merge-reverify-*.log. R5B-07 flaked once in reverify round 1 and
  passed round 2 (8/8) — same two-round profile as batch 4.
- Full browser: 59 tests, 56 pass, 3 fail {DS-1, Gate 1 (baseline),
  B2G-W6}. B2G-W6 fails with the identical signature (31.6s, same
  locator timeout) in batch 4's own merge-tree full run
  (exceed-evidence/batch4/browser-full.log, which had a 4th failure,
  X-W5, that passes here): zero new browser failures from J3.
- audit-integrity tool (--sample 25, seed 0.20261123):
  history-vs-revision 17 problem records of 25 sampled
  (formal population; 60 staged excluded) = the B2B-P3-4 signature,
  NOT closed by this batch; all other checks PASS; the
  p4-fix-audit-strata test passes 1/1.
- Official SDK client probe against the final candidate: initialize
  OK, 29 tools listed, get-records round trip, grading refusal as
  tool error (sdk-probe.log).

## Findings filed for the parent line
- J3-P3-1 (product bug, pre-existing, NOT in J3 scope): the
  GlobalSearchService search SQL evaluates
  `split_part(d.doc_key, ':', 2)::uuid` in the attachment LEFT JOIN
  for non-attachment documents depending on planner join order;
  with two+ apps, a comment document and an attachment field in the
  ACL field set, token-context search returns 500
  (`invalid input syntax for type uuid: ""`). Reproduced over pure
  REST (sbg1_ GET /search/global -> 500; session search -> 200).
  The J3 rate-limit test was re-pointed at get-apps so the suite
  does not depend on the defective path.
- J3-P3-2 (test-infra observation): sbb4-browserup.sh can deadlock
  in bash do_wait on its backgrounded vite child when driven through
  a pipe (this run unblocked it by killing the browserup bash by
  exact PID after verifying web/stub healthy; vite survived as an
  orphan and the browser phase completed).

## Process notes
- Three interpretation/deviation points are documented in docs/mcp.md
  and were frozen before coding: tools/list always returns 29
  (grading at call time, so denials are auditable); add-app uses
  AppSchemaService.createApp (the brief's mapped service is the
  file-import path and cannot create by name alone); no upload tool
  (brief section 3.1 freezes the 29-tool set; attachments are
  written by referencing existing fileIds).
- Test stacks (sbj3 3030/3031/15461, sbb4 full-run stack) torn down;
  0 listeners remain; the production instance was never started.

## Merge reconciliation (2026-12-13, merged main 948b028)
- Precondition note: the shared xm1s tree was occupied by the
  exceed/searchfix branch work (uncommitted changes plus its full db
  run) when this merge task started, despite the brief expecting a
  separate copy. Nothing of searchfix was touched; the merge waited
  until that work committed (541f874 + 860068b) and its test
  processes exited, then re-verified ground truth before switching
  branches (origin/main e13daa6, exceed/j3 tip 18b5f34, tree clean).
- Merge: main --no-ff exceed/j3, zero conflicts, merge commit
  948b028. Migration journal still 116 entries (J3 adds none);
  stackup migrate-from-empty also counted 116 applied.
- Phase A (fresh stackup, normal env): J3 targeted suites 28/28
  pass (merge-j3-targeted.log); migration single-file pass, 116
  unchanged (merge-migration.log); db full 901 tests / 891 pass /
  fail 10 = baseline 5 {P3-C, P3-D, R6C-C1, R6C-C3, SG-A-19} +
  aligned 5 {W3-04, P4-T5, R5B-04, R5B-08, SG-B-21}, nothing
  outside the allowed set (merge-db-full.log).
- Phase B (fresh stackup, aligned env: default attachments root,
  worker up): single-file reverifies on the merged tree all pass --
  r5b-attachments (R5B-04/R5B-08), batch3c-performance (W3-04),
  p4-t5 (P4-T5), r7-guests (SG-B-21), each fail 0
  (merge-reverify-*.log, headers carry candidate 948b028).
- Phase C (fresh stackup + browserup): browser full 59 tests /
  56 pass / fail 3 = {DS-1, Gate 1, B2G-W6}, exactly the allowed
  set (merge-browser-full.log).
- Verdict merge conditions met in full; no excess failure in any
  set, so no reopen. Teardown: API/worker/vite/stub stopped by
  exact PID with cwd verification (no pattern kills), sbb4-pg
  container removed, ports 3020/5192/18777/15451 all read back
  free. Production instance /opt/suzubase never touched.
