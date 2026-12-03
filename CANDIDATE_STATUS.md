# SuzuBase 2.0.0 candidate status

**State: `CODE_COMPLETE_PENDING_EVIDENCE`.** The isolated code work and local verification are complete for the changes recorded below, but the candidate is not review-approved, Muse-accepted, deployed, or production-accepted. No production service, database, domain, or demo data was changed.

**Current code snapshot before this documentation-only update:** branch `ziruiya06-suzubase-2-0-construction`, HEAD `b3f53851c86ce6d6b4211a1079dc98a0c902c57e`. The checked-in migration journal has 88 entries (`0000`–`0087`), latest `0087_workflow_instructions_comment_threads`. The point-in-time evidence below retains the SHAs and migration counts applicable to each earlier test run.

## D-CODE retest evidence (historical snapshot)

- Baseline: branch `ziruiya06-suzubase-2-0-construction`, HEAD `d9870821c55324995877a5808f557bb4a9d67627`, tree `094e82071de7bb883361135a5ff462c9be7dab7f`. The migration journal contains 85 entries (`0000`–`0084`), including `0084_r2_customization_history`; this batch adds no migration.
- Tested code HEAD: `a5011ebfa3ea17f62f891497897214bb4cfa3c7b`, tree `307f1a68d302c6d3a2987266adaa6cebd080ed3a`.
- `D-CODE-01`–`04` are closed at code/test level for the requested JS/CSS scope. CSS is scoped to the app page wrapper through edit screens; the bridge validates parent-origin messages and returns field-specific rejection details; cached bootstrap reads bypass cache and a resource fingerprint change fails closed; stable runtime state and immutable history rollback remain covered by regression tests.
- Browser evidence: the focused R2 scenario passed 1/1, including existing-record edit-mode `setField` accepts/rejections with final-value assertions, resource version/hash refresh after reload, same-tenant user/session isolation and stale-message rejection, the 8-second hung-script timeout with continued page interaction, edit-page CSS scope, global top-bar boundary, app-switch cleanup, resource-deletion cleanup, and live emergency disable. The full browser suite passed 14/14.
- Related checks: customization bridge/history database tests passed 3/3; `pnpm -r --workspace-concurrency=1 build` and `pnpm -r --workspace-concurrency=1 typecheck` passed; `git diff --check` and browser test syntax check passed.
- JS/CSS status: `CODE_COMPLETE` for this defined code-and-test scope only. This is not a security review, Muse acceptance, or 177-item Matrix closure. The browser suite ran in the isolated integration Compose stack with random test-only credentials; its containers, network, volumes, and local `.env` were removed afterward. No production system or recovery CLI guard was changed.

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
- Historical R2 status at the earlier `0083_r2_customization_resources` snapshot: the isolated iframe, resource APIs, tenant/app/RLS/hash controls, audit events, and settings UI were implemented, while the field bridge and page/user/app isolation evidence were pending. The later D-CODE changes and focused retest recorded above close those requested code/test gaps. No same-origin trusted-script fallback, `eval`, `new Function`, arbitrary module loading, or CSP relaxation was introduced. Mobile custom scripts are unsupported, and SuzuBase's API is not kintone JS API compatible.
- The API rate limiter uses an in-process-memory sliding window and does not provide shared quotas across instances. The user has confirmed that Muse verified the current single-API-instance production deployment, so `SEC-07` is recorded as `ACCEPTED_KNOWN_LIMITATION_SINGLE_INSTANCE`; adding API replicas or multiple API processes requires shared rate limiting first. OAuth endpoint rate limits, request identity, and other security controls remain required. This records the confirmation relayed for this construction round; it is not a signed Muse acceptance artifact.
- The release notes explicitly avoid claiming 177-item parity. The authoritative Matrix and frozen/sign-off records were not present in the repository or session Library. Therefore no item-by-item `PARITY_CLOSED`, `ACCEPTED_DIFFERENCE`, `DEFERRED`, or `OPEN` classifications are asserted, and closed clusters were not reopened.

## Sample and interview showcase evidence / sync plan

- SuzuBase source refs: `main` `bd0acdffda73975dc125b8a45228650fe8553043`; `sample-site` `a14885f358e652b2ba82fe52b446c6309e12d26b`. The sample seed source `tools/sample/sample-data.mjs` explicitly declares all company, people, property, contact, and amount data fictional.
- Interview showcase: `suzubase-demo.suzu.life` is a SuzuBase deployment sourced from this repository (`ziruiya/suzubase`), not a separate product or another source repository; it runs on UMIDORI. The supplied baseline is `095d7bc` / version `1.9.2`. The exact running SHA, configuration, and database migration version still require Muse read-back. It is a distinct deployment instance from the public sample site; preserve its demo data.
- GitHub Deployments API returned zero records for all three repositories. This only establishes that those GitHub APIs returned no deployment records; it does not prove that no external deployment exists. Live deployment SHAs, runtime configuration, and the interview dataset's deployed source remain unverified.
- Synchronization plan: do not auto-sync or deploy. The public sample site and `suzubase-demo.suzu.life` are two distinct deployment instances sourced from `ziruiya/suzubase`. Before proposing separate updates, have Muse read back each instance's live SHA, runtime configuration, and migration version, and confirm the current data source. Compare each deployed ref independently with the candidate; rehearse only against an isolated copy, preserve sample/showcase data and deployment-specific configuration, and record each confirmed ref, diff, and data-preservation check. No deployment or data operation is authorized by this source correction.

## Remaining acceptance gates

### Construction batch evidence

- T7: `T7-CODE-01/02/03` focused tests pass in the isolated integration stack: 52/52 focused tests. This is code evidence, not independent GPT review or `PARITY_CLOSED`.
- JS/CSS: `D-CODE-01`–`04` are code-complete for the scoped requirements and browser evidence above. Independent security review and Muse acceptance remain pending; this is not a parity claim.

1. Obtain the authoritative 177-item Matrix and signed dispositions, then reconcile each item individually.
2. Obtain independent GPT review of T7 and the candidate, plus Muse acceptance where required.
3. Confirm actual production SHA and migration ledger with Muse and a read-only production query. The handoff's migration 74 is not verified production state; no rehearsal from 74 was claimed or performed.
4. Confirm live sample/interview deployment SHAs, configuration, and data provenance with their owners before proposing any deployment change.

Until those gates are satisfied, this is a tested code candidate with status `CODE_COMPLETE_PENDING_EVIDENCE`, not a release approval.
