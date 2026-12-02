# SuzuBase 2.0.0 candidate status

**State: `CODE_COMPLETE_PENDING_EVIDENCE`.** The isolated code work and local verification are complete for the changes recorded below, but the candidate is not review-approved, Muse-accepted, deployed, or production-accepted. No production service, database, domain, or demo data was changed.

## Baseline and candidate lineage

- GitHub `ziruiya/suzubase` `main` is `bd0acdffda73975dc125b8a45228650fe8553043`. Its migration journal has 82 entries, `0000` through `0081`.
- Baseline CI run [46823608876](https://github.com/ziruiya/suzubase/actions/runs/46823608876) is a completed failure for that exact SHA: 471 discovered, 465 passed, 5 failed, 0 cancelled, 1 skipped. The failures were `SG-A-11`, `SG-A-18`, `SG-A-20`, `SG-A-21`, and `SG-A-22`; the integration failure caused the browser job to skip.
- The carried T7 candidate `af8e2a2` includes `0082_r7_oauth`; the current `ebd2b88` candidate also includes `0083_r2_customization_resources`. The journal is 84 entries, `0000` through `0083`; `0082` and `0083` are both included and must not be described as a single-migration-only delta.
- Relevant implementation commits: T7 OAuth `3d7cfb7ad8851196cbff006bf519fd7e0c34e1e2`; IPv6 SSRF `51bd78657f1a1d614ba523fa69448d9a0f442915`; runtime/deployment hardening `12a41a7a4e2b1895df31d717c132026afdc7897a`; 2.0.0/version and code-splitting batch `28e9b66fa89428394f0f78e606b4c42b028f934`.
- The candidate code snapshot at the end of those implementation batches is `28e9b66fa89428394f0f78e606b4c42b028f934` (tree `1dd97ff89faaf72603f67e9052752bc2b777071d`). This evidence document and the security register are documentation-only follow-ups.

## Verification

| Command / check | Result |
| --- | --- |
| `corepack pnpm -r --workspace-concurrency=1 typecheck` | Pass |
| Docker production target build (`docker build --target app -t suzubase-app-verify:local .`) | Pass; verified `/usr/bin/chromium` is absent |
| Docker test target build (`docker build --target integration-test -t suzubase-integration-verify:local .`) | Pass; Chromium 158.0.8127.36 is present |
| `docker compose -f compose.integration.yaml run --rm integration pnpm test` | 498 discovered, 498 passed, 0 failed, 0 cancelled, 0 skipped |
| `docker compose -f compose.integration.yaml run --rm integration sh -c 'node --test --test-concurrency=1 test/browser/*.test.cjs'` | 13 discovered, 13 passed, 0 failed, 0 cancelled, 0 skipped |
| `git diff --check` | Pass |
| `corepack pnpm -r --workspace-concurrency=1 build` | Pass on this construction batch; workspace packages and web build completed |
| `corepack pnpm -r --workspace-concurrency=1 typecheck` | Pass on this construction batch |
| Focused integration: T7 + SG-A + OpenAPI + upgrade | 52 passed, 0 failed, 0 cancelled |
| Browser suite (`test/browser/*.test.cjs`) | 14 passed, 0 failed, 0 cancelled |

The integration command used randomly generated test-only credentials in the calling PowerShell process. The isolated Compose stack was brought down with `--volumes`; its database and attachment volume were removed. The complete integration output is retained in this session's Library as `candidate-validation-full.log`. Browser results are retained in the session transcript.

## Security and compatibility

### SG-A Actions root-cause disposition

- `SG-A-11`: root-cause is the local test runner is not root while the recovery CLI intentionally rejects non-root execution. The test now elevates via `sudo -n` on GitHub Actions/Linux and expects the normal root-only transaction path; focused rerun passed.
- `SG-A-18`: the prior same root-only guard prevented the intent line and transaction from starting, so the log-failure scenario never entered the test. Elevation exposed the existing post-COMMIT log-failure behavior and the focused rerun passed exit 3.
- `SG-A-20`: the prior root guard caused exit 2 before the COMMIT-ack proxy scenario. With root elevation, a fresh verification connection found the audit row and confirmed commit with exit 0.
- `SG-A-21`: the prior root guard caused exit 2 before the blackhole proxy could run. With root elevation, verification remained impossible and the CLI reported exit 4 `COMMIT_UNKNOWN`.
- `SG-A-22`: the prior root guard caused exit 2 before the delayed-COMMIT proxy scenario. With root elevation, the momentary audit absence was not reported as rollback; the late commit was confirmed.

- The seven finding dispositions and evidence are in `SECURITY_REMEDIATION_REGISTER.md`. Original review IDs and signed acceptance artifacts were not available, so its `SEC-*` identifiers are local tracking labels only.
- T7 OAuth repair is implemented and its focused suite previously passed 22 checks, but T7 remains `CODE_REVIEW_PENDING`; no independent GPT review was supplied.
- Desktop custom JS/CSS has a partial R2 foundation at candidate HEAD: migration `0083_r2_customization_resources`, app-scoped upload/list/reorder/enable/disable/delete APIs, tenant/app/RLS/hash-bound resources, tenant-audit events, a settings UI, and a hidden sandboxed iframe runtime with the `suzubase.customization.v1` event envelope. An isolated Chromium regression passed for script execution, main-site credential rejection, localStorage rejection, and non-manager upload denial. This is not a complete JS/CSS product delivery: controlled field-write/submit bridge, success-event immutability, complete page-switch/user/app cache isolation, mobile behavior, and the full browser acceptance matrix remain pending. No same-origin trusted-script fallback, `eval`, `new Function`, arbitrary module loading, or CSP relaxation was introduced. Mobile custom scripts are unsupported, and SuzuBase's API is not kintone JS API compatible.
- The process-local sliding-window rate limiter remains process-local. The user has confirmed that Muse verified the current single-API-instance production deployment, so `SEC-07` is recorded as `ACCEPTED_KNOWN_LIMITATION_SINGLE_INSTANCE`: 2.0.0 does not claim shared quotas across instances, and adding API replicas or multiple API processes requires shared rate limiting first. OAuth endpoint rate limits, request identity, and other security controls remain required. This records the confirmation relayed for this construction round; it is not a signed Muse acceptance artifact.
- The release notes explicitly avoid claiming 177-item parity. The authoritative Matrix and frozen/sign-off records were not present in the repository or session Library. Therefore no item-by-item `PARITY_CLOSED`, `ACCEPTED_DIFFERENCE`, `DEFERRED`, or `OPEN` classifications are asserted, and closed clusters were not reopened.

## Sample and interview showcase evidence / sync plan

- SuzuBase source refs: `main` `bd0acdffda73975dc125b8a45228650fe8553043`; `sample-site` `a14885f358e652b2ba82fe52b446c6309e12d26b`. The sample seed source `tools/sample/sample-data.mjs` explicitly declares all company, people, property, contact, and amount data fictional.
- Interview showcase: `suzubase-demo.suzu.life`; source repository `ziruiya/suzubase`; deployed on UMIDORI. The supplied baseline is `095d7bc` / version `1.9.2`. The exact running SHA, configuration, and database migration version still require Muse read-back. Keep it as a separate deployment instance from the public sample site; preserve its demo data.
- The inspected portal repository is `ziruiya/suzu-portal-deploy`, `main` `0e791cbfe1970bc29e5ae94ddea7871dc7bdc605`; its checked routing/configuration did not map the SuzuBase or Sumaiboard showcase.
- GitHub Deployments API returned zero records for all three repositories. This only establishes that those GitHub APIs returned no deployment records; it does not prove that no external deployment exists. Live deployment SHAs, runtime configuration, and the interview dataset's deployed source remain unverified.
- Synchronization plan: do not auto-sync or deploy. The public sample site and interview showcase are two distinct deployment instances sourced from `ziruiya/suzubase`. Before proposing separate updates, have Muse read back each instance's live SHA, runtime configuration, and migration version, and confirm the current data source. Compare each deployed ref independently with the candidate; rehearse only against an isolated copy, preserve sample/showcase data and deployment-specific configuration, and record each confirmed ref, diff, and data-preservation check. No deployment or data operation is authorized by this source correction.

## Remaining acceptance gates

### Construction batch evidence

- T7: `T7-CODE-01/02/03` focused tests pass in the isolated integration stack: 52/52 focused tests. This is code evidence, not independent GPT review or `PARITY_CLOSED`.
- JS/CSS: isolated iframe, no `eval`/`new Function`/dynamic import, sandboxed resource loading, controlled `setField`/`submit` bridge, submit-success read-only rejection, app/user/page session isolation, and emergency disable endpoint/UI are implemented. The browser suite passed 14/14, including the R2 customization browser test. This batch remains subject to Muse/GPT security acceptance.

1. Obtain the authoritative 177-item Matrix and signed dispositions, then reconcile each item individually.
2. Obtain independent GPT review of T7 and the candidate, plus Muse acceptance where required.
3. Confirm actual production SHA and migration ledger with Muse and a read-only production query. The handoff's migration 74 is not verified production state; no rehearsal from 74 was claimed or performed.
4. Confirm live sample/interview deployment SHAs, configuration, and data provenance with their owners before proposing any deployment change.

Until those gates are satisfied, this is a tested code candidate with status `CODE_COMPLETE_PENDING_EVIDENCE`, not a release approval.
