# DS-F formula function expansion

Implemented from the frozen [DSF contract](DSF-CONTRACT.md) on `designer-ds1`, starting at `f692511`.

## Contract coverage

| Section | Delivery |
|---|---|
| 1. Functions | Added 17 logic, text, and date functions to the existing evaluator. The nine numeric functions retain their existing execution path. |
| 2. Comparisons | Added six postfix operators, with Decimal numeric comparison, UTF-16 code-unit ordering for text, equality and inequality for booleans, same-kind validation, and boolean blanks. |
| 3. Types and blanks | Added boolean operands and string snapshots, preserved eager argument evaluation, and reused the evaluator for child rows. Boolean calculation snapshots bypass numeric rounding. Date value errors use the publish-error/runtime-blank path. The existing draft-save rejection of `SUM()` calls the same arity check that the evaluator uses. |
| 4. Formula editor | Grouped the function panel into numeric, logic, text, and date sections. All entries have Chinese and Japanese names and descriptions, displayed in the active language. Insertions use the DS-1 parameter slots, including pairwise `IFS` slots and no slots for `TODAY`. Comparison buttons and tokens use localized text labels. |
| 5. Exclusions | The [localization mapping](FUNCTION-NAME-MAPPING.md) lists all 26 functions, all 11 operators, and each excluded function or option with its reason. |
| 6. Tests | Added exact snapshot, publish rejection, draft-save regression, and row-scoped cases in `packages/db/test/dsf-functions.test.cjs`. Existing tests and assertions were preserved. |
| 7. Delivery | Committed the frozen contract, evaluator and tests, editor and mapping, and this report in DS-F commits on `designer-ds1`. Work took place in `/opt/suzubase-designer`. Repository migration files and production were untouched. |

## Delivered functions and operators

| Group | Internal IDs |
|---|---|
| Numeric | `SUM`, `AVERAGE`, `MAX`, `MIN`, `COUNT`, `ROUND`, `ROUNDUP`, `ROUNDDOWN`, `ABS` |
| Logic | `IF`, `IFS`, `AND`, `OR`, `NOT` |
| Text | `CONCAT`, `LEFT`, `RIGHT`, `MID`, `LEN`, `CONTAINS` |
| Date | `TODAY`, `DATE`, `YEAR`, `MONTH`, `DAY`, `DATEDIF` |
| Arithmetic and concatenation | `+`, `-`, `*`, `/`, `&` |
| Comparison | `=`, `!=`, `<`, `<=`, `>`, `>=` |

## Semantic decisions

- A blank `IF` condition returns a blank of the common branch kind or a text blank for mixed kinds. The test feeds the mixed-kind blank into `LEN` to distinguish text from numeric or boolean. For `IFS`, null conditions are non-matches and the first true condition wins. When no condition matches, the first value slot supplies the blank kind so nested calls have a deterministic kind. Selected branch values, including blanks, keep their kind.
- `LEFT`, `RIGHT`, and `MID` count Unicode code points, in line with `LEN` and the existing field length convention. This keeps supplementary characters intact. Indexes are capped at the input length before conversion to JavaScript numbers. Nonblank fractional counts or counts below the minimum raise an evaluation error. Validation checks known counts even when a text field is represented by a blank.
- `CONCAT` uses the existing `&` limit of 10,000 UTF-16 code units. Decimal conversion gives numeric literals, including signed or zero-padded inputs, the canonical non-exponential spelling.
- `DATE` supports the four-digit year range 0000 through 9999 and uses the existing ISO date validator for leap years and calendar validity. The extraction functions and `DATEDIF` accept dates and offset-bearing ISO timestamps using the existing field validators. They use the written date prefix. A stored datetime field therefore contributes the UTC date prefix of its already-normalized value. `DATEDIF` subtracts UTC midnights for the two dates so daylight saving and offset changes have no effect.
- Each formula invocation captures a single server-local clock reading. Nested `TODAY` calls in that evaluation share it, including at midnight. Calculated snapshots use the time of evaluation under the existing snapshot lifecycle.
- Comparison validates operand kinds and the boolean operator restriction before propagating blanks. This keeps type errors visible during publish when fields are represented by typed blanks.
- Publish validation uses the same evaluator with typed blank field placeholders. Constant violations and kind mismatches visible during that pass are rejected. For a mixed-kind conditional whose selected kind depends on record data, the editor admits structurally possible kinds and the server checks actual kinds during evaluation using the existing type-error path.

## Verification

| Check | Result |
|---|---|
| `node --check packages/db/test/dsf-functions.test.cjs` | Passed. |
| Shared-types build, API build and API typecheck | Passed. |
| Web typecheck and production build via pnpm 12.21.0 | Passed. Vite emitted two non-fatal Zod annotation warnings. |
| DS-F, all of `gate1-schema` (including D5), and `gate2-table` | 12 passed. |
| Runtime text-count smoke | Passed. Invalid nonblank counts raise errors and a blank input propagates. |
| Existing DS-1 Chromium integration test | Passed. |
| DS-F Chromium smoke check | Passed. Verified the four groups, all localized function labels and descriptions, six comparison labels in both languages, paired `IFS` insertion/removal, and saving zero-argument `TODAY` through the editor. |
| Mapping parity, `git diff --check`, and frozen contract byte comparison | Passed. |

The local integration API used a private PostgreSQL 17 instance restored from the schema of the existing test database. All writes went to that private instance. The broader DB run used the same Node test runner and serial execution as `pnpm test`. The initial exclusion by test name failed to skip `migration.test.cjs`. That test applied the existing migrations twice to a disposable scratch database inside the private instance, then dropped the scratch database. The run was stopped and resumed using explicit file exclusions for `migration.test.cjs`, `p4-fix-upgrade-purge.test.cjs`, and `r6c-worker-health.test.cjs`. It never connected to production. The non-migration cases from the two mixed test files passed in a separate run selected by test name.

The package-binding and attachment replacement cases passed after their filesystem checks were pointed at the private API's attachment directory. The three failing R5 search cases passed in a separate instance, without a concurrent fan-out test holding the PostgreSQL transaction horizon. All five sample-guest cases passed with a local Turnstile stub. The 24 IP-policy cases also passed in the isolated setup.

The first 40 DB test files completed with 101 passing top-level cases before the migration test file. The resumed 53-file run reported 392 passed and 10 failed on its first pass. Each of those ten failures passed in the corrected reruns described above. The four non-migration cases from the two mixed test files passed separately. The pre-0050 upgrade case and the worker failure classification case remain for the coordinator's full integration run because both apply migrations.
