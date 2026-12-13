# X-S7 RESULTS (review package summary)
candidate: 2c8f2fa80f23aaf7d43c19c526ce90102255fe54
commits: 478f93b (feat) + 2c8f2fa (fix: OpenAPI contract registration,
  profileFieldHttp reply schemas, migration.test table list)
branch: exceed/x-s7, base main 4a09963 | NOT merged, NOT pushed
migrations: 1 (0118_xs7_profile_fields.sql); journal total 118

## Directed (final candidate)
- packages/db/test/xs7-profile-fields.test.cjs: 11/11 PASS
- test/browser/xs7-profile-fields-ui.test.cjs: 1/1 PASS

## Full run (candidate 478f93b, functionally identical except OpenAPI fix)
- db: 912 tests / 883 pass / 29 fail
- browser: 61 / 54 / 7
- audit-integrity: exit 0, failures 0 (also re-run on 2c8f2fa: exit 0,
  failures 0, sample 25 seed 0.20261123, check1 PASS)

## Failure reconciliation (all 29 db + 7 browser)
- Baseline 5 db {P3-C, P3-D, R6C-C1, R6C-C3, SG-A-19}: present as expected.
- Alignment 5 {W3-04, P4-T5, R5B-04, R5B-08, SG-B-21}: all PASS under the
  alignment recipe on a fresh stack (final2-align-*.log, align-*.log).
- OpenAPI group 5 files (gate1-openapi, B2B-S2-05, W8-07, NB-G02,
  P4-fix C2): root cause = new routes missing from the OpenAPI contract
  (docs-json 500). Fixed in 2c8f2fa; all 5 files re-proven exit 0.
- migration.test.cjs: table list updated in 2c8f2fa + stack env migration
  user corrected to suzubase_migration; PASS.
- X-W5 db (6 tests): stack env missed SUZUBASE_XW5_ALLOW_LOCAL_ENDPOINTS=1;
  PASS after env fix (align-xw5-db.log exit 0).
- sample-guest, j2-public-forms (db): PASS in the 18777-free window with
  TURNSTILE_SITE_KEY=test-site-key (tail2/tail4 logs).
- password-policy (XS3-07, X-S3), hygiene-rollup, r7-calendar-truncation:
  PASS on rerun (reverify-*.log).
- r6b (R6B-13/18): PASS on fresh stack, default recipe (final2 log exit 0).
- r5-search: R5-01 recovered on warmed DB; **R5-14 still FAILS**
  (TimeoutError, mid-build observation) in every recipe tried. Zero code
  intersection with this batch. Left for narrow-review adjudication.
- Browser out-of-baseline 4 {DS-2, J2, A-M01, X-W5}: all PASS on rerun
  (tail-*.log, tail2/tail3 browser-j2 exit 0).

## Net
Out-of-baseline unresolved: exactly 1 test (R5-14), timing-sensitive,
mechanism documented, no intersection with the X-S7 diff.
