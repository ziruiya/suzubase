# SEARCHFIX (J3-P3-1) — efficiency / work log
branch: exceed/searchfix, base: main @ e13daa6d15b26fec15cce7b9384f819ae3d85217
executor: Muse direct-write (single run, 2026-12-13)

## Defect
GlobalSearchService (apps/api/src/global-search.ts) attachment LEFT JOIN used
`af.id = split_part(d.doc_key, ":", 2)::uuid` unguarded. PostgreSQL does not
guarantee conjunct evaluation order, so the cast was evaluated on
record/comment documents (comment doc_key is a bare uuid -> split_part 2 is
""), failing the whole global search with
`invalid input syntax for type uuid: ""`. Two sites: the matched-documents
query and snippets().

## Reproduction (repro-before.log)
J3 fixture rebuilt (probe /root/dev/searchfix-repro.cjs): app1 with text +
attachment fields, needle record, uploaded file on a sibling record,
needle comment, second app, reindex. On base code BOTH the session path
and the sbg1_ token path returned 500; the API log carried the exact uuid
error (x2). Note: in the J3 run the session path happened to return 200 —
plan shape depends on table statistics, so the hazard is plan-dependent,
not path-dependent. This run is the stronger form (both paths down).

## Fix (choice and rationale)
Both sites now read:
`af.id = CASE WHEN d.source_kind = "attachment" THEN split_part(d.doc_key, ":", 2)::uuid END`
CASE is the PostgreSQL-documented evaluation-order barrier for exactly
this hazard; non-attachment rows yield NULL and simply do not join, which
is the same outcome the existing source_kind conjunct already intended.
Chosen over doc_key normalization: no index-data migration, no change to
doc_key semantics consumed elsewhere (JS source mapping splits doc_key),
negligible plan impact, two-line diff. No other search behavior touched
(ordering, authorization filters, N1-20 exclusion unchanged).

## Verification
- verify-after-fix.log: same probe after fix — SESSION 200, TOKEN 200,
  result sets byte-identical (needle record with field+comment sources);
  API log uuid errors: 0.
- New regression test packages/db/test/searchfix-search-cast-guard.test.cjs
  (SEARCHFIX-1): formalizes the probe, plus a comment-only query covering
  the snippets() site; asserts both paths 200 and deep-equal result sets.
- mutation-unfixed.log: with the fix reverted the new test FAILS
  (500 !== 200 at the session assertion) — the test pins the defect.
- targeted-suites.log: searchfix 1/1, b2g-seg2-search-token 1/1,
  gate1-search 1/1, gate1-search-isolation 1/1, r5-search 14/14 — all PASS.
- db-full.log: full suite 874 tests, 864 pass, 10 fail = baseline 5
  {P3-C, P3-D, R6C-C1, R6C-C3, SG-A-19} + aligned-condition 5
  {W3-04, P4-T5, R5B-04, R5B-08, SG-B-21} — identical composition to the
  J3 round; the aligned 5 carry PASS re-verifications from the B4 merge
  reverify and J3 rounds under their aligned conditions (fresh DB /
  default attachment root / worker running). Zero new failures; the new
  SEARCHFIX-1 test passes inside the full run.

## Discipline
No merge, no push, no deploy; production instance untouched; stack torn
down by exact PID + cwd verification (API) and container name (sbb4-pg);
no pattern kills. One process note: the first full-suite SSH session
dropped mid-run (exit 255); the suite itself survived server-side and
completed — its log is the db-full.log archived here.

## Merge round (2026-12-13, main-line re-dispatch after J3 merge landed)
- Preconditions re-verified by readback before starting: origin/main =
  local main = 85b66c2 (J3 merge + its evidence pushed), exceed/searchfix
  tip = e84f22e (verdict commit on branch), working tree clean.
- Merge: --no-ff exceed/searchfix into main, zero conflicts, merge commit
  3d33f75. Migration journal still 116 entries (last 0116_batch4_people_messages);
  searchfix adds no migration.
- Merge-tree reconciliation (HEAD 3d33f75, logs merge-db-full.log /
  merge-targeted.log / merge-reverify-r5b-attachments.log in this directory):
  - db full: 902 tests, 892 pass, 10 fail = baseline 5 {P3-C, P3-D,
    R6C-C1, R6C-C3, SG-A-19} + aligned-condition 5 {W3-04, P4-T5, R5B-04,
    R5B-08, SG-B-21} exactly; zero failures outside the allowed set, so
    the verdict condition holds with no reopening. SEARCHFIX-1 passes
    inside the full run.
  - targeted: searchfix + b2g-seg2-search-token + gate1-search +
    gate1-search-isolation + r5-search + j3-mcp-seg1/2/3 (J3 regression
    guard) = 46/46 PASS.
  - aligned 5 single-run PASS: r5b-attachments re-run this round on the
    merged tree under aligned conditions (fresh stackup DB, default
    attachment root, worker up): 8/8 PASS. The other four cite the J3
    merge-round re-verifications on merged tree 948b028 under the same
    recipe (exceed-evidence/j3/merge-reverify-{r5b-attachments,
    batch3c-performance,p4-t5,r7-guests}.log: 8/8, 5/5, 2/2, 24/24 PASS).
- Discipline: test stack torn down by exact PID + cwd verification
  (API/worker) and container name (sbb4-pg stop/rm); ports
  3020/15451/5192/18777 read back empty; no pattern kills; production
  instance /opt/suzubase untouched (containers remain Exited); no deploy.
