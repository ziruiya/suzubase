# Search scope designation and member time format

Two member/administrator-facing settings delivered with the N4 batch.

## Whole-search scope designation （検索対象/除外）

Applications and spaces can be designated as excluded from the
whole-tenant search. The designation is enforced **in the search
indexer**, not as a display filter:

- `apps.search_excluded` / `spaces.search_excluded` (migration 0112,
  default `false` — everything stays searchable unless designated).
- When an application is excluded — directly, or because its space is
  excluded — the indexer deletes its documents and skips re-indexing
  them, for every searcher including administrators. Record-level
  authorization is unchanged and orthogonal: exclusion never widens or
  narrows who may open a record, it only removes it from search.
- Restoring the designation re-indexes the application.
- Both changes are written to the tenant audit log
  (`app.search-scope.update` / `space.search-scope.update`).

Administrators manage the flags in the application basic settings and
in the space settings ("全体検索の対象外にする").

## Member time format (12h / 24h)

Members can override the clock format used when times are rendered
for them, next to the existing language and display-time-zone member
overrides:

- `tenant_members.time_format` is `NULL` (platform default, 24h),
  `'12h'`, or `'24h'` (migration 0112).
- `GET /auth/profile` returns `timeFormat` (the effective value) and
  `memberTimeFormat` (the raw override). `PUT /auth/profile/locale`
  accepts `timeFormat` (`'12h'`, `'24h'`, or `null` to clear).
- The web client renders times through the member's effective format
  across record views, lists, charts, comments, notifications, print,
  and the performance panel; timestamps stored or exchanged in
  machine form are unaffected.
- N4-P3-2 (2026-12-14 hygiene batch): the remaining display surfaces
  were swept onto the same rendering (`formatMemberTimestamp` in
  apps/web/src/api.ts) -- the workflow runtime timeline, the
  administration / operations panels (SIEM, governance, tenant admin,
  secure access, SAML, basic gate, index settings, password policy,
  import/export, integrations, settings version history, portal
  version history, people, public-form submissions, space posts, and
  chart snapshot lists). Date-only renderings and machine-facing
  server-side formats are unchanged by design.
- CSV export with `dateFormat=local` renders in the **member's
  effective** locale: the member's display-time-zone override when set
  (otherwise the tenant time zone) and the member's time format.
