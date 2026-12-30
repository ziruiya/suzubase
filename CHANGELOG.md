# Change log

## Release check (standing note)

- The product version lives ONLY in the root `package.json`. The API
  `/health` endpoint and the web account menu both read that same
  value (D8); a release is not complete until both report the new
  version on the deployed build.
- `pnpm-lock.yaml` is written by pnpm 12.21.0 (the `packageManager`
  field) and intentionally contains TWO YAML documents: pnpm 12's
  package-manager preamble document followed by the lockfile body.
  Older pnpm (9.x) reads only the first document and reports a broken
  lockfile — always install with the pinned pnpm (corepack or
  `npx pnpm@12.21.0`), never regenerate the lockfile with another
  major version (D5 diagnosis, 2026-12-30).

## 2.23.0 — 2026-12-30 (perfection + usability batch)

- Publish flow: soft-deleted records and required-field gaps no longer
  deadlock a first publish; publish problems render as a structured
  per-record report; never-published apps carry an explicit marker
  and refuse record creation with a clear code.
- Search: plain text fields are searchable by default (substring);
  customer/task template name fields preset to name search.
- Connector failures notify tenant admins and the connection owner,
  aggregated per day; connections show their last verified time.
- Record lists ship long-text summaries instead of full bodies;
  app-list enrichment is batched instead of per-app queries.
- Bulk delete gains a record-list entry; attachment size errors state
  the limit and the actual size on both client and server.
- App deletion lifecycle completed in the UI: recycle-bin purge now
  requires typing the app name and lists referencing apps on refusal.
- Mail send failure history is retained for 90 days by a worker task.
- `/health` reports the build version; the account menu shows it too.
- "/" focuses global search (IME-safe); one workflow sample template
  （申請・承認） joins the catalog; restricted management-queue entries
  no longer expose the app id.

## Milestones 2.0.0 → 2.22.3 (reconstructed from the version history)

- 2.22.3 (2026-12-27): batch 12 — Outlook calendar name mapping.
- 2.22.2 (2026-12-27): batch 11 — workflow state assignees.
- 2.22.1 (2026-12-27): batch 10 — attachment default 8 MB (migration 0153).
- 2.22.0 (2026-12-27): J5-5 — Excel connector.
- 2.21.x (2026-12-26/27): attachment default groundwork; workflow transition assignees.
- 2.21.0 (2026-12-26): J5-4 — SharePoint connector (migration 0151).
- 2.20.1 (2026-12-26): batch 7b — purge contract completion (migration 0145).
- 2.20.0 (2026-12-26): J5-3 — OneDrive connector (migration 0150).
- 2.19.0 (2026-12-25): J5-2 connector batch.
- 2.16.0 (2026-12-22): CORE-B6 total-gate polish batch.
- 2.15.0 (2026-12-20): CORE-B5 guide browser suite + cold-start total gate.
- 2.14.0 (2026-12-20): CORE-B4.
- 2.13.0 (2026-12-20): CORE-B3.
- 2.12.0 (2026-12-19): CORE-B2.
- 2.11.0 (2026-12-19): CORE-B1.
- 2.10.0 (2026-12-17): release batch.
- 2.9.0 (2026-12-17): release batch.
- 2.8.0 (2026-12-17): UI redesign batch B6.
- 2.7.0 (2026-12-17): UI redesign batch B4.
- 2.6.0 (2026-12-17): UI redesign batch B3.
- 2.5.0 (2026-12-17): release batch.
- 2.4.0 (2026-12-16): release batch.
- 2.3.1 (2026-12-16): G1-08/M1 guest apps-list 403 restore.
- 2.3.0 (2026-12-16): UI redesign B0 — design-system foundation.
- 2.2.1 (2026-12-15): guest-auth fix.
- 2.2.0 (2026-12-14): exceed-kintone J1/J4/J5, governance, X-W10 batches.
- 2.1.1 (2026-12-08): designer F-3 final sign-off.
- 2.0.0 (2026-12-02): 2.0.0 candidate code batch closed (see below).

## 2.0.0 candidate — not release-approved

> R2 addendum (2026-12-04): GPT's final integration review R1 (marker `suzubase-2-0-final-integration-r1-reject-20261204`) rejected the `af34a24` candidate with scope capped at FINAL-CODE-01 (worker-isolated customization execution with a commit-gated ready watchdog), FINAL-CODE-02 (bounded fingerprint polling: 10 s, visible pages only, single-flight), and FINAL-DOC-01 (this documentation closeout, including `MATRIX_FINAL_STATUS.md`). The M1 field-level creator question was resolved from the Matrix primary sources: M1 requires creator only at the application/record ACL layer (implemented in B6); field-level access control is item M3, already PARITY_CLOSED. Text below this addendum is the pre-R1 candidate record.

This is a code-candidate summary, not an acceptance or deployment statement. Overall test totals do not establish feature-by-feature parity. The 177-item Matrix has since been reconciled item by item; the independent final status summary is `MATRIX_FINAL_STATUS.md` (162 PARITY_CLOSED, 10 ACCEPTED_DIFFERENCE, 5 DEFERRED, 0 unaccounted). Sections below that predate the reconciliation are retained as the historical record of the candidate at that time and are marked as such where they conflict with the summary.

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
- (Superseded 2026-12-04) The Matrix has now been reconciled item by item; see `MATRIX_FINAL_STATUS.md` for the per-item dispositions. Do not infer `PARITY_CLOSED` from test coverage alone.
- Review state (updated 2026-12-04): GPT final integration review R1 accepted T7 unchanged (`T7_R2: PASS_UNCHANGED`) and returned a REJECT scoped to two P1 code items (FINAL-CODE-01/02) plus one documentation item (FINAL-DOC-01); the fixes are implemented in `ea37933` and the targeted R2 re-review is pending. Production state is confirmed: release 1.9.2 at migration 75 (GPT production sign-off, 2026-12-03). Sample/interview deployment SHAs and deployment configuration remain unverified.
- `suzubase-demo.suzu.life` is a SuzuBase showcase deployment sourced from this repository (`ziruiya/suzubase`), not a separate product or another source repository. Its live SHA and runtime configuration remain unverified. It is a distinct deployment instance from the public sample site; no automatic synchronization is claimed. See `CANDIDATE_STATUS.md` for the non-destructive synchronization plan.
- No production deployment or production database operation was performed. Upgrade from any production migration level remains unverified until the live level is confirmed by Muse and a read-only migration query, then rehearsed on an authorized isolated copy.

## Migration journal

At this candidate snapshot the checked-in journal contains 88 entries, `0000` through `0087`; the latest is `0087_workflow_instructions_comment_threads`. The documentation-only release-note update adds no migration. Migration `0082` and all other historical migrations remain unchanged and must be applied in forward order.
