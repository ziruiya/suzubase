# Integration connectors (J5 wave 1)

Status: framework implemented; **factory FeatureGate state is `preview`**
(since J5-2, scope verdict 2026-12-25: tenant administrators can
configure the surface and promote their tenant) and real Microsoft 365
live verification has NOT been performed. Per the 2026-12-13 ledger
ruling this wave closes on mock contract proof only. Nothing in this
document claims that SuzuBase is connected to, or has been verified
against, a real Microsoft 365 tenant.

## What this is

A first-class connector framework for automation scenarios:

- A tenant administrator registers a **connection** (Microsoft Teams or
  Microsoft Outlook), authorizes it once through a delegated OAuth flow,
  and scenarios then act through it as new automation action types.
- Execution reuses the existing automation engine end to end: rule
  versions, permission grants, preflight, runs and per-action run rows.
  No second execution engine exists.
- Connections are deliberately separate from the X-W5 external-app /
  SIEM surface (inbound data and log forwarding) and from the automation
  WEBHOOK action (fire-and-forget outbound HTTP with an HMAC signature).
  A connector connection is a long-lived, revocable, delegated identity
  with target enumeration; neither of the other two has that shape.

Wave 1 is action-only. J5-3 adds the OneDrive service, two file
actions (upload / download) and a polling differential-detection
trigger (`connector.fileChanged`); J5-4 adds the SharePoint service
on the same Graph drives model (upload / download addressed by drive
id, folder creation, list-item append) and extends the detection
trigger to SharePoint site drives; there is still no bidirectional
synchronization.

## The two-layer model (U-J-17 stand-in)

kintone-side "project" grouping is represented without a project master:
scenarios (automation rules) carry a free-text **group** label
(`automation_rule_versions.group_name`), and scenario lists group by it.
No project table, no project CRUD.

## Authorization model (U-J-21)

- Connections are managed by **tenant administrators only**. Every
  endpoint under `/tenant/connector-connections` refuses non-administrators.
- Authorization is **delegated OAuth 2.0** against Microsoft Entra ID:
  authorization-code flow with PKCE (S256) and a state check. The
  refresh token is stored encrypted (the gcm1 envelope shared with
  webhook secrets) and refreshed lazily on use; API responses expose
  only `credentialSet`, never credential material.
- Flow shape: `POST /:id/authorize-start` returns the authorize URL; the
  administrator completes consent in the browser; the web surface hands
  the returned `code`/`state` to `POST /:id/authorize-complete`, which
  exchanges the code, reads the account profile (`GET /me`) and marks
  the connection `active` with the authorized account as `subject`.
  The completion step is a **manual paste**: the administrator copies
  the full redirect URL from the browser address bar into the panel,
  which extracts `code`/`state` from it. There is deliberately **no
  served `/connector-callback` page** on the web surface (F-3 note,
  J5-3 — this corrects the Entra preparation package §5.2, which must
  not promise one): the registered redirect URI only has to match
  `SUZUBASE_CONNECTOR_REDIRECT_URI` verbatim, and any page the browser
  lands on after consent — including an error page of the web app
  itself — is fine, because only the URL in the address bar is used.
- Connection states: `pending_auth`, `active`, `expired`, `revoked`,
  `error`. Expiry is **visible**: when a refresh fails with
  `invalid_grant`, the connection flips to `expired` with
  `lastErrorCategory = auth_expired`, and re-authorization is the remedy.
  On the **transition** into `expired`, every tenant administrator
  receives a notification-center notice and, by default, one email
  (Q9, scope verdict 2026-12-25). The operator can turn the mail off
  with `SUZUBASE_CONNECTOR_EXPIRY_EMAIL=0`; the tenant-wide mail kill
  switch and each member's own mail switch still apply at delivery.
  Repeated failures against an already-expired connection do not
  notify again; a re-authorization followed by a new expiry does.
  Mechanically (F-1, J5-3): every successful authorize-complete bumps
  the connection's authorization generation (`auth_epoch`), and the
  notification dedup key binds to that generation — dedup collapses
  only duplicate firings of the SAME transition (for example both
  expiry flip points racing one expiry, which still notifies exactly
  once), while a genuine second transition later the same day carries
  the new generation and notifies again.
- **Admin consent**: if the connected organization has not granted admin
  consent for the application, the failure is classified separately as
  `consent_required` (HTTP 422) and the response carries an
  `adminConsentUrl` plus guidance. It is never flattened into a generic
  authorization failure.
- Deployment prerequisite (operator, not part of this change): an Entra
  application registration with the delegated scopes below, and the
  environment variables `SUZUBASE_CONNECTOR_ENTRA_CLIENT_ID`,
  `SUZUBASE_CONNECTOR_ENTRA_CLIENT_SECRET` and
  `SUZUBASE_CONNECTOR_REDIRECT_URI`. All three must be set for the
  deployment to count as configured: `GET /tenant/connector-connections/usage`
  reports `configured`, the administration panel presents an explicit
  "not configured" state while it is false, and authorization cannot
  start. The compose file passes the whole `SUZUBASE_CONNECTOR_*`
  family to both the api and the worker services. Graph/Entra base URLs can be
  overridden via `SUZUBASE_CONNECTOR_GRAPH_BASE_URL` /
  `SUZUBASE_CONNECTOR_ENTRA_BASE_URL`; plain-http endpoints are refused
  except loopback endpoints when `SUZUBASE_CONNECTOR_ALLOW_LOCAL_ENDPOINTS=1`
  (test stacks only).

Delegated scopes:

- Teams: `openid profile offline_access User.Read Team.ReadBasic.All Channel.ReadBasic.All ChannelMessage.Send`
- Outlook: `openid profile offline_access User.Read Calendars.ReadWrite Mail.Send`
- OneDrive: `openid profile offline_access User.Read Files.ReadWrite`
- SharePoint: `openid profile offline_access User.Read Sites.ReadWrite.All`

## Actions

| Action type | Connection | Effect (Microsoft Graph contract) |
| --- | --- | --- |
| `CONNECTOR_TEAMS_POST` | teams | `POST /v1.0/teams/{teamId}/channels/{channelId}/messages` with a text body |
| `CONNECTOR_OUTLOOK_EVENT` | outlook | `POST /v1.0/me/calendars/{calendarId}/events` (or `/me/events`) |
| `CONNECTOR_OUTLOOK_MAIL` | outlook | `POST /v1.0/me/sendMail` |
| `CONNECTOR_ONEDRIVE_UPLOAD` | onedrive | `PUT /v1.0/me/drive/root:/{path}:/content` (simple upload, ≤ 4 MiB per file) for every attachment of the trigger record's source field; `folderPath` is template-rendered |
| `CONNECTOR_ONEDRIVE_DOWNLOAD` | onedrive | `GET /v1.0/me/drive/items/{id}` + `GET .../content` (redirect followed without the bearer token, per the Graph contract) for the item addressed by `itemId` or `itemPath`; the bytes land as a new tenant file attached to the trigger record's target field |
| `CONNECTOR_SHAREPOINT_UPLOAD` | sharepoint | the OneDrive upload body under the named drive: `PUT /v1.0/drives/{driveId}/root:/{path}:/content`; same `file_references` binding check, same 4 MiB simple-upload ceiling |
| `CONNECTOR_SHAREPOINT_DOWNLOAD` | sharepoint | the OneDrive download body under the named drive: `GET /v1.0/drives/{driveId}/items/{id}` + `GET .../content`; same traversal-segment refusal at the validation layer |
| `CONNECTOR_SHAREPOINT_CREATE_FOLDER` | sharepoint | `POST /v1.0/drives/{driveId}/items/{parentId\|root}/children` with conflict behavior `fail`; `folderName` is template-rendered |
| `CONNECTOR_SHAREPOINT_APPEND_ITEM` | sharepoint | `POST /v1.0/sites/{siteId}/lists/{listId}/items` with a `fields` set whose values resolve from the trigger record (source mode, under the run's readable-field grant) or from constants |

Message, subject and body support the automation template syntax
(`{{fieldId}}`) and render under the same field-masking rules as the
NOTIFY action (the run's readable field set). Each action type is its
own grant operation: a rule only runs connector actions its grant lists.

Upload safety: the file ids are read from the trigger record under the
run's readable-field set, and every id must be bound to that record by
`file_references` (the engine-maintained attachment ledger) before any
byte leaves — a crafted record payload cannot exfiltrate an unrelated
tenant file through the connection.

Target pickers (teams, channels, calendars, drives) enumerate through
`GET /tenant/connector-connections/:id/teams`,
`.../teams/:teamId/channels`, `.../calendars` and `.../drives`, i.e.
only what the authorized account itself can see in Microsoft Graph.
SharePoint adds `.../sites`, `.../sites/:siteId/drives` and
`.../sites/:siteId/lists` with the same property: the provider's site
search only returns sites the authorized account can access, and a
site outside that visibility answers exactly like a site that does
not exist, so enumeration can neither list it nor leak its existence.
There is no way to enumerate another tenant's connections or targets
outside the authorized account's own visibility.

## Change detection (J5-3): the `connector.fileChanged` trigger

A rule may trigger on external file changes instead of record events.
The trigger configuration (`trigger.connectorFileWatch`) names a
OneDrive connection, an optional folder item id (default: the drive
root), the change kinds to fire on (`added`, `changed`; default both)
and `fileMappings` that shape the record each change materializes.
J5-4: naming a `driveId` instead binds the watch to that SharePoint
site drive on a SharePoint connection — the delta feed, cursor,
ledger and backoff semantics are the same, only the drive addressing
changes (`/drives/{driveId}` instead of `/me/drive`). Preflight
requires the pairing to be consistent: a watch with a drive id needs
a SharePoint connection, a watch without one needs OneDrive.

Semantics (frozen for this wave):

- **Polling delta, no webhooks.** The worker polls the folder's Graph
  delta feed. The interval is `SUZUBASE_CONNECTOR_POLL_INTERVAL_SECONDS`
  (default 900, floor 300 — values below the floor are clamped up).
- **Baseline first.** The first poll of a watch only records the
  current folder contents as the baseline and fires nothing; only
  changes after the baseline fire.
- **Materialization.** A fired change creates exactly one record in
  the rule's own app (as the grant approver, through the normal
  record-write funnel) and runs the rule's actions on it. Mapping
  sources are reserved item keys — `filename`, `fileid`, `fileurl`,
  `filesize`, `filemodified`, `changekind`, and `file` (the item's
  bytes, downloaded into an attachment field) — never app fields, so
  detection cannot read or leak record data. The mapped target fields
  are part of the rule's grant surface (writable fields), revalidated
  on every poll exactly like action grants; a rule whose grant no
  longer covers execution latches into authorization-paused and its
  watch pauses with it.
- **Dedup / idempotency.** Every observed (item, etag) pair is
  ledgered in `connector_file_events` under a unique constraint before
  anything fires; a change is materialized at most once, across poll
  retries, worker restarts and delta re-presentations. One pass fires
  at most 200 changes; beyond that the cursor does not advance and the
  remainder is re-presented next pass (dedup makes that safe).
- **Failure handling.** A failed poll does not advance the cursor; the
  watch backs off exponentially (interval ×2^n, capped at ×16) with
  the failure recorded on the watch row, and the next successful pass
  resumes exactly where the failed one stopped. Folder items and
  deletion markers are ledgered-skipped (they never materialize).
- **Visibility.** Detection only ever sees what the connection's
  authorized account can see in its own drive; watch state is
  tenant-scoped (RLS) and no surface enumerates another tenant's
  watches, items or connections.

## Failure taxonomy

Every failed connector step is recorded on its run action with a stable
error code, and tenant administrators receive one notification per
failed run action in the notification center (an optional per-action
`errorNotifyEmail` flag also queues the notification email; default
off):

| Category | Code | Meaning |
| --- | --- | --- |
| auth_expired | `CONNECTOR_AUTH_EXPIRED` | Authorization expired or revoked; re-authorization required |
| forbidden | `CONNECTOR_FORBIDDEN` | The authorized account lacks permission for the target |
| rate_limited | `CONNECTOR_RATE_LIMITED` | Provider returned 429 (Retry-After is surfaced in the message) |
| upstream | `CONNECTOR_UPSTREAM_ERROR` | Provider 5xx or unreachable |
| configuration | `CONNECTOR_CONFIGURATION_ERROR` | Target does not exist or the request is invalid for the provider's state |
| internal | `CONNECTOR_INTERNAL` | SuzuBase-side failure (e.g. undecryptable stored credentials) |
| usage_cap | `CONNECTOR_USAGE_CAP_REACHED` | Monthly tenant step cap reached (see below) |
| consent_required | `CONNECTOR_CONSENT_REQUIRED` | The connected organization has not granted admin consent |

Preflight additionally blocks publication when a referenced connection
is missing (`CONNECTOR_CONNECTION_NOT_FOUND`), belongs to the other
service (`CONNECTOR_SERVICE_MISMATCH`) or is not `active`
(`CONNECTOR_CONNECTION_NOT_ACTIVE`).

## Usage protection

Connector steps (succeeded + failed connector run actions in the
current calendar month) are counted per tenant from run history — no
separate usage table. When the count reaches the operator-configured
cap (`SUZUBASE_CONNECTOR_MONTHLY_STEP_CAP`, default 1000), further
connector actions fail closed with `CONNECTOR_USAGE_CAP_REACHED` and
the administrators receive one notification per month.

## Audit

Connection create / update / delete / authorize / revoke are written to
the tenant audit log as `connector.connection.create`,
`connector.connection.update`, `connector.connection.delete`,
`connector.authorize` and `connector.revoke`.

## Rollout

The FeatureGate `j5-connectors` ships with factory state `preview`
(J5-2): tenant administrators can open the Directory connector panel,
register connections and promote their own tenant to `available`;
members see nothing until then. The factory state deliberately does
NOT become `available`: promotion of the factory default to fully
available waits for the deferred live-verification gate against a real
Microsoft 365 tenant, and a tenant whose gate is at `preview` must not
be described as connected to Microsoft 365.
