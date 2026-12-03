# Change log

## 2.0.0 candidate — not release-approved

This is a code-candidate summary, not an acceptance or deployment statement. Overall test totals do not establish feature-by-feature parity. The 177-item Matrix source and its signed dispositions were not available in this workspace.

### Implemented in the candidate

- OAuth authorization-server flows with refresh-token replay handling and client-scoped failure throttling.
- Desktop custom JavaScript and CSS, using an isolated sandboxed iframe and controlled bridge; the SuzuBase API is not compatible with the kintone JS API, and mobile custom scripts are not supported.
- Automation scheduling, webhook delivery, and the existing tenant-scoped application, record, workflow, and audit capabilities from the integrated codebase.
- Binary IP/CIDR classification for webhook SSRF controls, including special-use IPv6 and embedded IPv4 forms; mixed public/private DNS answers are rejected, requests pin a validated address, verify TLS, and do not follow redirects.
- Fail-fast startup when `SESSION_SECRET` is absent or blank; Compose credentials now come from the environment, and Vite Preview requires an explicit exact-host allowlist.
- Isolated integration Compose configuration with an internal network, a dedicated `suzubase_test` database, no PostgreSQL/API host ports, and a loopback-only browser-preview port.
- Lazy-loaded web pages with an explicit loading state and an error boundary for failed page rendering.

### Additional Matrix gap fixes

This construction line also implements the following 11 scoped additions; this list does not claim that all 177 Matrix items have parity:

1. Formula functions.
2. Automatic calculation for text fields.
3. Candidate filtering for the three field types that support candidate restrictions.
4. Application favorites.
5. Group filtering.
6. Persisted CSV import mappings.
7. CSV export options.
8. Workflow execution-actor notices.
9. Comment reply threads.
10. Rich-text comments.
11. Record ACL subjects for the record creator and tenant members (`Everyone`).

### Compatibility and operational changes

- Configure a stable, non-empty `SESSION_SECRET` before starting the API. Existing installations must set the new required Compose variables; see `UPGRADE.md`.
- Set `SUZUBASE_PREVIEW_ALLOWED_HOSTS` to exact hostnames. Wildcards are rejected.
- SuzuBase's custom JavaScript API is **not compatible with the kintone JS API**. Mobile custom scripts are not implemented.

### Differences, deferrals, and acceptance gates

- The API rate limiter uses in-process memory. This is an accepted known limitation for the confirmed single-API-instance deployment; shared quotas across multiple API instances or processes are not provided. Implement and validate shared rate limiting before adding replicas or processes. OAuth endpoint throttling and the other existing security controls remain required.
- The Matrix has not been reconciled item by item. Do not infer `PARITY_CLOSED` from test coverage or this summary.
- T7 OAuth code is pending independent GPT review. Muse acceptance, actual production migration state, sample/interview deployment SHAs, and deployment configuration were not verified.
- `suzubase-demo.suzu.life` is a SuzuBase showcase deployment sourced from this repository (`ziruiya/suzubase`), not a separate product or another source repository. Its live SHA and runtime configuration remain unverified. It is a distinct deployment instance from the public sample site; no automatic synchronization is claimed. See `CANDIDATE_STATUS.md` for the non-destructive synchronization plan.
- No production deployment or production database operation was performed. Upgrade from any production migration level remains unverified until the live level is confirmed by Muse and a read-only migration query, then rehearsed on an authorized isolated copy.

## Migration journal

At this candidate snapshot the checked-in journal contains 88 entries, `0000` through `0087`; the latest is `0087_workflow_instructions_comment_threads`. The documentation-only release-note update adds no migration. Migration `0082` and all other historical migrations remain unchanged and must be applied in forward order.
