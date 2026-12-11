# SuzuBase system mail (platform Relay)

Status: B2-C X-M1-P (platform default sending) and X-M1-S
(tenant-custom SMTP, second half of this document).

## Sending mode

All platform notification mail leaves through ONE platform-operated
relay (Relay mode). There is no per-tenant sender on this path and no
tenant setting can change the route. Configuration is deployment
environment only:

| Variable | Meaning |
| --- | --- |
| `SMTP_HOST` / `SMTP_PORT` | Relay host and port (465 = implicit TLS, otherwise STARTTLS is required). |
| `SMTP_FROM` | The platform default sender address. There is no hard-coded default; when `SMTP_HOST`/`SMTP_FROM` are unset, mail sending is disabled and notifications stay `pending`. |
| `SMTP_USER` / `SMTP_PASSWORD` | Optional relay credentials. Never exposed through any API. |
| `MAIL_AUTHORIZED_FROM_DOMAINS` | Comma-separated From domains the operator has authorized for the relay (see below). |

## Relay authorization and alignment (operator checklist)

Before a From domain may be used, the platform operator confirms for
that domain:

1. **SPF** — the domain's SPF record authorizes the relay's sending IPs.
2. **DKIM** — the relay signs with a selector published in the domain's DNS.
3. **DMARC** — the domain publishes a DMARC policy and both SPF and DKIM
   align with the From domain.

Only after all three check out is the domain added to
`MAIL_AUTHORIZED_FROM_DOMAINS`. Enforcement: when the allowlist is set
and the configured `SMTP_FROM` domain is not on it, the worker refuses
to build a sender and logs the misconfiguration instead of sending
unauthenticated mail. When the allowlist is unset, authorization state
is reported as `null` (undeclared) in the tenant-visible mail status —
operators should treat that as "not yet confirmed", not as approval.

Tenant administrators can see the non-secret status (mode, host, port,
From address/domain, authorization state) at `GET /tenant/mail-settings`.
The whole mail surface is administrator-only.

## Send failure history

Every failed send attempt is recorded in the same transaction as the
retry bookkeeping: recipient, attempt time (UTC), sending server
(`host:port`) and the error text. Tenant administrators read it at
`GET /tenant/mail-failures`: **the last 10 failures within the last
month**, newest first. Older rows fall out of the view; they are not
part of any audit trail.

Retries: a notification is attempted up to 5 times with exponential
backoff (2^n minutes) before its mail state becomes `failed`.

## Tenant-custom SMTP (X-M1-S)

A tenant administrator may switch the tenant's sending path from the
platform relay to the tenant's own SMTP server
(`PUT /tenant/mail-settings/smtp`, mode `tenant-smtp`). Notification
mail for that tenant then leaves through the tenant's server with the
tenant's own sender address; everyone else keeps the platform relay.
Switching back to `platform-relay` keeps the stored SMTP settings
dormant, mirroring the official surface (external-server values are
not the sending path while the built-in server is selected). If a
tenant in `tenant-smtp` mode has an incomplete or undecryptable
configuration, its mail stays `pending` -- the worker never falls back
to the platform relay silently, because that would send the tenant's
mail from the wrong identity.

The settings are aligned field-by-field with the official system-mail
matrix (cybozu help 020121, evidence
`U09-SMTP-MATRIX-EVIDENCE-20261211`):

| Official field | SuzuBase field | Notes |
| --- | --- | --- |
| メールサーバー (組み込み / 外部サーバー) | sending mode (`platform-relay` / `tenant-smtp`) | Default is the platform relay. |
| システムメールアドレス | `fromAddress` | Domain guard below. |
| SMTPサーバー | `host` | Host name. |
| ポート番号 + 暗号化 (Plain / SSL / STARTTLS) | `port` + `encryption` | Exactly the same three encryption choices. |
| SMTP認証 (checkbox) | `authEnabled` | A single toggle; there is no auth-method list, as in the official surface. |
| アカウント名 | `authUser` | Required when auth is on. |
| パスワード | `password` | Stored only as AES-256-GCM ciphertext of the platform credential channel; never returned by any API (`passwordSet` only). Omitting it on update keeps the stored password (SuzuBase extension). |
| テストメールの送信 | `POST /tenant/mail-settings/test` | Tests the submitted settings -- saving first is not required. A failed attempt is recorded in the send failure history above. |

SuzuBase extensions (the official matrix does not have these; they are
NOT claimed as official alignment):

- **Port presets.** The official page auto-fills a customary port per
  encryption choice without printing the numbers. SuzuBase applies
  25 (plain) / 465 (SSL) / 587 (STARTTLS) when no port is given; an
  explicit port always wins.
- **Password keep-on-update** (above).

Deliberately not offered: a sender **display name**. The official
matrix has no such field, and SuzuBase does not add one.

Sender-domain guard: the official rule bans the platform's own
domains in the sender address. The SuzuBase counterpart: the From
domain must not be, or sit under, a platform-reserved domain -- the
operator-listed `MAIL_RESERVED_FROM_DOMAINS`, the platform relay's own
From domain, and the internal `suzubase.local` domain. Violations are
refused with `mail_from_domain_reserved` on both save and test send.

## Recorded platform values

- Tenant login background image upload limit: **5 MiB** (code:
  `BRANDING_LIMITS.background`, 4096x4096 max). Recorded 2026-12-11
  (B2C-P3-6): this supersedes the 10 MiB figure in the B2-C freeze
  brief; the code value is the operative one and is not being raised.
