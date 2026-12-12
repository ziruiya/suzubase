-- N4 (batch exceed/n4): whole-tenant search scope flags, member time format,
-- and the tenant feature-gate table (N1-17 乙案).
-- N1-20: applications and spaces can be excluded from the whole-tenant
-- search index. The flag is consumed by the indexer itself (never a display
-- filter), defaults to false so existing rows stay fully searchable.
ALTER TABLE "apps" ADD COLUMN "search_excluded" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "search_excluded" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Runtime role updates these flags through the settings endpoints; column
-- grants follow the established per-column pattern.
GRANT UPDATE ("search_excluded") ON "apps" TO suzubase_runtime;--> statement-breakpoint
GRANT UPDATE ("search_excluded") ON "spaces" TO suzubase_runtime;--> statement-breakpoint
-- N1-16 (time-format sub-item): member-level 12h/24h override beside the
-- existing language/display_time_zone member overrides (0101).
ALTER TABLE "tenant_members" ADD COLUMN "time_format" text;--> statement-breakpoint
ALTER TABLE "tenant_members" ADD CONSTRAINT "tenant_members_time_format_check" CHECK ("time_format" IS NULL OR "time_format" IN ('12h','24h'));--> statement-breakpoint
GRANT UPDATE ("time_format") ON "tenant_members" TO suzubase_runtime;--> statement-breakpoint
-- Latent defect repaired in passing: 0101 added the language /
-- display_time_zone member columns without UPDATE grants, so the
-- pre-existing locale endpoint could never persist them under the
-- runtime role. The member-locale face is one surface, so all three
-- columns are granted together here.
GRANT UPDATE ("language", "display_time_zone") ON "tenant_members" TO suzubase_runtime;--> statement-breakpoint
-- N1-17: tenant feature gates. One row per (tenant, feature) override;
-- absence of a row means the factory state from the code registry applies.
-- feature_id is validated against the registry in the service layer so new
-- featurable units can be registered in code without a migration.
CREATE TABLE "tenant_feature_states" (
	"tenant_id" uuid NOT NULL,
	"feature_id" text NOT NULL,
	"state" text NOT NULL,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_feature_states_tenant_id_feature_id_pk" PRIMARY KEY("tenant_id","feature_id"),
	CONSTRAINT "tenant_feature_states_state_check" CHECK ("state" IN ('available','deferred','preview'))
);--> statement-breakpoint
ALTER TABLE "tenant_feature_states" ADD CONSTRAINT "tenant_feature_states_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_feature_states" ADD CONSTRAINT "tenant_feature_states_tenant_id_updated_by_tenant_members_fk" FOREIGN KEY ("tenant_id","updated_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_feature_states" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_scope" ON "tenant_feature_states" AS PERMISSIVE FOR ALL TO "suzubase_runtime" USING ("tenant_id" = (NULLIF(current_setting('suzubase.tenant_id', true), ''))::uuid) WITH CHECK ("tenant_id" = (NULLIF(current_setting('suzubase.tenant_id', true), ''))::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "tenant_feature_states" TO suzubase_runtime;
