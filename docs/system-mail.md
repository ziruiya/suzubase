# SuzuBase system mail (platform Relay)

Status: B2-C X-M1-P (platform default sending). Tenant-custom SMTP is a
separate item (X-M1-S) and is NOT covered by this document.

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

## Send failure history

Every failed send attempt is recorded in the same transaction as the
retry bookkeeping: recipient, attempt time (UTC), sending server
(`host:port`) and the error text. Tenant administrators read it at
`GET /tenant/mail-failures`: **the last 10 failures within the last
month**, newest first. Older rows fall out of the view; they are not
part of any audit trail.

Retries: a notification is attempted up to 5 times with exponential
backoff (2^n minutes) before its mail state becomes `failed`.
