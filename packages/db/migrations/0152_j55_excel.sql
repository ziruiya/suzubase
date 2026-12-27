-- CORE-J5-5 (migration 0152): Excel joins the connector services on the
-- shared microsoft authorization (Files.ReadWrite, same scope set as
-- onedrive); the row-detection layer gets its two state tables (watch
-- rows own the baseline flag; the per-row event ledger is the dedup
-- spine, unique on watch + normalized row key, so the ledger itself is
-- the cursor — a key seen once never fires twice).
ALTER TABLE "connector_connections" DROP CONSTRAINT "connector_connections_service_check";
--> statement-breakpoint
ALTER TABLE "connector_connections" ADD CONSTRAINT "connector_connections_service_check" CHECK ("service" IN ('teams','outlook','onedrive','sharepoint','excel'));
--> statement-breakpoint
CREATE TABLE "connector_excel_watches" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"app_id" uuid NOT NULL,
	"rule_id" uuid NOT NULL,
	"rule_version" integer NOT NULL,
	"connection_id" uuid NOT NULL,
	"item_id" text,
	"item_path" text,
	"table_name" text NOT NULL,
	"key_column" text NOT NULL,
	"config_hash" text NOT NULL,
	"baseline_done" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'ACTIVE' NOT NULL,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"next_poll_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_polled_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connector_excel_watches_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "connector_excel_watches_status_check" CHECK ("status" IN ('ACTIVE','PAUSED'))
);
--> statement-breakpoint
ALTER TABLE "connector_excel_watches" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "connector_excel_watches" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "connector_excel_watches" TO suzubase_runtime;
--> statement-breakpoint
CREATE UNIQUE INDEX "connector_excel_watches_rule_uidx" ON "connector_excel_watches" USING btree ("tenant_id","rule_id","rule_version");
--> statement-breakpoint
CREATE INDEX "connector_excel_watches_due_idx" ON "connector_excel_watches" USING btree ("tenant_id","next_poll_at");
--> statement-breakpoint
CREATE TABLE "connector_excel_row_events" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"watch_id" uuid NOT NULL,
	"row_key" text NOT NULL,
	"change_kind" text NOT NULL,
	"fired" boolean DEFAULT false NOT NULL,
	"run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connector_excel_row_events_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "connector_excel_row_events_kind_check" CHECK ("change_kind" IN ('baseline','added'))
);
--> statement-breakpoint
ALTER TABLE "connector_excel_row_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "connector_excel_row_events" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "connector_excel_row_events" TO suzubase_runtime;
--> statement-breakpoint
CREATE UNIQUE INDEX "connector_excel_row_events_key_uidx" ON "connector_excel_row_events" USING btree ("tenant_id","watch_id","row_key");
--> statement-breakpoint
CREATE INDEX "connector_excel_row_events_watch_idx" ON "connector_excel_row_events" USING btree ("tenant_id","watch_id");
