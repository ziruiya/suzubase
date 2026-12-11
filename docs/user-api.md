# User API (X-S5) — official API list and kintone compatibility coverage

B2-B segment 2. Frozen basis: BATCH2-DOCS-FREEZE-20261210 §1 contract ①②,
§3 X-S5 closure ①–⑤, §9-2; decision §4.6; evidence U-06 (coverage table,
authentication order) and U-17 (TenantAdminService).

## 1. Architecture (contract ②)

- One write channel: every entry — the administration UI (`/tenant/*`), the
  canonical User API (`/directory/*`), the kintone compatibility adapter
  (`/directory/compat/v1/*.json`) and directory CSV (`/directory/csv/*`) —
  calls the same `TenantAdminService` operations (`createUserTx`,
  `updateUserTx`, `changeCodeTx`, `setUserGroupsTx`, `setUserServicesTx`,
  `saveOrganizationTx`, `createGroupTx`, `renameGroupTx`, `setGroupMemberTx`,
  `setGroupUsersTx`, `deleteOrganizationTx`, `deleteGroupTx`, `disableTx`,
  `reactivate`) inside its administration transaction (administrator check +
  tenant row lock). `apps/api/src/directory-api.ts` holds no identity rule of
  its own; it parses input, resolves code locators and orchestrates.
- Identifier axis (closure ①): internal references use immutable UUIDs.
  External codes are locators only: users = login name (`users.login_name`,
  tenant-unique), organizations / groups = `code` (migration 0093,
  tenant-unique, existing rows backfilled with their id). Codes change only
  through the dedicated operation `changeCodeTx`: caller states
  `expectedCode` (stale → 409 `directory_code_conflict`), tenant uniqueness
  (409 `directory_code_duplicate`, unique constraint as backstop), row lock
  under the tenant administration lock, audit `*.code_changed {from,to}`.
  Memberships, ACL subjects and workflow references are untouched.

## 2. Authentication and credential isolation (closure ④⑤, contract ①)

Official order (U-06): API token > password (`X-Cybozu-Authorization`) >
session. SuzuBase, through the single `SessionGuard` merge point:

| Official method | SuzuBase | Behaviour |
|---|---|---|
| API token | Directory management token `Authorization: Bearer sbd1_…` | Current form. Wins when several credentials are sent. |
| Password (`X-Cybozu-Authorization`) | **Not replicated** (closure ⑤) | Sent alone → 401 `password_auth_not_supported`; ignored when a token is present. |
| Session | Tenant administrator session JWT | Accepted (administrator only; ordinary members 403). |

Directory management token = independent credential type on the shared
credential infrastructure (authentication schema, sha256 lookup hash,
SessionGuard, IP policy, deactivation merge point):

- Prefix `sbd1_`, own table `authentication.directory_tokens`, own definer
  verification `authentication.verify_directory_token` (live token, issuer is
  an active human non-guest tenant administrator — checked on every request).
- Scopes fixed at issuance (runtime role has no UPDATE on `scopes`):
  `directory.users.read|write`, `directory.organizations.read|write`,
  `directory.groups.read|write`, `directory.csv.import|export`.
- Closed route mapping: a handler serves a directory token only if it declares
  `@AllowDirectoryScope(scope)`; every other route (application routes,
  `/tenant/*`, token issuance) refuses it. An application token (`sb1_`)
  needs an application action + app id and is refused on every directory
  route; directory scopes cannot be requested for an application token;
  rewriting the token prefix fails the hash lookup.
- Issuance / list / revoke: `GET|POST /tenant/directory-tokens`,
  `POST /tenant/directory-tokens/{id}/revoke` — administrator session only;
  secret shown once; audit `directory_token.issued|revoked`; writes made with
  a token are attributed `detail.credential = {kind:'directory-token', tokenId}`.
- High-privilege isolation: no User API operation grants or removes the tenant
  administrator flag (service set = capability flags only); a directory token
  cannot deactivate, reactivate, rename, re-code or change memberships /
  services of a tenant administrator (403 `directory_admin_target_reserved`)
  — reserved to an interactive administrator session. SAML configuration and
  emergency (break-glass) accounts do not exist yet (W3 not built); they are
  outside every directory scope by construction.

## 3. Official API list (canonical, `/directory`)

| Area | Method / path | Scope |
|---|---|---|
| Users | GET `/directory/users?ids=&codes=&offset=&size=` | users.read |
| | POST `/directory/users` | users.write |
| | GET / PATCH `/directory/users/{id}` | users.read / users.write |
| | **DELETE `/directory/users/{id}` = deactivation, not deletion** | users.write |
| | POST `/directory/users/{id}/deactivate`, `/reactivate` | users.write |
| | PUT `/directory/users/{id}/code` (login-name change) | users.write |
| Organization membership | GET / PUT `/directory/users/{id}/organization` | users.read / users.write |
| Role assignment | GET / PUT `/directory/users/{id}/groups` | users.read / users.write |
| Service-use permissions | GET / PUT `/directory/users/{id}/services` | users.read / users.write |
| Organizations | GET / POST `/directory/organizations` | organizations.read / write |
| | GET / PUT / DELETE (protected) `/directory/organizations/{id}` | organizations.read / write |
| | PUT `/directory/organizations/{id}/code` | organizations.write |
| | GET `/directory/organizations/{id}/users` | organizations.read |
| Groups (roles) | GET / POST `/directory/groups` | groups.read / write |
| | GET / PATCH / DELETE (protected) `/directory/groups/{id}` | groups.read / write |
| | PUT `/directory/groups/{id}/code` | groups.write |
| | GET / PUT `/directory/groups/{id}/users` | groups.read / write |
| CSV | GET `/directory/csv/formats` | csv.import |
| | GET `/directory/csv/export?target=` | csv.export |
| | POST `/directory/csv/preflight` | csv.import |
| | GET `/directory/csv/jobs/{id}`, `/errors` (CSV download) | csv.import |
| | POST `/directory/csv/jobs/{id}/execute` | csv.import |

DELETE semantics are stated in the OpenAPI description of both DELETE
operations (closure ②, deviation registered in frozen §9-2). Permanent user
deletion is not exposed. Organization / group DELETE is the existing protected
removal (409 while members, children or references exist).

## 4. kintone compatibility coverage (U-06 table)

Adapter: `/directory/compat/v1/*.json`, code parameters resolved to ids,
multi-item requests atomic. Path spelling: only `users.json` is spelled out in
the U-06 evidence; the other adapter paths follow the official endpoint
grouping and are **not verified letter-by-letter against cybozu.dev**.

| Official endpoint group (U-06) | SuzuBase canonical | Compat adapter | Status |
|---|---|---|---|
| Users GET/POST/PUT/DELETE users.json | `/directory/users*` | GET/POST/PUT/DELETE `users.json` | Covered. DELETE = deactivation (deviation §9-2). Fields: id, code, name, email, valid, primaryOrganization; the extended profile fields of the official user entity (surName, phone, locale, …) are **not modelled** in SuzuBase. |
| Login-name update | PUT `/directory/users/{id}/code` | PUT `users/codes.json` | Covered (dedicated code change). |
| User organizations / titles | GET/PUT `/directory/users/{id}/organization` | GET/PUT `user/organizations.json` | Partial: one primary organization per member; titles (役職) **not modelled**. |
| User groups (roles) | GET/PUT `/directory/users/{id}/groups` | GET/PUT `user/groups.json` | Covered. |
| User services | GET/PUT `/directory/users/{id}/services` | GET/PUT `user/services.json` | Covered with SuzuBase's service set (canCreateApps, canManageRecycleBin, canReadArchivedFields); the official product list (kintone, Garoon, …) has no SuzuBase counterpart. |
| Organizations CRUD + code + users | `/directory/organizations*` | `organizations.json`, `organizations/codes.json`, `organization/users.json` | Covered; DELETE = protected removal. |
| Groups CRUD + code + users get/update | `/directory/groups*` | `groups.json`, `groups/codes.json`, `group/users.json` | Covered; DELETE = protected removal. Official "Dangerous Zone" scope for removing Administrators-group members ↔ SuzuBase: administrators are untouchable by directory tokens. |
| CSV 7 targets, upload → execute → result (async) | `/directory/csv/*` (6 targets) | — | Partial: users, organizations, groups, user_organizations, user_groups, user_services; 役職情報 (titles) not modelled. Synchronous preflight → execute with job record instead of async upload; failure semantics per closure ③. |

## 5. Directory CSV (closure ③)

- Preflight validates against current data, stores a job (target, sha256 of
  the content, impact preview per row, row errors, `impactDigest`); raw content
  (may contain passwords) is never stored. Expires after 1 hour.
- Execute requires the same content and the confirmed `impactDigest`, and
  re-plans inside the execution transaction (data changed → 409
  `csv_preview_stale`).
- `mode=atomic` (default): any validation or write error → nothing written,
  422 `csv_atomic_rejected` with every row error; job → `failed`.
- `mode=partial` (explicit): each row is one savepoint unit; a row depending on
  a failed row (organization parent in the same file) is not written
  (`dependency_failed`); job → `completed_with_errors`.
- Error download: `GET /directory/csv/jobs/{id}/errors` (line, column, code,
  message; formula-escaped).
- Duplicate submission: `requestKey` (unique per tenant) returns the same job
  for the same content, 409 for different content. Idempotent retry:
  executing a finished job replays its stored result without writing.

## 6. Tests

`packages/db/test/b2b-seg2-user-api.test.cjs` (B2B-S2-01 … S2-10).
