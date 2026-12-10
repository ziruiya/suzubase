# Secure Access (X-S1 client certificates)

Batch2-A seg3. Tenant-level admission gate for **human** access: a request passes when it comes from a
**trusted IP** *or* carries a **valid device certificate of the signed-in user**. Machine access (API
tokens, OAuth) is not behind this gate and uses its own credentials. There is **no all-path mTLS**.

Code: `apps/api/src/secure-access-gate.ts` (admission check, Header contract),
`apps/api/src/secure-access.ts` (tenant administration), migration `0094_xs1_secure_access.sql`.
Deployment: `deploy/caddy/human-ingress.Caddyfile.tmpl`, `deploy/caddy/machine-ingress.Caddyfile.tmpl`.
Regression: `packages/db/test/batch2a-seg3-secure-access.test.cjs` (XS1-01 … XS1-14).
BASIC perimeter gate (X-S2, Batch2-A seg4): section 8 below; regression
`packages/db/test/batch2a-seg4-basic-gate.test.cjs` (XS2-01 … XS2-12).

## 1. Ingress split (§1.1)

| Ingress | Hostname | TLS client auth | Certificate header | Serves |
|---|---|---|---|---|
| Human | one **per tenant** (e.g. `acme.example.com`) | `verify_if_given` against the tenant's trust pool | injected by the proxy | Web UI + browser API (`/api/*`) |
| Machine | shared (e.g. `api.example.com`), listed in `SUZUBASE_MACHINE_HOSTS` | none | stripped, never injected | API tokens, OAuth token exchange / OAuth access tokens, inbound machine POSTs |

**Shared-domain limitation.** The trust pool is chosen during the TLS handshake, from the SNI hostname,
before any HTTP request (and therefore before the tenant or user is known). A hostname shared by several
tenants can only present one trust pool, so it **cannot verify each tenant's CA at the handshake**. Two
options remain, both weaker: put every tenant's anchors into one shared pool (the handshake then
proves only "some tenant's CA"; the API's tenant binding below still refuses foreign certificates), or
offer only the trusted-IP branch on the shared hostname. The supported layout is one human hostname per
tenant that uses certificates.

**Browser sessions are refused on the machine hostname.** Every session-authenticated request whose
`Host` is in `SUZUBASE_MACHINE_HOSTS` (comma-separated, case-insensitive, port ignored) gets
`403 {code: "session_not_allowed_on_machine_host"}`. Password login and SAML sign-in there are refused
the same way, before any credential is examined. API tokens and OAuth access tokens are unaffected. This
closes the "swap to the machine hostname, where no certificate is asked for" bypass. The human block
also requires `strict_sni_host on`, so a TLS connection opened to the machine hostname cannot be routed
into a human block by changing the `Host` header.

## 2. Header contract (§1.3)

| Item | Value |
|---|---|
| Header name | **`X-Suzubase-Client-Cert-Fingerprint`** |
| Value | lowercase hex SHA-256 of the DER leaf certificate (64 chars). This is Caddy's `{http.request.tls.client.fingerprint}`. Upper-case hex is accepted and lower-cased. |
| **No certificate** | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` (SHA-256 of empty input). Caddy renders this, **not an empty string**, when no certificate was presented. By contract this value **means "no certificate"**: it is never looked up and can never match a certificate record (XS1-08). An absent or empty header means the same. |
| Who may set it | Only a direct peer in `TRUSTED_PROXY_IPS` (the same rule `client-ip.ts` applies to forwarded IPs). From any other peer the header is **ignored entirely** (XS1-07). |
| Proxy duty | Delete every client-supplied copy first (`request_header -X-Suzubase-Client-Cert-Fingerprint`), then inject on the human ingress only. The machine ingress deletes and never injects. Both blocks also delete `CF-Connecting-IP`: the API believes it from a trusted peer, so leaving it in would let a client claim a trusted IP. |
| Malformed / repeated | Wrong length or characters, or a repeated header, is treated as a malformed certificate: refused, never guessed. |

**The proxy mode must be `verify_if_given`, not `request`** (driver M-2/M-3 measurement). In `request`
mode Caddy asks for a certificate but does not verify it against `trust_pool`, so the fingerprint of any
self-signed or other-tenant certificate would reach the API. `verify_if_given` lets certificate-less
browsers complete the handshake (they use the trusted-IP branch). A presented certificate that does not
chain to the tenant's anchors fails the handshake.

## 3. Admission decision (application layer, dynamic)

For a tenant with `mode = ip_or_certificate`, checks run in this order:

1. Client IP (`clientIp()`, honored only from trusted proxies) is inside `trustedCidrs` → **admit** (no
   certificate lookup, `last_used_at` untouched).
2. Otherwise, the certificate branch. The fingerprint from the header must be:
   registered **in this tenant** (lookup is tenant-scoped under RLS) · not revoked · inside its
   effective validity · chained to an **active, unexpired** trust anchor · owned by an **enabled**
   member · and, once the principal is known, owned by **that principal**.
3. Anything else → refuse. Refusal codes: `403 {code: "secure_access_denied"}`, or
   `403 {code: "certificate_principal_mismatch"}` when a valid certificate belongs to another user.

**Fail-closed:** any error during the check (database unavailable, permission or query failure) refuses
(XS1-12). `mode = off` (the default) admits everything. On success through the certificate,
`last_used_at` is written at most once per **5 minutes** per certificate (XS1-13).

The checks are re-evaluated on every request against current database state. Revoking a certificate,
revoking its anchor, disabling the member or changing the policy takes effect on the next request.

## 4. Path / authentication-type classification

Classification is by **authentication type first, then path class**. There is **no `/api/*` blanket
exemption**: the same URL is human when called with a session and machine when called with a token
(XS1-10).

| Class | Examples | Authentication | Kind | Gate | Where enforced | Case |
|---|---|---|---|---|---|---|
| Browser business API | `/apps/*`, `/spaces/*`, `/search/*`, … | session JWT | human | yes (principal match) | `SessionGuard` | XS1-09, XS1-10 |
| Admin UI API | `/tenant/*` | session JWT | human | yes (principal match) | `SessionGuard` | XS1-09 |
| OAuth authorize / consent | `GET /oauth/authorize`, `POST /oauth/authorize/decision` | session JWT | human | yes (principal match) | `SessionGuard` | XS1-09 |
| Password login | `POST /auth/login` | password (+TOTP) | human | yes (principal match, after credentials) | `SessionController.login` | XS1-06, XS1-09 |
| SAML sign-in | `GET /auth/saml/{t}/login`, `POST /auth/saml/{t}/acs` | none yet | human | yes (tenant-level: trusted IP or any valid certificate of the tenant) | `SamlController` | XS1-04, XS1-05, XS1-09 |
| SAML handoff exchange | `POST /auth/saml/exchange` | one-time handoff code | human | yes (principal match) | `SamlController.exchange` | (same helper as login) |
| API token | `sb1_…` on token-enabled app routes | API token | machine | no | — | XS1-10, XS1-11 |
| OAuth resource access | `sbo1_…` on OAuth-scoped routes | OAuth access token | machine | no | — | (token branch of `SessionGuard`, untouched) |
| OAuth token exchange / revoke | `POST /oauth/token`, `POST /oauth/revoke` | client + code / refresh token | machine | no | — | XS1-10 |
| Inbound machine POST ("webhook receive") | `POST /notifications/system/deliver` | shared system secret | machine | no | — | XS1-10 |
| Infrastructure | `/health`, `/docs` | none | — | no | — | — |

Notes:
* The codebase has no tenant-facing inbound webhook receiver. Outgoing automation webhooks are server
  to server. The only inbound machine POST is system notification delivery, listed above.
* **Password-login refusal is `401 Invalid credentials`, not 403.** The gate runs after credentials,
  TOTP and the IP policy, and its refusal looks exactly like a credential failure (the R7 IP-restriction
  precedent). A caller outside the gate therefore learns nothing about whether the password was right.
  The real reason is written to the tenant audit trail as `auth.secure_access_denied` (method, code,
  reason, IP). SAML sign-in and exchange refuse with 403 (no password involved). Every later session
  request is refused with 403.
* Other session-issuing endpoints (sample session, guest invitation acceptance) are not gated at
  issuance. Every request made with the issued session goes through `SessionGuard` and is gated there.
* The Web UI static shell (`handle` in the human template) contains no tenant data and cannot know the
  tenant before sign-in. Tenant data is only reachable through `/api/*`, which is gated.
* With **trusted IP OR certificate** semantics, a request from a trusted CIDR is admitted without
  looking at any presented certificate.

## 5. Certificate lifecycle

**Trust anchors** (tenant CA public certificates). Up to **two active** anchors may coexist, for
rotation overlap (XS1-14). The certificate must be a CA (`basicConstraints CA:TRUE`) and not expired.
Private key material is refused. Revoking an anchor immediately stops every device certificate chained
to it. The trust-pool PEM bundle on the proxy must be rebuilt from the active anchors: each anchor's
`certificatePem` is returned by `GET /tenant/secure-access`.

**Device certificates.** Tenant administrators register device certificates for members:
`POST /tenant/secure-access/certificates {userId, deviceLabel, certificatePem, validityDays?}`.
* Serial number, SHA-256 fingerprint, subject and validity are **parsed from the certificate**. Input is
  strict, so there is no way to type them in (XS1-01).
* The certificate must be signed by an active anchor of **this** tenant, must not be a CA, must be
  currently valid and, if it has an extendedKeyUsage, that must include `clientAuth`.
* Effective expiry = `min(certificate notAfter, registration + validityDays)`; `validityDays` defaults
  to **365** and may only be shorter.
* **Limit:** per user, at most `maxCertificatesPerUser` valid (unrevoked, unexpired) certificates:
  default **5**, tenant-adjustable 1–20, hard cap **20** (API check under a member-row lock plus a
  database CHECK on the setting). Beyond the limit: `409 certificate_limit_exceeded` (XS1-02).
  Lowering the limit does not revoke existing certificates; it only blocks new registrations.
* **Revocation** of one certificate leaves the user's other devices working. It is reported only after
  the update has committed, is permanent (a revoked fingerprint cannot be re-registered) and is audited
  (XS1-03).
* **Disabling a member** (seg1 U-15 path) revokes all of that member's certificates in the same
  transaction (`revoke_reason = member_disabled`). Independently, the dynamic check refuses certificates
  of any disabled member (XS1-05).

All configuration, anchor and certificate changes are written to the tenant audit trail
(`tenant.secure_access.*`) without PEM content.

**Lockout guard.** Switching to `ip_or_certificate` is refused (`409 secure_access_lockout`) unless the
saving request itself would be admitted by the new policy. In practice the administrator must be inside
a trusted CIDR or present their own device certificate.

## 6. CA responsibilities

* The **tenant** operates its CA: it issues device certificates, keeps every private key (CA and device)
  and distributes certificates to devices.
* The **platform never holds a tenant CA private key** and never issues certificates. It stores only the
  public anchor and public device certificates, and refuses any upload containing a private key.
* **Revocation is authoritative in SuzuBase.** CRL / OCSP are not consulted (the proxy's
  `verify_if_given` checks chain and validity only). A certificate revoked at the tenant CA must also be
  revoked in Tenant admin › Secure Access, which takes effect on the next request.
* Anchor rotation: register the new anchor (two active), re-issue and register device certificates
  under it, rebuild the proxy trust pool with both anchors, then revoke the old anchor and rebuild the
  pool again.

## 7. Deployment checklist

1. Render `deploy/caddy/human-ingress.Caddyfile.tmpl` once per tenant hostname and
   `deploy/caddy/machine-ingress.Caddyfile.tmpl` once. Add `{ servers { strict_sni_host on } }` to the
   global options.
2. API environment: `TRUSTED_PROXY_IPS` = the proxy's egress address(es) only. `SUZUBASE_MACHINE_HOSTS`
   = the machine hostname(s).
3. Make sure nothing but the proxy can reach the API port; otherwise a direct client would be an
   untrusted peer and its headers would be ignored anyway.
4. Do not route `/api/*` of the human ingress through the web preview proxy. The template sends it
   straight to the API, so the proxy is the API's direct peer.
5. Tenant admin › Secure Access: register anchors, register device certificates, add trusted CIDRs,
   then switch the mode (the lockout guard protects this step).

## 8. BASIC perimeter gate (X-S2)

Batch2-A seg4. Code: `apps/api/src/basic-gate.ts` (check, perimeter probe),
`apps/api/src/basic-gate-admin.ts` (administration), migration `0095_xs2_basic_gate.sql`. UI: Tenant admin ›
BASIC gate.

### 8.1 What it is, and what it is not

**The BASIC gate is a shared-secret perimeter access gate.** It is one access password per tenant, checked at
the human ingress before anything else happens.

* It is **not user authentication**. It does not identify anyone, it never creates or extends a session, and
  passing it is never a sign-in. After passing it, the user still signs in normally (password, SAML, guest
  invitation).
* It is **not a replacement for an OAuth password grant**. No token is ever issued for a Basic credential, and
  machine clients never use it.
* The Basic user name is **ignored**. Only the shared secret is checked. The UI suggests `suzubase`, but any value
  works.

### 8.2 Entry policy (shared with X-S1) and order

On every gated entry, for a tenant whose gate is on:

1. **X-S1 admission first** (section 3). If it refuses, the answer is X-S1's `403 secure_access_denied` /
   `certificate_principal_mismatch`. **There is no Basic challenge in that case, and a correct Basic secret does
   not rescue the request** (XS2-06).
2. **Trusted IP: no Basic needed.** A client IP inside the tenant's trusted CIDRs is exempt (XS2-02). This is
   the same list as X-S1 (Tenant admin › Secure Access), and it exempts even when the X-S1 mode is `off`. There
   is a single trusted-IP list per tenant.
3. **Outside the trusted CIDRs, Basic comes first.** The request must carry `Authorization: Basic …` with the
   current secret. If it does not, the answer is `401 {code: "basic_auth_required"}` with
   `WWW-Authenticate: Basic realm="SuzuBase", charset="UTF-8"` (XS2-03). After `10` wrong secrets per tenant
   and client IP within 60 s, the answer is `429 {code: "basic_auth_rate_limited"}` with `Retry-After: 60`.
   While blocked, even the correct secret is refused without being checked (XS2-04).
4. **Passing Basic does not exempt anything from X-S1.** It only lets the request continue to the normal
   sign-in.

A device certificate does **not** exempt a request from Basic. Only a trusted IP does: the frozen rule is
"inside a trusted IP, no Basic; outside, Basic first".

**Fail-closed.** If the gate state cannot be read, or the hash cannot be checked, the request is refused with
`503 {code: "perimeter_check_failed"}`. It is never admitted (XS2-11).

### 8.3 Where the gate runs (human ingress only)

| Entry | Gate | Refusal |
|---|---|---|
| Page / asset loads of the Web UI | `GET /auth/perimeter/{tenantId}` through Caddy `forward_auth` (human template) | the probe's answer as is: 403 / 401 + challenge / 429 |
| Password login `POST /auth/login` | after the password check, **before** membership, SAML enforcement and TOTP | **`401 Invalid credentials`**, indistinguishable from a credential failure. The real reason is audited as `auth.basic_gate_denied` (R7 / X-S1 precedent). |
| SAML sign-in `GET /auth/saml/{t}/login`, ACS `POST /auth/saml/{t}/acs` | before any SAML processing | 403 (X-S1) / 401 + challenge / 429 |
| SAML handoff exchange `POST /auth/saml/exchange` | before the one-time code is looked at. The code stays unconsumed. | 401 + challenge / 429. An X-S1 refusal is left to the existing principal-level X-S1 step (403). |
| Guest invitation acceptance `POST /guest-invitations/accept` | after the invitation lookup, before anything is written | 403 / 401 + challenge / 429 |
| Sample session `POST /auth/sample-session` | for the sample tenant, before the session is signed | 403 / 401 + challenge / 429 |
| **Machine paths**: API tokens (`sb1_`), OAuth access tokens (`sbo1_`), `POST /oauth/token`, `/oauth/revoke`, `POST /notifications/system/deliver` | **none** | — (XS2-08) |
| SAML metadata, post-logout redirect, `/health`, `/docs` | none (public / infrastructure, issue nothing) | — |

The login refusal has no Basic challenge on purpose. The login endpoint learns the tenant only from the account,
so a challenge there would reveal which login names exist. The browser has already been challenged on the page
load (same origin). It then sends the cached Basic credential with the SPA's login request automatically.

### 8.4 Header conflict: one `Authorization` header, one credential per request

* The gate **reads the `Authorization` header only as a perimeter check**. User authentication stays the existing
  session mechanism (`Authorization: Bearer <session JWT>`, set by the SPA). No request has to carry two
  credentials in one header.
* **Unauthenticated requests** (page loads, the login POST, SAML, invitation acceptance) carry the browser's
  cached `Basic` credential, pass the gate, then continue into the normal sign-in flow. **Basic never issues a
  session**: with a correct secret and no or wrong user credentials, sign-in still fails (XS2-05).
* **Requests with a valid session are not challenged for Basic again.** `SessionGuard` (every
  session-authenticated API request) does not run the Basic check. Its `Authorization` header holds the session,
  and the SPA's explicit `Bearer` header replaces the browser's cached Basic credential. This is sound because
  every way of obtaining a session on the human ingress (table above) is behind the gate, and `SessionGuard`
  still applies X-S1 admission to every session request. Consequence: switching the gate on, or rotating the
  secret, does **not** end existing sessions. It only stops new entries without the (new) secret (XS2-07).
  Ending sessions is a separate action (member disable / session version).

### 8.5 The secret

* **System-generated only**: 256 random bits, base64url (43 characters). There is no administrator-typed secret.
* **Stored only as a strong hash**: salted scrypt (`N=16384, r=8, p=1`), encoded `scrypt$N$r$p$salt$hash`. A
  database CHECK accepts nothing else, and no plaintext column exists.
* **Shown once**, in the response to generation or replacement (`Cache-Control: no-store`). Every later view
  shows only whether a secret exists, when it was issued and by whom.
* **Never in logs, responses or audits.** The API does not log request headers. Audit rows carry only an opaque
  `secretId` (the generation identifier). The Caddy template forbids `log_credentials`, so the proxy's access
  log redacts `Authorization` (XS2-12).
* A successful verification is remembered **in process memory** for 60 s. The key is the secret *generation*
  plus a digest of the presented value, so assets of one page load do not each pay the scrypt cost. Rotation
  and revocation change the generation, so an old secret can never hit this cache.

### 8.6 Administration (all audited, no fixed rotation period)

| Action | API | Audit |
|---|---|---|
| Generate (first secret) | `POST /tenant/basic-gate/secret` | `tenant.basic_gate.secret_generated` |
| Rotate (routine) | same, `reason: "rotation"` | `tenant.basic_gate.secret_rotated` |
| Forced replacement after a leak | same, `reason: "compromised"` | `tenant.basic_gate.secret_rotated` (`reason: compromised`) |
| Revoke (gate goes off) | `POST /tenant/basic-gate/revoke` | `tenant.basic_gate.secret_revoked` |
| Enable / disable | `PUT /tenant/basic-gate {enabled}` (enable needs a secret) | `tenant.basic_gate.enabled` / `disabled` |
| Rate limit tripped | — | `auth.basic_gate_rate_limited` (IP, limit) |
| Login refused by the gate | — | `auth.basic_gate_denied` (IP, reason) |

Rotation and forced replacement take effect at commit: the old secret is refused from the next request (XS2-09).
Revocation erases the hash and switches the gate off (XS2-10). Tenant administrators only, session only (API
tokens are refused), with optimistic `expectedVersion`.

### 8.7 Deployment

Render the human template with `__TENANT_ID__`. The `handle` block calls the probe with `forward_auth` before
serving the Web UI. Keep `log_credentials` off. Nothing on the machine template changes: it stays outside the
gate.

