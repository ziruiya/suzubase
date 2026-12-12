# External applications (X-W5)

SuzuBase can surface an application whose records live in an external
system — a REST/JSON API or a relational database — and read/write them
**through** to that system on every operation. Nothing is copied into
SuzuBase: no records, no search-index entries, no aggregation input.

Spec: `BATCH3D-XW5-SPEC-20261212.md` (batch 3-D). Items the kintone
specification does not publish (spec section 8, U-1..U-10, U-13) are
**not** guessed here; where this implementation makes its own choice it
is marked **[self-house rule]**.

## Surfaces

- Tenant administration (tenant administrators only, behind the
  `xw5-external-apps` feature gate):
  - `GET/POST /tenant/external-connections`,
    `PUT/DELETE /tenant/external-connections/:id`,
    `POST /tenant/external-connections/:id/test`
  - `GET/POST /tenant/external-apps`, `GET/PUT/DELETE /tenant/external-apps/:id`,
    `POST /tenant/external-apps/:id/verify`
- Live record gateway (members, per the target app's field permissions):
  - `GET /tenant/external-apps/:appId/records` (`limit` 1..100, cursor, `sort=code:asc|desc`)
  - `GET/PUT/DELETE /tenant/external-apps/:appId/records/:key`
  - `POST /tenant/external-apps/:appId/records`
  - `POST /tenant/external-apps/:appId/records/batch` (per-row results, never all-or-nothing)
  **[self-house rule]** External records live on this dedicated surface
  because the internal record routes address records by SuzuBase UUID;
  external primary keys are arbitrary strings/integers. The internal
  record routes refuse external applications explicitly (400) so an
  internal create can never persist a copy of external data.

The feature is registered as the tenant feature gate
`xw5-external-apps` (factory state `deferred`); every surface above is
checked through `FeatureGateService` and is invisible to a tenant while
the gate is not usable, per the gate semantics. Connections are created
**disabled** and serve no traffic until an administrator enables them.

## Data model

- `external_connections` — one row per connection: kind
  (`rest` | `relational_db`), JSON config, the per-connection
  private-network flag (U-11), and the credential, AES-256-GCM
  encrypted at rest (the AI/webhook envelope) and never returned by any
  read (`credentialSet` only). Creating a connection — and enabling the
  private-network flag later — requires the administrator to
  acknowledge the W2 caveat (`caveatAcknowledged`).
- `external_apps` — binds a normal SuzuBase application (fields, ACL
  and app lists ride the existing app framework) to a connection, an
  entity definition, the primary-key external name, optional conflict
  detection, a `validated` flag and a definition version. Changing the
  definition resets `validated`; the gateway refuses unvalidated apps.
- `external_app_fields` — the field mapping (external name, external
  type, writable flag, primary-key flag, select-option pairs).

## Definitions

### REST / JSON

Connection config: `baseUrl`, `authType`
(`none` | `bearer` | `api_key_header` | `basic`), `authHeaderName?`,
`authUsername?` (basic), `defaultHeaders?`, `tlsVerify` (default true).

Entity: `resourcePath`, `operations` — path templates relative to
`baseUrl` with a `{key}` placeholder: `list`, `get`, `create`,
`update` (PUT or PATCH via `updateMethod`), `delete`; `listShape`
(`array` | `items`); `paging` (`offset_limit` | `cursor` | `none` with
declared parameter names); `listParams` (external name → query
parameter); `sortParam`; `maxRows`.
**[self-house rule]** Only filters/sorts declared in the definition
are pushed to the external side; undeclared ones are refused
explicitly (`unsupported`) — results are never post-filtered locally
(spec 4.1-3).

### Relational database

Connection config: `engine` **[self-house rule — spec draft position,
confirmed at freeze: PostgreSQL and MySQL]**, `host`, `port`,
`database`, `authUser`, `tlsMode` (`require` | `disable`), `poolMax`
(≤ 8). Entity: `table`, `readOnly`, `maxRows?`. Identifiers are quoted
per engine and never interpolated from values; every value is a bound
parameter. One client pool is kept per
(connection, config, private-network flag, entity) fingerprint.

**Views are read-only by object type (XW5-P2-1).** At definition time
and at verification time the bound object is probed in the external
catalog (`information_schema.tables` on both engines); a view binding
is stored with `readOnly: true` whatever was declared, and the
application view shows that state. Independently of the stored flag,
the write path probes the object type and refuses writes to a view
(`unsupported`) -- including definitions stored before this rule
existed with `readOnly: false`. This cannot be delegated to the
external side: PostgreSQL accepts writes through simple
(auto-updatable) views, so only non-updatable views would refuse on
their own. A definition whose probe was inconclusive (source
unreachable, object not yet visible) is stored as declared; it stays
unverified until verification re-probes, and its writes remain guarded
by the write-path probe.

## Conflict detection

Optionally declared per application: `etag` (REST: the read ETag is
sent back as `If-Match` on update; a 412 is a conflict) or
`version_field` (the named external column is compared on update).
Updates to such applications require the `conflictToken` from the last
read. Without a declared mechanism the application view shows
`conflictUndetectable` and the W3 caveat is displayed.

## Write-through failure behavior (spec 4.3)

Failures are classified and returned as `{category, message}` with the
mapped HTTP status; every failed write also lands in the tenant audit
log as `external-app.write-failed` (F12).

| Case | Category / status |
|---|---|
| F1 unreachable / DNS / connection refused | `unreachable` / 502 |
| F2 read timeout | `timeout` / 502 |
| F2/F6 write timeout or lost response | `uncertain` / 502 — the write may have landed; the response says the result is unknown |
| F3 auth failure (401/403) | `auth` / 502 |
| F4 validation failure (400/422, DB constraint) | `validation` / 422, external message surfaced |
| F5 server error (5xx), redirects (never followed) | `server` / 502 |
| F7 target gone (404 on update/delete) | `gone` / 404 |
| F8 conflict (412 / version mismatch) | `conflict` / 409 |
| F9 type-conversion failure | read: the row is shown with a per-field `rowError`; write: `conversion` / 422 before anything is sent |
| F10 connection disabled / app not validated | `disabled` / 503 |
| F11 DB pool exhausted (2s acquire) | `pool_exhausted` / 503, no queueing |
| F12 batch partial failure | per-row `{index, ok, id, category, message}`; accepted rows stay |

## Lookups from internal records (U-12, main-line ruling)

A lookup field on an internal record may target an external
application. The value is resolved **live** at read time (preview,
reference search, related-record lists). It is **never copied** into
the internal record: the create/update path validates that the key
currently resolves on the external side and stores nothing (no copied
values, no `record_references` row); the lookup refresh action is
refused for external sources with an explicit message; when the
external side is unreachable the surfaces return an explicit error
instead of stale values.

## Security boundaries

- REST targets must be `https` on public addresses (the shared SSRF
  gate: DNS is resolved, every resolved address must be public, the
  connection is pinned to the resolved address, redirects are never
  followed). **[self-house rule]** A test-only environment flag
  (`SUZUBASE_XW5_ALLOW_LOCAL_ENDPOINTS=1`) additionally permits
  loopback `http` targets so the batch's own local stub can be
  exercised; it is off by default, never set in production, and does
  not affect database address checks.
- Private-network database targets (U-11, main-line ruling) are
  allowed **only** for relational-database connections, only when the
  tenant administrator enables the per-connection
  `allowPrivateNetwork` flag with the W2 caveat acknowledged, and
  every (re)connect re-resolves and re-checks the address and pins the
  connection to it.
- Credentials are write-only in the API and encrypted at rest; they
  never appear in responses, audit details, or logs.
- A database connection test probes whether the account can run DDL
  and reports `ddlWarning` (the W3-account warning) when it can.
- External connection pools tolerate the external server terminating
  idle connections (restart, admin kill): a terminated idle connection
  can never crash the API process.

## Caveats shown to administrators (spec section 5)

- W1 (records surface, returned with every list response): the data
  lives in the external system; visibility follows the external
  system's own permissions, which are managed separately from SuzuBase
  app permissions.
- W2 (connection creation / private-network flag): every user of the
  connection may reach whatever the external account can reach (within
  SuzuBase app permissions); use a least-privilege external account;
  row-level permissions cannot be controlled from SuzuBase.
- W3 (applications without conflict detection): conflicts with changes
  made on the external side cannot be detected; a save may overwrite
  newer external content.

## Deliberate exclusions (spec section 0)

No bulk import/migration tooling, no external full-text search, no
transactions spanning SuzuBase and an external system, no external
workflow/process targets, no attachment (file) fields in v1, no
GraphQL/OData/SOAP sources, and external data never enters the
full-text search index, aggregations, or backups.
