# Test run (試してみる) — semantic boundary

Batch 2 fix, segment 4 (closes NB-G03). This document is the written contract
for what the designer's test run (`apps/api/src/testrun.ts`, UI
`apps/web/src/testrun.tsx`) decides, what it decides only partially, and which
formal rules it does **not** simulate. The rule ids below are the exact ids the
API returns; `packages/db/test/b2fix-nbg03-testrun.test.cjs` fails if the API
reports a rule id that is not defined in this file.

Reference pipeline ("the formal create"): `RecordsService.persistCreate` in
`apps/api/src/records.ts` — `assertEditable` → `applyFieldDefaults` →
`prepareTableRows` → `normalizeData` (which calls `normalizeValue` in
`apps/api/src/field-values.ts`) → auto numbers → `resolveLookups` →
`calculateFields` → insert → categories / lookup references / unique values /
files / search / record event / workflow / notifications. The HTTP layer
accepts string values only (`dataInput = z.record(identifier, z.string())`).

## 1. Result states

| level | states | meaning |
|---|---|---|
| shadow automation action (`fidelity`) | `simulated` / `potential` / `indeterminate` | unchanged three-state contract (R2 TRACK-B, B-M05) — see §4 |
| field coverage (`coverage.fields[].state`) | `simulated` / `unverified` | `simulated`: every formal rule configured on this field is applied by the test run with the formal outcome. `unverified`: at least one configured formal rule is not applied |
| per rule (`coverage.fields[].rules[].state`) | `simulated` / `unverified` | per formal rule, ids in §2 |
| app-level rules (`coverage.app[]`) | always `unverified` | formal rules not tied to one field, §3 |
| shadow record (`records[].verification.state`) | `simulated` / `indeterminate` | `simulated`: every formal rule that applies to the **submitted** data is simulated. `indeterminate`: at least one applicable formal rule is not simulated; `verification.unverified[]` names each one (`fieldId`, `rule`, `label`) |

A violated **simulated** rule never produces a record: `createRecord` refuses
it with `400 { problems }`, the same outcome as the formal create. There is no
"passed" state for a record touching an unverified rule — it is
`indeterminate`.

"Applies to the submitted data" (`recordVerification`): a rule with
`appliesWhen: 'value'` applies only when the field's submitted value is
non-empty (`undefined`, `null`, `''`, `[]` are empty); a rule with
`appliesWhen: 'always'` applies to every record of the app, except
`default-value`, which applies only when the field key is **absent** from the
submitted data (the formal create fills defaults for absent keys only). The
verdict is computed on the submitted data, not on values changed afterwards by
shadow `UPDATE_FIELDS` actions.

## 2. Field rules (`fieldRuleCoverage`)

### 2.1 Simulated — decided exactly as the formal create decides

| rule id | fields | test run behaviour (`createRecord`) | formal counterpart |
|---|---|---|---|
| `read-only` | `calculation`, `related` | non-empty value → 400 `read-only-field` | `normalizeData`: non-input type → 400 `This field is read-only` |
| `required` | `required: true` (not calculation/related) | empty → 400 `required` | `normalizeData` required check |
| `number-shape` | `number` | not `^-?\d+(\.\d+)?$` → 400 `not-a-number` | `normalizeDecimal` |
| `option-membership` | `select` / `radio` / `checkbox` / `multiselect` **with options** | value not among option values → 400 `option-not-allowed` | `normalizeValue` option sets |
| `calculation` | any field with a `formula` whose references stay inside the app (see below) | the formula is evaluated with the formal engine over the submitted shadow values and the computed snapshot is stored on the shadow record, exactly as the formal create stores it (`trialCalculateFields` over `calculateFields` semantics) | `calculateFields` on the formal record |

A formula is evaluated only when every field it references — transitively,
through other formula fields — is a plain field of the same app, a column of
one of the app's own subtables, or another evaluable formula field
(`formulaTrialSafety`). A formula that fails for the record's own values
(e.g. a type error in an unpublished draft) does not fail the create: the
field stays absent from the shadow data and the record carries a per-record
`calculation` unverified entry naming the error, so the record is
`indeterminate` for that field only.

Unknown field ids are refused by both (`createRecord` 400 `Unknown field`,
`normalizeData` 400 `Unknown field`).

Known divergences of simulated rules, all in the **stricter** direction (the
test run refuses something the formal create would accept, it never passes
something the formal create refuses):

- `required` is checked before defaults; a required field with a default value
  and an absent key is refused by the test run but filled by the formal create.
- `number-shape` refuses a leading `+`, which `normalizeDecimal` accepts.
- The single-line/control-character, string-type, multi-option JSON-array and
  number-length differences are covered by `input-shape` (§2.3).

### 2.2 Unverified — formal rules the test run does NOT apply

| rule id | when listed | applies | formal behaviour not simulated |
|---|---|---|---|
| `decimal-places` | `number` with `attributes.decimalPlaces` | value | value is rounded on write (`roundDecimalString`); stored value may differ |
| `value-range` | `number` with `minValue`/`maxValue` | value | 400 below minimum / above maximum (`normalizeData`) |
| `length-range` | text, multiline, url, phone, email with `minLength`/`maxLength` | value | 400 shorter/longer than limit (`normalizeData`) |
| `format` | date, time, datetime, url, phone, email | value | 400 on invalid format; time/datetime/url are normalised (`normalizeValue`) |
| `directory` | user, organization, group | value | 400 unless an active tenant member / existing organization / group, and within `selectorCandidates` (`validDirectoryValue`, `normalizeValue`) |
| `unique-value` | `uniqueValue: true` | value | 409 `Unique value is occupied` when the value duplicates a **formal** record (403 when the holder is not visible; 400 when the key exceeds 1000 bytes) (`reserveUniqueValues`) — cross-record |
| `default-value` | input field with a non-null `attributes.defaultValue` (not formula, not table) | always, unless the key is present | absent key is filled (`applyFieldDefaults`) |
| `auto-number` | `autoNumber.enabled` | always | number is assigned (`assignAutoNumber`) |
| `calculation-external` | any field with a `formula` whose references reach other records (`lookup` / `related`), value-less structures (`attachment`, `richText`, a `table` itself), or a reference cycle | always | formula is computed from the record's own values (`calculateFields`); the test run never reads another record to evaluate it, so the computed value is not simulated |
| `lookup` | `lookup` field, and the lookup's **local key** field | value | key resolves the source record among records the operator may view, else 400 `No visible record matches this lookup key`; copies snapshot values (`resolveLookups`) — cross-record |
| `lookup-copy-target` | target fields of lookup copies | value | direct write → 400 `Lookup snapshot fields are read-only` (`assertEditable`) |
| `subtable` | `table` | value | rows are validated and stored per child field (`prepareTableRows`) |
| `attachment` | `attachment` | value | file ids validated and reconciled (`reconcileFiles`) |
| `rich-text` | `richText` | value | HTML is sanitised (`sanitizeRichText`) |
| `no-options` | option type with **no** options | value | every non-empty value refused (empty active set) |
| `read-only-input` | `autoNumber`, `layout` | value | supplied value → 400 `This field is read-only` |

### 2.3 Record-level only

| rule id | when | formal behaviour not simulated |
|---|---|---|
| `input-shape` | a submitted value the test run accepts but the formal pipeline treats differently: not a string; contains NUL or a lone surrogate; contains a line break in any type except multiline/richText; a `number` longer than 200 characters; a checkbox/multiselect value that is not a JSON array of strings, or `[]` on a required one (`formalShapeDiffers`) | HTTP 400 (`dataInput`) or `normalizeValue` refusal / required failure |
| `target-app-rules` | a shadow record written by a `CREATE_RECORD` automation into **another** app (`verificationOf`) | none of the target app's formal rules are checked — always `indeterminate` |

`input-shape` is checked per value, not listed in the static field coverage,
so well-formed values keep their determinate verdict.

## 3. App-level formal rules (`appRuleCoverage`) — never simulated

| rule id | listed when | not simulated |
|---|---|---|
| `access-control` | always | app / record / field ACL. The preset roles (`submitter`, `approver`) are labels on the session; the designer operates every action |
| `notification-rules` | the draft has app notification rules | app notifications on create/update are never evaluated |
| `workflow` | `apps.workflowEnabled` | initial state and assignees of the formal workflow (`initialWorkflow`); the test run uses the fixed preset chain draft → submitted → approved → completed (see §4) |
| `categories` | category configuration enabled | category assignment |
| `customization` | an enabled, non-deleted JavaScript customization resource | customization scripts are never run |
| `automation-other-triggers` | an enabled, non-archived automation rule has a version whose trigger is not `record.created` | only `record.created` automations are shadow-evaluated |

## 4. What is evaluated, what is partial, what is indeterminate

**Fully evaluated (determinate):** the simulated field rules (§2.1); automation
condition operators `empty`, `nonempty`, `eq`, `ne`, `contains`,
`not_contains`, `in`, `contains_any`, `contains_all`, `gt`, `lt`, `gte`,
`lte` (`evaluateCondition`; ordering compares numerically when both sides are
decimal strings/numbers, otherwise by string `localeCompare`); `UPDATE_FIELDS`
modes `set`, `clear`, `copy`, `increment`, `decrement` on finite numbers.

**Partially evaluated (three-valued logic):** an automation condition group
(`evaluateConditionGroup`). Within a condition list and for `and` groups,
`false` beats indeterminate beats `true`; for `or` groups `true` beats
indeterminate beats `false`. So a group containing an undecidable item is still
decided when another item already decides it (e.g. `and` with a false item →
rule does not fire; `or` with a true item → rule fires); only when the
undecidable item could change the outcome is the rule reported as an
`other` action with `fidelity: 'indeterminate'` and no effects.

**Indeterminate:**

- condition operator `changed_to` (no before-image in a test run) and any
  unknown operator → indeterminate item (then the group logic above);
- an `UPDATE_FIELDS` action containing any mode other than the five above, or
  a non-finite increment/decrement → the whole action is `indeterminate` and
  changes nothing (no per-update partial application);
- a stage transition when the app has a **published** workflow that does not
  define that transition → `409 { fidelity: 'indeterminate' }`, record does
  not move;
- a shadow record touching any unverified rule (§2.2, §2.3) →
  `verification.state: 'indeterminate'`.

**Calculations are evaluated with the formal engine when their references
stay inside the app** (CORE-B4; §2.1 rule `calculation`): the computed
snapshot is stored on the shadow record, so the trial surface shows the same
value a formal save would produce. Formulas whose references reach other
records are never evaluated here (rule `calculation-external`,
`appliesWhen: 'always'`): the test run does not read formal data to compute
them, and records of an app with such a formula are `indeterminate` on that
field. A formula that fails for a record's own values is reported per record
(rule `calculation`, with the engine's error in the label) instead of failing
the create.

**Potential (shown, preconditions unverified):** actions of a rule whose newest
version is a draft; `ADVANCE_WORKFLOW`; workflow transition entries; any other
action type (shown but not executed).

## 5. Rule types that do not exist in this codebase

The NB-G03 task names "field linkage", "dynamic validation" and cross-record
references as examples.
The field model (`FieldDefinition` / `FieldAttributes` in
`packages/shared-types/src/fields.ts`) has **no** field-linkage, conditional
visibility, conditional required or script-free dynamic validation rule. The
formal behaviours closest to them are covered above: lookup copies
(`lookup`, `lookup-copy-target`), calculations (`calculation`), default values
(`default-value`), attribute limits (`value-range`, `length-range`) and
JavaScript customization (`customization`). Cross-record references are
`unique-value`, `lookup`, `directory` and `target-app-rules`; `related` fields
store no value and are only checked as read-only.

## 6. Visible marks (UI)

`apps/web/src/testrun.tsx` `VerificationBadge` renders a badge, not just text:

- `✓ 検証済み` (green, `data-verification="verified"`) — field whose formal
  rules are all simulated, or a shadow record with `verification.state:
  'simulated'`;
- `⚠ 未検証` (amber, `data-verification="unverified"`) — field with an
  unverified rule, a shadow record that is `indeterminate`, and every app-level
  rule in the 「試し用で模擬していない正式ルール」 section. The badge title and
  the adjacent text name every unverified rule by its label.

Each form-field badge sits in the field's row together with the field name
(`data-testrun-field`). Test ids: `testrun-field-coverage` (per form field, with `data-field-id`),
`testrun-record-verification` (per shadow record), `testrun-app-rule` (per
app-level rule). Browser evidence: `test/browser/b2fix-nbg03-testrun.test.cjs`.
