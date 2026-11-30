-- R5: cross-app full-text search (contract IV). The index stores only
-- normalized text plus locator keys -- never permission conclusions; all
-- visibility is evaluated at query time against current ACL/space state.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE TABLE "search_documents" (
	"tenant_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"app_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"source_kind" text NOT NULL,
	"field_id" uuid,
	"comment_id" uuid,
	"doc_key" text NOT NULL,
	"text_normalized" text NOT NULL,
	"change_seq" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "search_documents_pk" PRIMARY KEY("tenant_id","generation","app_id","record_id","source_kind","doc_key"),
	CONSTRAINT "search_documents_source_kind_check" CHECK ("source_kind" IN ('record','comment','attachment'))
);
--> statement-breakpoint
ALTER TABLE "search_documents" ADD CONSTRAINT "search_documents_record_fk" FOREIGN KEY ("tenant_id","app_id","record_id") REFERENCES "public"."records"("tenant_id","app_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "search_documents_text_trgm_idx" ON "search_documents" USING gin ("text_normalized" gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX "search_documents_record_idx" ON "search_documents" ("tenant_id","generation","record_id");
--> statement-breakpoint
CREATE INDEX "search_documents_app_idx" ON "search_documents" ("tenant_id","generation","app_id","record_id");
--> statement-breakpoint
ALTER TABLE search_documents ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON search_documents TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON search_documents TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "search_index_outbox" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	"tenant_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"app_id" uuid NOT NULL,
	"record_id" uuid,
	"txid" xid8 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "search_index_outbox_kind_check" CHECK ("kind" IN ('record','app'))
);
--> statement-breakpoint
ALTER TABLE "search_index_outbox" ADD CONSTRAINT "search_index_outbox_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "search_index_outbox_tenant_seq_idx" ON "search_index_outbox" ("tenant_id","seq");
--> statement-breakpoint
ALTER TABLE search_index_outbox ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON search_index_outbox TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON search_index_outbox TO suzubase_runtime;
--> statement-breakpoint
GRANT USAGE, SELECT ON SEQUENCE search_index_outbox_seq_seq TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "search_index_state" (
	"tenant_id" uuid NOT NULL,
	"active_generation" integer DEFAULT 0 NOT NULL,
	"consumed_seq" bigint DEFAULT 0 NOT NULL,
	"build_generation" integer,
	"build_snapshot_seq" bigint,
	"build_status" text DEFAULT 'idle' NOT NULL,
	"build_error" text,
	"build_started_at" timestamp with time zone,
	"last_built_at" timestamp with time zone,
	"last_apply_lag_ms" bigint,
	"last_rebuild_by" uuid,
	"last_rebuild_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "search_index_state_pk" PRIMARY KEY("tenant_id"),
	CONSTRAINT "search_index_state_build_status_check" CHECK ("build_status" IN ('idle','requested','building','failed'))
);
--> statement-breakpoint
ALTER TABLE "search_index_state" ADD CONSTRAINT "search_index_state_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE search_index_state ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON search_index_state TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON search_index_state TO suzubase_runtime;
