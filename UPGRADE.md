# Upgrade procedure for the 2.0.0 candidate

> **Do not use this document as production deployment authorization.** The candidate is pending the targeted GPT R2 re-review and Muse acceptance. The Matrix is reconciled (see `MATRIX_FINAL_STATUS.md`) and the production migration level is confirmed (75).

## Before upgrading

1. Confirm the deployed code SHA and actual migration level from the production owner and a read-only database query. Production is confirmed at release 1.9.2, migration 75 (GPT production sign-off, 2026-12-03). The 75 -> 88 path has been rehearsed on an isolated copy of the production backup: entity counts unchanged, record payloads byte-identical, and the RLS policy set identical to a fresh 88 database.
2. Take and verify a restorable backup. Rehearse on an isolated, authorized copy of the exact source database; never use the public sample/demo database as a test target.
3. Configure distinct, randomly generated values for `POSTGRES_PASSWORD`, `MIGRATION_DATABASE_PASSWORD`, `RUNTIME_DATABASE_PASSWORD`, `SESSION_SECRET`, and `SUZUBASE_SYSTEM_NOTIFICATION_SECRET`. Set `SUZUBASE_PREVIEW_ALLOWED_HOSTS` to the exact hostnames that Vite Preview should accept. Do not reuse production credentials in local or integration environments.
4. For integration testing, set the separate `TEST_*` variables in `.env`; `compose.integration.yaml` uses the `suzubase_test` database on an internal network, publishes neither PostgreSQL nor the API, and exposes only the browser preview on loopback.

## Forward migration and verification

At this candidate snapshot, the repository migration journal contains 88 ordered entries, from `0000` through `0087`; the latest migration is `0087_workflow_instructions_comment_threads`. The release-documentation update adds no migration. Inspect the rehearsal database's migration ledger before running anything; apply only the missing migrations in order, without editing, deleting, or skipping historical files. Verify the final ledger and RLS state on the isolated copy, then run build, type-check, integration, and browser checks there.

Do not treat the repository journal as evidence of the production database state. Downgrade by restoring the verified backup; no destructive reverse migration is provided.

## Runtime compatibility

- The API now refuses to start if `SESSION_SECRET` is missing or blank; configure a stable value before the first start.
- Compose no longer supplies fixed development database passwords. Supply all required environment values.
- Vite Preview refuses to start without `SUZUBASE_PREVIEW_ALLOWED_HOSTS`, and accepts only exact host entries.
- Desktop custom JS/CSS is supported through an isolated sandboxed iframe and controlled bridge. It does not implement the kintone JS API; mobile custom scripts remain unsupported.
