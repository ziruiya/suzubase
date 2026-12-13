# MCP gateway (J3)

SuzuBase exposes a Model Context Protocol server equivalent to the
official kintone local MCP server: the same 29 tools, the same
read/write/destructive annotations, implemented as thin adapters over
the SuzuBase service layer. Every tool executes through the same
authorization, publish-gate and audit paths as the REST surface — the
gateway never touches the database directly.

## Endpoint and transport

- Process: `apps/api/dist/mcp.js` (third API entry point, alongside
  the HTTP API and the worker). In compose it runs as the `mcp`
  service.
- `POST /mcp` — Streamable HTTP, stateless, JSON responses
  (`initialize`, `tools/list`, `tools/call`). `GET`/`DELETE /mcp`
  return 405, per the stateless profile.
- `GET /health` — liveness + database check.
- Port: `PORT` (default 3001; compose maps `127.0.0.1:${MCP_PORT:-3001}`).

## Enabling the surface (FeatureGate)

The gateway is gated by the tenant feature gate **`j3-mcp`**, whose
factory state is **deferred**: for a tenant that has not enabled it,
the gateway answers as if the surface did not exist (404), for every
credential. A tenant administrator enables it under the tenant's
feature-gate settings (`PUT /tenant/feature-gates/j3-mcp` with
`{"state": "available"}`; `preview` limits the surface to tenant
administrators). Disabling the gate keeps all credentials and audit
data; re-enabling restores the surface exactly as it was.

## Credentials

Two credential axes, mirroring the official password / API-token
split. The credential is sent as `Authorization: Bearer <token>`.
Session cookies/JWTs and every other SuzuBase token family
(`sba1_`, `sbd1_`, `sbs1_`, SCIM, SIEM, directory tokens) are refused.

| Axis | Credential | How to obtain | Reach |
| ---- | ---------- | ------------- | ----- |
| Primary | OAuth access token (`sbo1_`) | Register a client (`POST /tenant/oauth-clients`), run the authorization-code + PKCE flow with the scopes below and the application list to grant. | All tools except schema writes (see grading). Per-application reach is bounded by the grant. |
| Secondary | Application token (`sb1_`) | Issue per application (`POST /apps/{appId}/tokens`) with the actions below. | Bound to its own application. Required for schema writes (action `manage`). Cannot reach tenant-level tools. |
| Search only | Search token (`sbg1_`) | Issue under search administration (`POST /search/admin/tokens`). | `kintone-search` only. |

The issuer's live state is re-derived on every request: a disabled
member, a revoked grant/token, or a shrunk permission set takes
effect immediately. System principals and guest members are refused
on every axis, exactly as on the REST machine surfaces.

## Grading (enforced server-side on every call)

`tools/list` always returns all 29 tools; annotations are hints.
Authorization is enforced inside `tools/call`, and refused calls are
still written to the audit trail (see below).

| Tool family | OAuth scope | `sb1_` action |
| ----------- | ----------- | ------------- |
| Record reads (`get-records`, `get-record-comments`) | `records:view` / `comments:view` | `view` |
| Schema reads on the published surface (`get-app`, `get-form-fields`, `get-form-layout`) | `schema:view` | `view` |
| Schema reads whose service layer requires app management (`get-general-settings`, `get-customization`, `get-process-management`, `get-app-deploy-status`) | `schema:view` | `manage` |
| File download (`download-file`) | `files:view` | `view` |
| Record create / comment (`add-records`, `add-record-comment`) | `records:add` / `comments:add` | `create` |
| Record update (`update-records`) | `records:edit` | `edit` |
| Record delete (`delete-records`) | `records:delete` | `delete` |
| Status transitions (`update-statuses`) | `workflow:execute` | `workflow:execute` |
| **Schema writes** (7 tools: `add-form-fields`, `update-form-fields`, `delete-form-fields`, `update-form-layout`, `patch-form-layout`, `deploy-app`, `update-general-settings`) | **refused** — no `schema:write` scope exists and none is added | `manage` (required) |
| Tenant-level tools (`get-apps`, `search`, `add-app`, `add-space-from-template`, `update-space`, `delete-space`) | no scope category exists in the frozen scope set: the grant plus the service layer's own ACL re-derivation govern | refused |

Additional bindings:

- `sb1_` tokens are bound to their application: naming any other
  `appId` is refused.
- OAuth `kintone-search` requires an `appId` inside the grant.
  Tenant-wide search is the `sbg1_` path (the REST global-search
  surface refuses OAuth entirely).
- OAuth `kintone-get-apps` is intersected with the grant's
  applications.

## Tools (29)

Read (13): `kintone-get-apps`, `kintone-get-app`,
`kintone-get-form-fields`, `kintone-get-form-layout`,
`kintone-get-process-management`, `kintone-get-app-deploy-status`,
`kintone-get-general-settings`, `kintone-get-customization`,
`kintone-get-records`, `kintone-get-record-comments`,
`kintone-download-file`, `kintone-get-space`, `kintone-search`.

Write (16): `kintone-add-records`, `kintone-update-records` †,
`kintone-delete-records` †, `kintone-update-statuses` †,
`kintone-add-record-comment`, `kintone-add-app`,
`kintone-add-form-fields`, `kintone-update-form-fields` †,
`kintone-delete-form-fields` †, `kintone-update-form-layout` †,
`kintone-patch-form-layout` †, `kintone-deploy-app` †,
`kintone-update-general-settings` †,
`kintone-add-space-from-template`, `kintone-update-space` †,
`kintone-delete-space` †. († = destructive annotation, as in the
official table.)

Record `data` keys are fieldIds and every value is a string —
numbers as decimal strings, multi-value and attachment fields as JSON
strings — identical to the REST `data` shape. `download-file` returns
the file as an embedded resource block (base64) plus a metadata text
block; nothing is written to a server directory.

## Audit and rate limiting

Every `tools/call` — success, grading denial, and service error —
writes one tenant audit event `mcp.tool.call` with the tool name, the
credential kind/id, the target app/record, and the outcome. Calls are
rate-limited per credential (default 300/minute;
`SUZUBASE_MCP_RATE_LIMIT_PER_MINUTE`, `0` disables). IP policy
applies to the gateway exactly as to the REST machine surfaces.

## Limitations (frozen for this group)

- No Documentation-MCP equivalent (that server describes the vendor's
  own documentation, not tenant data).
- No MCP primitives beyond tools (no resources, prompts, or
  sampling).
- **No file-upload tool** — the official tool set has none either.
  Attachment fields are written by referencing existing uploaded
  fileIds in record data; an unknown fileId is refused with an
  explicit error, never silently ignored.
- No guest-space surface: guest principals are refused at the
  credential layer.
- No stdio local package; the gateway is the remote (Streamable HTTP)
  form. (The official remote MCP is announced for spring 2027; this
  surface follows the local server's tool contract over HTTP.)
- No OAuth `schema:write`: schema writes require an `sb1_` token
  carrying `manage`.
- `kintone-update-records` / `kintone-delete-records` apply items
  sequentially and report per-item results; when any item fails the
  call returns an error carrying those results. There is no
  multi-record atomic primitive in the service layer, and the tool
  does not pretend otherwise.
- `kintone-add-app` derives the application `code` from the name
  when omitted (lower-cased, invalid runs folded to `-`, `app-`
  prefixed when needed, 64 characters max); pass `code` explicitly
  to control it.
- Schema writes act on the **draft** schema only; publishing happens
  exclusively through `kintone-deploy-app`, whose service-layer
  publish impact gate applies unchanged (a draft the gate blocks —
  for example a no-net-change draft reported as an unanalyzed change —
  stays unpublished).
