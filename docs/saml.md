# SAML 2.0 single sign-on (W3)

Batch2-A segment 2. Service-provider side of SAML 2.0 SSO.

Frozen scope: **one IdP per tenant, SP-initiated only, SAML 2.0, existing
users only**. Not in scope: LDAP, multiple IdPs, IdP-initiated login, JIT
account provisioning, SAML Single Logout (SLO).

Library: all protocol processing — AuthnRequest generation, safe XML parsing,
XML-DSig verification, Issuer / Audience / InResponseTo / time checks — is done
by `@node-saml/node-saml` (v5). The Suzu GitHub Atlas gate (U-24) was checked
and had no reusable component, so the library was chosen the usual way. This
codebase does not parse assertions or verify signatures itself.

Code: `apps/api/src/saml.ts` (SP endpoints + tenant administration),
`apps/api/src/saml-policy.ts` (password-login gate, break-glass),
`apps/api/src/identity.ts` (password login integration),
`apps/web/src/saml.tsx` (admin panel, handoff screen),
migration `packages/db/migrations/0093_w3_saml_sso.sql`.
Regression: `packages/db/test/batch2a-seg2-saml.test.cjs` (SAML-01 … SAML-22),
with the test IdP in `apps/api/test-support/saml-idp.cjs` (signs with the API
package's own dependencies).

## 1. Configuration

Tenant administrators edit it under **Directory → SAML**
(`GET/PUT /tenant/saml`, optimistic `expectedVersion`; a stale version → 409).
Every change is written to the tenant audit trail (`tenant.saml.*`).

| field | meaning |
|---|---|
| `enabled` | SAML sign-in on/off. Requires `idpEntityId`, `idpSsoUrl` and a public base URL. |
| `idpEntityId` | IdP Entity ID; the response/assertion Issuer must equal it. |
| `idpSsoUrl` | IdP SSO endpoint (HTTP-Redirect binding). Absolute `https` (plain `http` only for loopback dev hosts). |
| `nameIdFormat` | `emailAddress` / `persistent` / `unspecified` (see §4). |
| `enforceSamlOnly` | Refuse password login for ordinary users and administrators (see §5). Requires `enabled` and at least one usable IdP certificate. |
| `publicBaseUrl` | Tenant's trusted `https` origin (scheme + host only). Falls back to the platform setting `SUZUBASE_PUBLIC_BASE_URL`. |
| `postLogoutRedirectUrl` | **Post-logout redirect URL** (see §7). Absolute `https`. Defaults to `<public base>/`. |
| `breakGlassAllowedCidrs` | Source IPs / CIDRs from which the break-glass account may sign in. Empty = nobody. |
| `securityContactUserId` | Enabled tenant administrator notified on every break-glass use. Unset = all enabled tenant administrators. |

### SP Entity ID / ACS URL

Derived **only** from `publicBaseUrl` (or `SUZUBASE_PUBLIC_BASE_URL`), never
from the request `Host` / `X-Forwarded-Host`:

| value | URL |
|---|---|
| SP Entity ID | `<base>/api/auth/saml/<tenantId>/metadata` |
| ACS URL (HTTP-POST) | `<base>/api/auth/saml/<tenantId>/acs` |
| SP-initiated login URL (give to users) | `<base>/api/auth/saml/<tenantId>/login` |
| SP metadata | `<base>/api/auth/saml/<tenantId>/metadata` (`application/samlmetadata+xml`, Entity ID + ACS + NameID format, `WantAssertionsSigned=true`) |

The admin panel shows these values once a base URL is known.

### IdP signing certificates — two slots (superset item)

Slots `current` and `next` (`PUT /tenant/saml/certificates`,
`POST /tenant/saml/certificates/revoke`). Each slot stores the **public**
certificate, validity window (`notBefore` / `notAfter`) and SHA-256
fingerprint — all parsed from the certificate, never typed in — plus the
activation time (`activateAt`, default now) and a revocation timestamp.
Anything containing `PRIVATE KEY`, a non-X.509 input or an already-expired
certificate is refused.

A slot verifies signatures only while **activated, inside its validity window
and not revoked**. All usable slots are passed to the library, so during a
rotation an assertion signed by either key is accepted; a revoked slot is
never used. Rotation: register the new key in `next` → IdP switches → revoke
(or overwrite) the old slot.

## 2. Login flow

```
browser ── GET /api/auth/saml/<t>/login ─────────────► SP
        ◄─ 302 IdP SSO URL ?SAMLRequest=…&RelayState=R
        ── authenticate at IdP ──► IdP
        ◄─ auto-POST form ── IdP
        ── POST /api/auth/saml/<t>/acs (SAMLResponse, RelayState) ─► SP
        ◄─ 303 <base>/#saml-handoff=<t>.<code>   (or #saml-error=sign_in_failed)
SPA     ── POST /api/auth/saml/exchange {tenantId, code[, factor]} ─► SP
        ◄─ session | {secondFactorRequired} | restricted session
```

1. **Login** generates the AuthnRequest with the library and a random 256-bit
   RelayState. The request ID, `sha256(RelayState)` and a 10-minute expiry are
   stored in `saml_authn_requests` (server-side binding). The request is also
   bound to the initiating browser: login sets a random 256-bit nonce in the
   `__Host-suzubase_saml_binding` cookie (HttpOnly, Secure, SameSite=None —
   ACS is the IdP's cross-site POST, so Lax/Strict would not be sent) and
   stores `sha256(nonce)` as `browser_binding_hash`; ACS requires the cookie
   with a matching hash (else `browser_binding`) and clears it, so a valid
   SAMLResponse + RelayState pair cannot be replayed through another
   browser (login CSRF). Rate limit 60/min per client IP.
2. **ACS** never returns a session. On success it stores a hashed, 5-minute,
   one-time handoff code (`saml_login_handoffs`, bound to the member's current
   `sessionVersion`) and redirects to the SPA with the code in the URL
   fragment (fragments are not sent to servers; the SPA removes it from the
   address bar). Every failure is audited as `auth.saml.login_failed` with a
   reason code; the browser only sees a generic failure. Rate limit 60/min per
   client IP.
3. **Exchange** consumes the code once and signs the session (`amr: "saml"`).
   The tenant IP policy (R7 sub-gate A) and the X-S3 password state apply
   exactly as for password login (an expired / must-change password yields
   the restricted session). Login history and `auth.saml.login` audit are
   written.

## 3. ACS checks

In order; any failure ends the attempt.

| check | where | failure reason |
|---|---|---|
| RelayState maps to an outstanding request of this tenant | SP (hash lookup, row lock) | `relay_state` |
| That request not yet consumed — it is consumed by this attempt whatever the outcome (one response per request) | SP | `replayed_request` |
| Browser binding cookie present and `sha256(cookie)` equals the request's `browser_binding_hash` (login CSRF) | SP | `browser_binding` |
| Request not expired (10 min) | SP | `request_expired` |
| No `<!DOCTYPE` / `<!ENTITY` (XXE / entity expansion refused before parsing) | SP, defence in depth | `malicious_xml` |
| Well-formed XML (library's safe parser) | library | `malformed_xml` |
| Response `Destination` equals the ACS URL | SP (library v5 only logs this) | `destination` |
| Signature (assertion must be signed, `wantAssertionsSigned`) with a usable slot certificate | library | `signature` |
| `Issuer` equals `idpEntityId` | library | `issuer` |
| `Audience` equals the SP Entity ID | library | `audience` |
| `InResponseTo` present and equal to the request bound to the RelayState (`validateInResponseTo: always`) | library + SP cache provider | `in_response_to` |
| `NotBefore` / `NotOnOrAfter` (conditions and subject confirmation) | library | `assertion_time` |
| Bearer `SubjectConfirmationData/@Recipient` equals the ACS URL | SP, read from the library's verified assertion (library v5 only logs this) | `recipient` |
| NameID present, ≤ 1024 chars, format matches configuration | SP | `name_id`, `name_id_format` |
| NameID maps to an existing, enabled, non-guest member (§4) | SP | `no_matching_user`, `member_unavailable` |

**Clock skew**: the library convention, `acceptedClockSkewMs = 0` — validity
times are applied exactly, no tolerance. Shown read-only in the admin panel.

The library error text (which names the mismatching received value, never key
material) is kept in the audit detail, truncated to 300 chars, so an
administrator can fix the IdP side. A NameID is audited only as a 16-hex
SHA-256 digest.

## 4. NameID mapping

| format | mapping |
|---|---|
| `emailAddress` | exact match of the NameID (lower-cased) to the login name / email of a human user in this tenant |
| `unspecified` | same exact login-name match; the response may omit the format or send `…:unspecified` |
| `persistent` | only via an administrator-registered binding in `saml_identity_links`: (tenant, IdP Entity ID, NameID) ↔ immutable internal `user_id`. One NameID per user per IdP, one user per NameID. Managed under `/tenant/saml/identity-links` (audited). |

No fuzzy matching, no merging, **no account creation**: no match = failure +
audit (`no_matching_user`), and no user/member row is written. Disabled
members and guests cannot sign in via SAML.

## 5. enforce_saml_only and break-glass

With `enforceSamlOnly` on, a **correct** password for an ordinary user or an
ordinary administrator is refused (indistinguishable from bad credentials to
the client; audited as `auth.password_login_refused`, reason
`saml_enforced`). When the IdP is down there is **no automatic fallback** to
password login.

The only exception is the **break-glass emergency administrator**: a dedicated
local administrator account marked at member level (`tenant_members.break_glass`,
only for a non-guest administrator; `PUT /tenant/saml/break-glass/<userId>`,
audited). Its rules belong to the account and apply whether or not SAML is
enforced:

1. Source IP must be inside `breakGlassAllowedCidrs` (empty list = refused).
2. Local TOTP must be enrolled and the factor supplied and correct — the
   account cannot sign in without TOTP.
3. The tenant IP policy (R7) still applies on top.
4. **Every use** — success, wrong password, wrong source, no TOTP, wrong factor,
   IP-policy refusal — writes a high-priority tenant audit row
   (`auth.break_glass.login_succeeded` / `…_failed`, `priority: "high"`, IP,
   reason) and an in-app notification (`BREAK_GLASS_LOGIN_*`, target role
   `TENANT_SECURITY`) to the security contact. A successful login is refused
   if this record cannot be written.

## 6. TOTP after SAML

Administrators with TOTP enabled — the class the password login already
challenges (`isAdmin` + TOTP enabled, `identity.ts`) — still have to pass the
local TOTP step after the SAML identity is established. `POST /auth/saml/exchange`
without `factor` returns `{ secondFactorRequired: true }` and **signs no
session**; the SPA asks for the code and resubmits with the same handoff code.
Five wrong factors burn the handoff code. SAML never issues a full session
directly to such an administrator.

## 7. Logout — local sign-out + controlled redirect (not SLO)

Logout clears the local session only. For a session established by SAML
(`authMethod: "saml"` in the profile) the SPA then goes to
`GET /api/auth/saml/<tenantId>/logout`, which answers `303` to the tenant's
**post-logout redirect URL** (`postLogoutRedirectUrl`, else `<base>/`). The
target never comes from the request.

This is **not SAML Single Logout**: no `LogoutRequest` is sent to the IdP and
the IdP session is not ended. SuzuBase does not claim SLO support.

## 8. Administrator exception — comparison with the reference product

Reference form (as fixed in the specification): when SAML is required, only
the **common administrator (共通管理者)** may still sign in with a password,
through the **backup URL `?saml=off`**. Cells marked "—" are not part of that
reference form; they are not claims about the reference product.

| aspect | reference product | SuzuBase break-glass |
|---|---|---|
| Who may bypass SAML | Common administrators | One or more members explicitly marked break-glass; must be a tenant administrator. Ordinary administrators are refused like users. |
| How the bypass is reached | Separate backup URL `?saml=off` showing the password form | The normal password login form; no special URL. The account marker, not the URL, decides. |
| Second factor | — | Local TOTP **mandatory** (no TOTP enrolled = refused) |
| Network restriction | — | Dedicated source allow-list `breakGlassAllowedCidrs` (empty = nobody) **plus** the tenant IP policy |
| Audit | — | Every success **and** failure as a high-priority audit row with IP and reason |
| Notification | — | In-app notification to the security contact (or all administrators) on every use |
| IdP outage | Common administrators use `?saml=off` | Same principle: no automatic fallback; only break-glass can sign in |
| Applies when SAML is not enforced | n/a | Yes — the break-glass rules stay attached to the account |

## 9. Data

| table | purpose |
|---|---|
| `tenant_saml_configs` | per-tenant configuration (RLS, optimistic `version`) |
| `tenant_saml_idp_certificates` | two certificate slots, PK (tenant, slot) |
| `saml_authn_requests` | outstanding AuthnRequests + RelayState hash + browser binding hash, one-time consumption |
| `saml_login_handoffs` | one-time ACS → SPA codes (hashed) |
| `saml_identity_links` | persistent NameID ↔ user_id bindings |
| `tenant_members.break_glass` | break-glass marker (CHECK: administrator, non-guest) |

All tables are tenant-scoped with row-level security; expired request and
handoff rows older than one day are pruned on use.

## 10. Known limits

- The login screen has no tenant picker for SSO; users start from the
  SP-initiated login URL shown in the admin panel.
- No IdP-initiated SSO, no SLO, no encrypted assertions, no multiple IdPs,
  no JIT provisioning (frozen scope).
