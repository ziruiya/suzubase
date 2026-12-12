# Performance surface (BATCH3-C X-W3)

The Wide-course performance view shows response-time distribution,
load and per-application hot spots. Per BATCH3-DECISIONS-20261212
U3-08 this is **not** a second statistics system: it extends the
X-W8 metering pipeline (`request-metering.ts`) and is read through
the same `StatisticsService` (contract III).

## Measurement

- The existing metering hooks additionally record the response
  duration of every metered request (same attribution contract:
  API token / app path / multi / none).
- Durations aggregate per minute into `app_request_duration_minute`
  in the **same flush and the same per-tenant transaction** as the
  request counters, so the two stores cannot diverge by a flush
  boundary. The X-W8 tables and the two X-W8 endpoints are
  untouched.
- Each row carries total / succeeded / failed / throttled counts,
  `total_ms`, `max_ms`, and a 12-bucket histogram. Bucket upper
  bounds (ms): 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000,
  15000, and an overflow bucket. No per-request samples are stored;
  percentiles are estimated by linear interpolation inside the
  histogram bucket, and a percentile landing in the overflow bucket
  is reported as null (unbounded), never invented.

## Retention (U3-08 frozen values)

- Minute duration rows: **7 days**.
- Hourly aggregates (`app_request_duration_hourly`): **90 days**.
- The hourly build is watermark-based
  (`app_request_duration_state.hour_watermark`), exactly-once:
  minute rows are retained (not moved), and every closed hour
  strictly before the watermark has been aggregated. Reads split
  the window at the watermark — hourly rows below it, minute rows
  at or above it — so nothing is double-counted. The build runs in
  the worker maintenance cycle together with the X-W8 rollup.

## Tenant surface

`GET /tenant/performance` (tenant administrators only; Web:
Directory → Performance):

- `series`: per-bucket totals, average / max response ms, and the
  **load index** = total response seconds per window second — the
  same quantity as the official average parallel-processing count.
- `apps`: per-application totals, failure rate, average / max,
  p95 estimate, and share of tenant traffic — the frequency ×
  response-time positioning of the official view.
- `distribution`: the tenant-wide histogram and p50 / p90 / p95 /
  p99 estimates.
- `meta`: metering coverage (`ok` / `partial` / `unknown`, the X-W8
  three-state contract) and the duration watermark.

### Performance hints

A small deterministic rule set over the measured aggregates (no
generated text; every hint carries the values it fired on):

| Code | Rule |
| --- | --- |
| `slow-app` | app average ≥ 1000 ms over ≥ 30 requests |
| `failing-app` | app failure rate ≥ 5% over ≥ 30 requests |
| `high-p95` | app p95 estimate ≥ 2500 ms over ≥ 30 requests |
| `dominant-app` | app share ≥ 50% of tenant requests and average ≥ 500 ms |

## Platform surface (host CPU / memory)

Host CPU and memory are platform-operations data. There is no
platform-administrator principal inside the product, so they never
appear on any tenant surface. The operations endpoint

```
GET /platform/performance/host
Header: x-platform-ops-token: <SUZUBASE_PLATFORM_OPS_TOKEN>
```

is guarded by the operations token from the environment
(timing-safe comparison). When the token is not configured the
endpoint answers **404** (fail closed). Samples are taken every 60
seconds into an in-process ring (24 samples: CPU % from `/proc/stat`
deltas, memory used %, load average); the history restarts with the
API process.
