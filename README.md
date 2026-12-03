# SuzuBase 2.0.0 candidate

SuzuBase is a tenant-scoped business application platform. This branch is a **2.0.0 code candidate**, not a review-approved, Muse-accepted, or deployed release. The 177-item parity matrix is not available in this workspace, so this candidate makes no claim of complete feature parity. See [CHANGELOG.md](CHANGELOG.md) for implemented changes and known differences, [CANDIDATE_STATUS.md](CANDIDATE_STATUS.md) for evidence and remaining acceptance gates, [SECURITY_REMEDIATION_REGISTER.md](SECURITY_REMEDIATION_REGISTER.md) for security dispositions, and [UPGRADE.md](UPGRADE.md) for the guarded upgrade procedure.

## Candidate capabilities and limits

Desktop custom JavaScript and CSS run through an isolated sandboxed iframe with a controlled bridge. This SuzuBase-specific API is not compatible with the kintone JS API; mobile custom scripts are not supported.

API rate limiting uses in-process memory. This is an accepted known limitation for the confirmed single-API-instance deployment; shared quotas across multiple instances or API processes are not provided. Implement and validate shared rate limiting before scaling to additional replicas or processes.

`suzubase-demo.suzu.life` is a SuzuBase showcase deployment sourced from this repository (`ziruiya/suzubase`), not a separate product or another source repository. It is a distinct deployment instance from the public sample site. Confirm its live SHA and configuration with the deployment owner before proposing any update; do not use showcase data for tests.

## Local development

Use Node.js 24, the pnpm version pinned in `package.json`, and Docker Compose. Copy `.env.example` to `.env` and set independent 32-byte random hexadecimal values for `POSTGRES_PASSWORD`, `MIGRATION_DATABASE_PASSWORD`, `RUNTIME_DATABASE_PASSWORD`, `SESSION_SECRET`, and `SUZUBASE_SYSTEM_NOTIFICATION_SECRET` (for example, generate each with `node -p "require('node:crypto').randomBytes(32).toString('hex')"`). Compose refuses to start when a required value is missing; do not reuse production credentials for local or test stacks. Set `SUZUBASE_PREVIEW_ALLOWED_HOSTS` to the exact hostnames used to reach Vite preview. For the initial build or after code changes, run `docker compose up -d --build`. Subsequent starts can use `docker compose up -d`. Compose runs the Drizzle migrations before starting the API.

| Endpoint | URL |
| --- | --- |
| Web homepage | http://127.0.0.1:5173 |
| API health | http://127.0.0.1:3000/health |
| Swagger UI | http://127.0.0.1:3000/docs |
| OpenAPI JSON | http://127.0.0.1:3000/docs-json |

To create an isolated local development account with permission to create apps, run the same provisioning helper used by integration tests.

```sh
docker compose run --rm migrate node -e 'require("./packages/db/test/support.cjs").provision().then(({ email, password }) => console.log({ email, password })).catch(error => { console.error(error); process.exitCode = 1; })'
```

Use those credentials with `POST /auth/login`, then send the returned session token as `Authorization: Bearer <token>`. The API requires `SESSION_SECRET` at startup so session signing never silently changes between launches. Create an app, add optional text or number fields to its draft, and publish. Use the returned field IDs as keys in the record's `data` object. Supply numbers as decimal strings. Record updates replace `data` and require the last read `revision`.

## Verification

```sh
pnpm install --frozen-lockfile
pnpm -r build
pnpm -r typecheck
docker compose -f compose.integration.yaml up -d --build api web
docker compose -f compose.integration.yaml run --rm integration
docker compose -f compose.integration.yaml run --rm integration pnpm test:browser
docker compose -f compose.integration.yaml down --volumes --remove-orphans
```

The integration Compose stack uses its own `suzubase_test` database on an internal-only network, publishes no PostgreSQL or API port, and binds only the Vite preview port to loopback for browser tests. Chromium treats only the isolated `http://web:5173` origin as secure so Web Crypto works as it does on deployed HTTPS; this test-only setting does not affect application hosting. The test runner supplies a private Turnstile verification stub to the API; no real Turnstile request is made. Synthetic DNS records and a test-only trusted-peer list keep webhook and client-IP tests deterministic without external egress; the API and test runner share only an ephemeral attachment volume. The stack has no persistent database volume, so stopping it discards its database. Set the `TEST_*` values in `.env` to independent random test credentials before starting it. The checked-in schema and migration CLI support forward migration. Restoring a prior backup is required to reverse the foundation migrations after recording data.
