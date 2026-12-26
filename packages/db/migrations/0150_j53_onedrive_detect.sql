-- CORE-J5-3 (migration 0150): OneDrive joins the connector services;
-- F-1 adds connector_connections.auth_epoch (the Q9 expiry dedup key
-- binds to the authorization generation instead of the UTC day, so a
-- re-authorization followed by a second expiry on the same day
-- notifies again while repeats of one transition still collapse);
-- the polling differential-detection layer gets its two state tables
-- (watch rows own the provider delta cursor; the per-item event ledger
-- is the dedup spine, unique on watch + item + etag).
ALTER TABLE "connector_connections" DROP CONSTRAINT "connector_connections_service_check";
--> statement-breakpoint
ALTER TABLE "connector_connections" ADD CONSTRAINT "connector_connections_service_check" CHECK ("service" IN ('teams','outlook','onedrive'));
--> statement-breakpoint
ALTER TABLE "connector_connections" ADD COLUMN "auth_epoch" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TABLE "connector_file_watches" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"app_id" uuid NOT NULL,
	"rule_id" uuid NOT NULL,
	"rule_version" integer NOT NULL,
	"connection_id" uuid NOT NULL,
	"folder_item_id" text DEFAULT 'root' NOT NULL,
	"config_hash" text NOT NULL,
	"delta_cursor" text,
	"status" text DEFAULT 'ACTIVE' NOT NULL,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"next_poll_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_polled_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connector_file_watches_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "connector_file_watches_status_check" CHECK ("status" IN ('ACTIVE','PAUSED'))
);
--> statement-breakpoint
ALTER TABLE "connector_file_watches" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "connector_file_watches" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "connector_file_watches" TO suzubase_runtime;
--> statement-breakpoint
CREATE UNIQUE INDEX "connector_file_watches_rule_uidx" ON "connector_file_watches" USING btree ("tenant_id","rule_id","rule_version");
--> statement-breakpoint
CREATE INDEX "connector_file_watches_due_idx" ON "connector_file_watches" USING btree ("tenant_id","next_poll_at");
--> statement-breakpoint
CREATE TABLE "connector_file_events" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"watch_id" uuid NOT NULL,
	"item_id" text NOT NULL,
	"etag" text NOT NULL,
	"change_kind" text NOT NULL,
	"fired" boolean DEFAULT false NOT NULL,
	"run_id" uuid,
	"item_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connector_file_events_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "connector_file_events_kind_check" CHECK ("change_kind" IN ('baseline','added','changed'))
);
--> statement-breakpoint
ALTER TABLE "connector_file_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "connector_file_events" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "connector_file_events" TO suzubase_runtime;
--> statement-breakpoint
CREATE UNIQUE INDEX "connector_file_events_item_uidx" ON "connector_file_events" USING btree ("tenant_id","watch_id","item_id","etag");
--> statement-breakpoint
CREATE INDEX "connector_file_events_watch_idx" ON "connector_file_events" USING btree ("tenant_id","watch_id");
