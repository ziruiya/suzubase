-- Perfection 20261230 (migration 0154, journal idx 142):
-- A1/A4: apps.first_published_at -- explicit never-published marker.
--   Backfill rule: an existing app counts as published when its current
--   published version actually carries fields (built-in templates are
--   born with a real v1 schema) or it already holds records. A blank
--   birth schema (no fields at the published version, no records) is
--   NOT a publication and stays NULL.
-- D1: connector_connections.last_verified_at -- written only by a real
--   live verification success; NULL means "not verified".
ALTER TABLE "apps" ADD COLUMN "first_published_at" timestamp with time zone;--> statement-breakpoint
UPDATE "apps" a SET "first_published_at" = COALESCE(a."created_at", now())
WHERE a."first_published_at" IS NULL AND (
  EXISTS (SELECT 1 FROM "fields" f WHERE f."tenant_id" = a."tenant_id" AND f."app_id" = a."id"
    AND f."introduced_in" <= a."published_schema_version")
  OR EXISTS (SELECT 1 FROM "records" r WHERE r."tenant_id" = a."tenant_id" AND r."app_id" = a."id")
);--> statement-breakpoint
ALTER TABLE "connector_connections" ADD COLUMN "last_verified_at" timestamp with time zone;--> statement-breakpoint
-- The runtime role holds only a column-list UPDATE grant on apps
-- (0001 + per-column follow-ups); the publish path writes
-- first_published_at, so the new column needs its own grant or every
-- publish fails with permission denied. connector_connections
-- already carries a full UPDATE grant (0119), so D1 needs none.
GRANT UPDATE ("first_published_at") ON "apps" TO suzubase_runtime;--> statement-breakpoint
-- B3: the daily-aggregated connector-failure notification refreshes
-- occurred_at on conflict; the runtime UPDATE grant on notifications
-- is column-limited (0030/0034/0061/0081) and did not include it.
GRANT UPDATE ("occurred_at") ON "notifications" TO suzubase_runtime;
