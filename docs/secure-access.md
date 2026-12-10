# Secure Access (X-S1 client certificates)

Batch2-A seg3. Tenant-level admission gate for **human** access: a request passes when it comes from a
**trusted IP** *or* carries a **valid device certificate of the signed-in user**. Machine access (API
tokens, OAuth) is not behind this gate and uses its own credentials. There is **no all-path mTLS**.

Code: `apps/api/src/secure-access-gate.ts` (admission check, Header contract),
`apps/api/src/secure-access.ts` (tenant administration), migration `0094_xs1_secure_access.sql`.
Deployment: `deploy/caddy/human-ingress.Caddyfile.tmpl`, `deploy/caddy/machine-ingress.Caddyfile.tmpl`.
Regression: `packages/db/test/batch2a-seg3-secure-access.test.cjs` (XS1-01 … XS1-14).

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
