-- R7 wave-2 cluster B (Q8/N5/Q10): application-level settings for history
-- recording suppression (N5), maintenance mode (Q10) and the fiscal-year
-- start month (Q8). All three are plain columns on the existing apps table;
-- defaults reproduce pre-cluster behavior exactly (history recorded,
-- no maintenance, fiscal year = calendar year).
ALTER TABLE "apps" ADD COLUMN "history_disabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "maintenance_mode" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "fiscal_year_start_month" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "apps" ADD CONSTRAINT "apps_fiscal_year_start_month_range" CHECK ("fiscal_year_start_month" BETWEEN 1 AND 12);
--> statement-breakpoint
-- N5: the restorable version snapshot is separated from the event payload
-- snapshot (snapshot_data, which the automation engine evaluates and which
-- is therefore system machinery that never stops). history_snapshot is the
-- business version history: written only while history recording is on.
ALTER TABLE "record_events" ADD COLUMN "history_snapshot" jsonb;--> statement-breakpoint
UPDATE "record_events" SET "history_snapshot" = "snapshot_data";
--> statement-breakpoint
GRANT UPDATE (history_disabled, maintenance_mode, fiscal_year_start_month) ON "apps" TO suzubase_runtime;
