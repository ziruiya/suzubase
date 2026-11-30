-- R2: chart definitions on app versions (same draft/publish lifecycle as views)
-- and scheduled chart snapshots for periodic reports (H11).
ALTER TABLE "app_versions" ADD COLUMN "chart_configuration" jsonb DEFAULT '{"charts":[]}'::jsonb NOT NULL;
--> statement-breakpoint
GRANT UPDATE (chart_configuration) ON app_versions TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "chart_snapshots" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"app_id" uuid NOT NULL,
	"chart_id" uuid NOT NULL,
	"slot_key" text NOT NULL,
	"status" text DEFAULT 'ok' NOT NULL,
	"payload" jsonb,
	"taken_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chart_snapshots_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "chart_snapshots_tenant_id_app_id_chart_id_slot_key_unique" UNIQUE("tenant_id","app_id","chart_id","slot_key")
);
--> statement-breakpoint
ALTER TABLE "chart_snapshots" ADD CONSTRAINT "chart_snapshots_tenant_id_app_id_apps_tenant_id_id_fk" FOREIGN KEY ("tenant_id","app_id") REFERENCES "public"."apps"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "chart_snapshots_list_idx" ON "chart_snapshots" USING btree ("tenant_id","app_id","chart_id","taken_at" DESC NULLS LAST);
--> statement-breakpoint
ALTER TABLE chart_snapshots ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON chart_snapshots TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON chart_snapshots TO suzubase_runtime;
