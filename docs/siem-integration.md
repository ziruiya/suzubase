# SIEM integration (X-W7, batch B2-E)

SuzuBase streams the tenant audit log (T5 `tenant_audit_events`, the
authoritative audit store) to external SIEM systems. Two consumption
paths share one event model, one filter layer and one redaction layer:

- **Pull** — the SIEM's own connector polls a read-only incremental API.
- **Push** — a durable per-destination delivery queue forwards events
  to Splunk HEC, Microsoft Sentinel, or a generic HTTPS endpoint.

The audit store itself is never modified by this feature. Events whose
action starts with `siem.` (SIEM administration and SIEM pulls) are
hard-excluded from both paths so the integration can never recurse
into itself; the exclusion cannot be configured away.

## Event model (schema_version 1)

| Field | Derivation |
| --- | --- |
| `event_id`, `tenant_id`, `occurred_at` | The audit row, verbatim |
| `action`, `module` | `action` verbatim; `module` is its first dotted segment |
| `actor_id`, `actor_name` | Audit actor id; name resolved at read time. The event model has no `actor_type` field |
| `result` | `detail.result` / `detail.outcome` when present, else failure-marked actions read `failure`, else `success` |
| `severity` | Rule table over action prefixes (credential issuance and authentication changes are `critical`; policy, purge and export actions `high`; session events `low`; default `medium`) |
| `source_category` | `system` for a system principal; otherwise the audit detail's `credential.kind` verbatim when recorded, else its `source` string when present, else `session` |
| `target_type`, `target_id` | The audit row, verbatim |
| `correlation_id` | `detail.requestId` / `correlationId` / `request_id` when present |
| `detail` | The audit detail **after filtering and redaction** (below) |

## Filtering and redaction (applied before anything leaves)

A destination may filter on `modules`, `actions` (dotted prefixes),
`severities`, `targetTypes` and `results`. Filtering decides admission;
redaction then rewrites the admitted event's detail:

- Keys named like secrets (`password`, `secret`, `token`, `api_key`,
  `authorization`, `private_key`, `credential`, …) are **always
  dropped**, at any nesting depth, and cannot be configured back.
- Values shaped like SuzuBase credentials (`sb1_…`, `sbd1_…`,
  `sba1_…`, `sbs1_…`) are dropped wherever they appear.
- `email`, `ip`, `displayName` are `mask` (default), `drop` or `keep`
  per the destination's redaction policy. Masking keeps the domain of
  an email and the first IPv4 octet.

## Pull API

```
GET /api/v1/siem/audit-events?limit=200&after=<cursor>
Authorization: Bearer sba1_<43 chars>
```

- Pull tokens are a dedicated credential (`sba1_` prefix, SHA-256 hash
  at rest, optional expiry, revocable, `last_used_at` stamped). Tenant
  admins mint them under Directory → SIEM. The token opens **only**
  this route: the session guard rejects it everywhere else, and
  browser sessions / API tokens / SCIM tokens are rejected here.
- Ordering is the keyset `(occurred_at, event_id)`; `next` is an
  opaque cursor. Equal timestamps cannot skip or repeat events.
- An `after` value that is not a well-formed cursor is treated as no
  cursor, so the pull replays from the beginning. Under the
  at-least-once contract receivers deduplicate on `event_id`, so this
  replay does not create a second logical copy.
- A short visibility lag (default 5 s, `SIEM_PULL_VISIBILITY_LAG_MS`)
  keeps in-flight audit commits from straddling pages.
- Each pull is itself audited (`siem.pull`, throttled per tenant).

## Push destinations

Kinds: `splunk_hec`, `sentinel_logs`, `https_json`. Destination
secrets are stored AES-256-GCM encrypted (the same vault as webhook
secrets) and are never returned by the API (`secretSet` only). Every
send passes the SSRF gate first: the hostname is resolved, every
answer must be a public IP, and the connection is pinned to a verified
address with SNI/Host preserved. Non-HTTPS URLs and private/loopback
targets are refused at creation; resolution-time attacks are refused
at send time.

Delivery is **layered** and the stages are never conflated:

| Stage | Meaning |
| --- | --- |
| `sent` | The receiver accepted the HTTP request (2xx) |
| `acknowledged` | The receiver confirmed acceptance (Splunk HEC code 0; Azure 204) |
| `indexed` | The receiver confirmed the event is searchable (Splunk indexer acknowledgment) |

A generic HTTPS receiver can only ever reach `sent`. Sentinel reaches
`acknowledged` (the Logs Ingestion API has no indexing receipt).
Splunk HEC with indexer acknowledgment enabled reaches `indexed`.

### Splunk HEC

`POST {base}/services/collector/event` with `Authorization: Splunk
<token>`; each event is one JSON object with `sourcetype
"suzubase:audit"`. HEC code 0 means accepted. With acknowledgment
enabled, the destination provisions a channel GUID and polls
`/services/collector/ack` until Splunk confirms indexing. HEC codes 8
(server busy) and 9 retry; other codes are permanent failures.

### Microsoft Sentinel (Azure Monitor Logs Ingestion)

OAuth2 client credentials against the tenant's Entra app (scope
`https://monitor.azure.com/.default`), then
`POST {DCE}/dataCollectionRules/{dcr}/streams/{stream}?api-version=2023-01-01`
with a JSON array of records (`TimeGenerated`, `EventId`, …). The
endpoint must be a real DCE host (`*.ingest.monitor.azure.com` /
`.cn` / `.us`). A 204 is Azure acceptance (`acknowledged`).

### Generic HTTPS / JSON

One POST per batch with the envelope `{schema_version, sent_at, events}` and the automation-webhook HMAC signature
headers (`X-Suzubase-Signature` over `timestamp.batchId.body`). 2xx is
`sent` and nothing more is claimed.

## Failure policy — read this before promising anything

**Delivery is at-least-once. It is never exactly-once, on any path.**
Retries can duplicate events; receivers must deduplicate on
`event_id`. Outcomes are classified per attempt:

- Retryable (5xx, HEC 8/9, rate limits): exponential backoff with
  jitter and `Retry-After` support, up to 6 attempts, then the
  delivery is a **dead letter** an admin can replay from Directory →
  SIEM.
- Permanent (4xx, HEC application errors, SSRF blocks): terminal
  `permanent_failure`, replayable after the cause is fixed.
- Uncertain (timeout / connection lost mid-request — the receiver may
  or may not have stored the batch): the destination policy decides.
  `AUTO_RETRY_AT_LEAST_ONCE` retries (duplicates possible);
  `MANUAL_ON_UNCERTAIN` parks the delivery as `uncertain` and never
  retries it automatically — an admin replays it explicitly.

Per-destination rate limiting (default 300 sends/minute) and a
per-destination fan-out cursor make destinations independent: one
failing SIEM never blocks or re-sends another's stream.

## U-03 live-verification status

- **Splunk**: verified live against the official Splunk trial
  container on the build host — real HEC ingest, real indexer
  acknowledgment to `indexed`, and the event found by a REST search of
  the real index. (Batch B2-E evidence log.)
- **Microsoft Sentinel**: implemented to the published Logs Ingestion
  contract and verified against a contract-faithful local fake
  (token flow, DCE URL shape, 204 semantics). A live Azure tenant
  verification needs an Azure subscription, which is a paid-resource
  decision reserved to the product owner; it is **not** claimed here.
