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
