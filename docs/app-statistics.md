# Application and space statistics (B2-D X-W8)

Two read endpoints, modelled on the official statistics APIs (U-12),
served by the single statistics read service of contract III
(`StatisticsService`). The X-W2 governance analyzer consumes the same
service in-process; it never calls these endpoints over HTTP and never
keeps statistics tables of its own.

```
GET /api/v1/apps/statistics?limit=100&offset=0
GET /api/v1/spaces/statistics?limit=100&offset=0
```

Authentication is by session (password / session credentials) only;
API tokens cannot call these endpoints. `limit` is 1–100 (default
100), `offset` starts at 0 (default 0) — the official paging contract.
Every count is a JSON **string** (the official statistics type).
Ordering is stable: by name, then id.

## Application statistics

Only applications the caller can **manage** are returned (creator,
tenant administrator, or an application ACL `manage` grant, inside the
caller's space boundary) — the official visibility rule. Soft-deleted
applications are excluded; not-yet-activated applications are included
(unlike the management scope, statistics does not filter on activation
state).

| Field | Meaning |
| --- | --- |
| `id`, `name` | Application identity. |
| `space` | `{ id, name }` of the owning space, or `null` when the application has no space. |
| `appGroup` | Application group name, or `null`. |
| `status` | `ACTIVATED` (published, no unpublished changes), `CHANGED` (a draft schema version differs from the published one), `NOT_ACTIVATED` (import-pending). This is the official triple, mapped onto this product's activation model. |
| `recordUpdatedAt` | Latest `updated_at` over live (not soft-deleted) records, or `null` when the application has no records. |
| `recordCount` | Live record count. |
| `fieldCount` | Field count of the published schema version (of the draft version while never published). |
| `dailyRequestCount` | Requests attributed to this application **today** (tenant day, see below), or `null` while metering has never run for the tenant. |
| `apiTokenCount` | API tokens issued for the application and not revoked. |
| `webhookCount` | Enabled webhook configurations. |
| `storageUsage` | Sum of file bytes attributed to the application, excluding purged files. |
| `customized` | Whether the application has any live customization resource (JavaScript/CSS). |
| `creator` | `{ code, name }` — code is the login name, name the display name. |
| `createdAt` | Creation instant. Applications created before migration 0105 return `null`: their creation instant was never recorded and is reported as unknown, never backfilled. |
| `modifier` | Always `null` — **unsupported**: this product does not track a last-modifier for applications. |
| `modifiedAt` | Last modification instant (database-maintained since 0105), or `null` for pre-0105 applications never modified since. |

## Space statistics

Tenant administrators see every space. Other members see public
spaces plus the spaces they belong to (directly, by group, or by
organization, including descendant expansion) plus spaces they are
active guests of. Guest callers see only their guest spaces. Guest
spaces cannot be singled out by query — there is no guest-space
selector, matching the official restriction.

| Field | Meaning |
| --- | --- |
| `id`, `name` | Space identity. |
| `administratorCount` | Space administrators appointed as individual users (organization/group-appointed administrators are not expanded into this count). |
| `memberCount` | Distinct tenant members belonging to the space: user subjects, group members, and organization members (with descendant expansion when the membership row says so), excluding expired elevation memberships. Space **guests are not counted** here. |
| `isPrivate` | The space is members-only. |
| `isGuest` | Guest access is enabled for the space. |
| `creator` | `{ code, name }` as above. |
| `createdAt`, `modifiedAt` | Space creation / last modification instants. |
| `modifier` | Always `null` — **unsupported**, as for applications. |

## Metering and the daily boundary

Request counts come from a dedicated persistent metering store —
never from audit rows. Every HTTP request whose tenant can be resolved
is counted once, classified by outcome (2xx/3xx succeeded, 429
throttled, anything else failed) and attributed:

- **app** — an `sb1_` API token attributes to the application the
  token is bound to; a session request under `/apps/<uuid>/…`
  attributes to that application;
- **multi** — `/search` spans applications: the request is counted
  once in the `multi` bucket and is **never** fanned out into
  per-application rows, so per-application counts never add up to more
  than the tenant total;
- **none** — an authenticated tenant request without an application
  context.

The tenant total for a day is `app + multi + none`; the per-app
`dailyRequestCount` is only the `app` bucket of that application.

Counts aggregate in memory per minute bucket and flush every 15
seconds into `app_request_counters_minute` (a hard kill can lose at
most the unflushed window; metering is statistics, not audit). The
worker rolls minute buckets into `app_request_counters_hourly`
(90-day retention) and closed days into `app_request_counters_daily`
(400-day retention) with move semantics — exactly-once and idempotent.

The day boundary is the **tenant system time zone** (`tenants.timeZone`,
the X-M1 definition shared with the X-S8 reservation instants):
`statistics.localDate`, `statistics.timeZone` and
`statistics.asOf` state exactly which day a response describes.

Coverage honesty: `statistics.meteringStatus` is

- `unknown` — metering has never persisted a bucket for this tenant;
  `dailyRequestCount` is `null` (history is not fabricated as zero);
- `partial` — metering started during the current local day, so the
  counts are a lower bound from `statistics.meteringCoverageStart`;
- `ok` — metering covers the whole current local day so far.

`statistics.meteringCoverageStart` is the first bucket ever persisted
for the tenant, or `null` when `unknown`.
