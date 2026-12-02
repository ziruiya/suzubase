# Change log

## 2.0.0 candidate — not release-approved

This is a code-candidate summary, not an acceptance or deployment statement. Overall test totals do not establish feature-by-feature parity. The 177-item Matrix source and its signed dispositions were not available in this workspace.

### Implemented in the candidate

- OAuth authorization-server flows with refresh-token replay handling and client-scoped failure throttling.
- Automation scheduling, webhook delivery, and the existing tenant-scoped application, record, workflow, and audit capabilities from the integrated codebase.
- Binary IP/CIDR classification for webhook SSRF controls, including special-use IPv6 and embedded IPv4 forms; mixed public/private DNS answers are rejected, requests pin a validated address, verify TLS, and do not follow redirects.
- Fail-fast startup when `SESSION_SECRET` is absent or blank; Compose credentials now come from the environment, and Vite Preview requires an explicit exact-host allowlist.
- Isolated integration Compose configuration with an internal network, a dedicated `suzubase_test` database, no PostgreSQL/API host ports, and a loopback-only browser-preview port.
- Lazy-loaded web pages with an explicit loading state and an error boundary for failed page rendering.

### Compatibility and operational changes

- Configure a stable, non-empty `SESSION_SECRET` before starting the API. Existing installations must set the new required Compose variables; see `UPGRADE.md`.
- Set `SUZUBASE_PREVIEW_ALLOWED_HOSTS` to exact hostnames. Wildcards are rejected.
- SuzuBase's own browser/API surface is **not compatible with the kintone JS API**. Desktop custom JS/CSS and mobile custom scripts are not implemented.

### Differences, deferrals, and acceptance gates

- Desktop custom JS/CSS is deferred: this repository has no desktop execution runtime that can demonstrate the required isolated permission context, controlled bridge, and auditable edit-event contract. No same-origin trusted-script fallback was added.
- The process-local rate limiter remains process-local. A distributed limiter is deferred until Muse confirms the single-instance deployment premise or specifies otherwise; it is not represented as an accepted limitation.
- The Matrix has not been reconciled item by item. Do not infer `PARITY_CLOSED` from test coverage or this summary.
- T7 OAuth code is pending independent GPT review. Muse acceptance, actual production migration state, sample/interview deployment SHAs, and deployment configuration were not verified.
- The sample-site source branch and independent interview-demo repository were identified, but neither live deployment SHA nor runtime configuration is established. No automatic synchronization is claimed; see `CANDIDATE_STATUS.md` for evidence and a non-destructive synchronization plan.
- No production deployment or production database operation was performed. Upgrade from any production migration level remains unverified until the live level is confirmed by Muse and a read-only migration query, then rehearsed on an authorized isolated copy.

## Migration journal

The `main` baseline has 82 journal entries, `0000` through `0081`. The carried T7 candidate adds `0082_r7_oauth`, bringing the candidate to 83 entries; this remediation adds no further migration. Migration `0082` is preserved unchanged, and historical migrations must remain immutable and be applied in forward order.
