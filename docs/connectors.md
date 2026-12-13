# Integration connectors (J5 wave 1)

Status: framework implemented; **factory FeatureGate state is `deferred`**
and real Microsoft 365 live verification has NOT been performed. Per the
2026-12-13 ledger ruling this wave closes on mock contract proof only.
Nothing in this document claims that SuzuBase is connected to, or has
been verified against, a real Microsoft 365 tenant.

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

Wave 1 is action-only. Change detection (polling triggers) is a later
wave; there is no bidirectional synchronization.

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
- Connection states: `pending_auth`, `active`, `expired`, `revoked`,
  `error`. Expiry is **visible**: when a refresh fails with
  `invalid_grant`, the connection flips to `expired` with
  `lastErrorCategory = auth_expired`, and re-authorization is the remedy.
- **Admin consent**: if the connected organization has not granted admin
  consent for the application, the failure is classified separately as
  `consent_required` (HTTP 422) and the response carries an
  `adminConsentUrl` plus guidance. It is never flattened into a generic
  authorization failure.
- Deployment prerequisite (operator, not part of this change): an Entra
  application registration with the delegated scopes below, and the
  environment variables `SUZUBASE_CONNECTOR_ENTRA_CLIENT_ID`,
  `SUZUBASE_CONNECTOR_ENTRA_CLIENT_SECRET` and
  `SUZUBASE_CONNECTOR_REDIRECT_URI`. Graph/Entra base URLs can be
  overridden via `SUZUBASE_CONNECTOR_GRAPH_BASE_URL` /
  `SUZUBASE_CONNECTOR_ENTRA_BASE_URL`; plain-http endpoints are refused
  except loopback endpoints when `SUZUBASE_CONNECTOR_ALLOW_LOCAL_ENDPOINTS=1`
  (test stacks only).

Delegated scopes:

- Teams: `openid profile offline_access User.Read Team.ReadBasic.All Channel.ReadBasic.All ChannelMessage.Send`
- Outlook: `openid profile offline_access User.Read Calendars.ReadWrite Mail.Send`

## Actions

| Action type | Connection | Effect (Microsoft Graph contract) |
| --- | --- | --- |
| `CONNECTOR_TEAMS_POST` | teams | `POST /v1.0/teams/{teamId}/channels/{channelId}/messages` with a text body |
| `CONNECTOR_OUTLOOK_EVENT` | outlook | `POST /v1.0/me/calendars/{calendarId}/events` (or `/me/events`) |
| `CONNECTOR_OUTLOOK_MAIL` | outlook | `POST /v1.0/me/sendMail` |

Message, subject and body support the automation template syntax
(`{{fieldId}}`) and render under the same field-masking rules as the
NOTIFY action (the run's readable field set). Each action type is its
own grant operation: a rule only runs connector actions its grant lists.

Target pickers (teams, channels, calendars) enumerate through
`GET /tenant/connector-connections/:id/teams`,
`.../teams/:teamId/channels` and `.../calendars`, i.e. only what the
authorized account itself can see in Microsoft Graph. There is no way
to enumerate another tenant's connections or targets outside the
authorized account's own visibility.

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

The FeatureGate `j5-connectors` ships with factory state `deferred`:
every connector surface answers as nonexistent until a tenant
administrator sets the gate to `preview` or `available`. Promotion to a
less restrictive factory state waits for the deferred live-verification
gate against a real Microsoft 365 tenant.
