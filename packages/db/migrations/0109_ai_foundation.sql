-- 0109: BATCH3-A AI foundation -- the AI gateway (dual channel), the
-- X-AI6 management plane, usage metering and the shared incremental
-- proposal framework (BATCH3-DECISIONS-20261212 U3-01/U3-02/U3-06).
--   1. tenant_ai_settings -- one row per tenant: the master switch
--      (AI features are OFF by default for every tenant), the channel
--      preference (BYOK first / platform first) and the tenant-set
--      monthly cap for its own BYOK channel (NULL = record only).
--      The platform default channel itself is platform configuration
--      (environment, like the platform mail relay); only its monthly
--      cap factory default (1,000 calls/tenant) lives in code.
--   2. ai_provider_keys -- tenant BYOK provider keys. The secret is
--      stored ONLY as credential-channel ciphertext (AES-256-GCM
--      gcm1, the automation-webhook envelope); APIs return keySet.
--   3. ai_feature_settings -- per-feature enable switch, user/group
--      restriction and target-app scope (X-AI6 management granularity:
--      master switch + per-feature switch + per-feature restriction
--      for every feature), plus the BYOK key assignment and an
--      optional model override.
--   4. ai_usage_events / ai_usage_daily -- metering (U3-06): calls
--      and tokens (in/out) in tenant x feature x user dimensions,
--      derived from the same gateway call path that writes the audit
--      event. Detail rows live 90 days, daily aggregates 13 months;
--      the worker rolls closed days up with recompute semantics.
--   5. ai_proposals -- the shared incremental proposal framework
--      (U3-02): one proposal object for app-structure (C7) and
--      process-config (X-AI4); items carry the three-state change
--      kind (add / modify / unchanged-shown), a rationale with
--      references and an optional landing payload. Landing only ever
--      writes DRAFTS through the existing draft lifecycles.
CREATE TABLE "tenant_ai_settings" (
	"tenant_id" uuid NOT NULL,
	"master_enabled" boolean DEFAULT false NOT NULL,
	"channel_preference" text DEFAULT 'byok-first' NOT NULL,
	"byok_monthly_cap" integer,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_ai_settings_tenant_id_pk" PRIMARY KEY("tenant_id"),
	CONSTRAINT "tenant_ai_settings_channel_preference_check" CHECK ("channel_preference" IN ('byok-first', 'platform-first')),
	CONSTRAINT "tenant_ai_settings_byok_cap_check" CHECK ("byok_monthly_cap" IS NULL OR "byok_monthly_cap" > 0)
);--> statement-breakpoint
ALTER TABLE "tenant_ai_settings" ADD CONSTRAINT "tenant_ai_settings_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE TABLE "ai_provider_keys" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"label" text NOT NULL,
	"provider_kind" text NOT NULL,
	"base_url" text,
	"secret_ciphertext" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_provider_keys_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "ai_provider_keys_kind_check" CHECK ("provider_kind" IN ('openai-compatible', 'anthropic', 'gemini'))
);--> statement-breakpoint
ALTER TABLE "ai_provider_keys" ADD CONSTRAINT "ai_provider_keys_creator_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE TABLE "ai_feature_settings" (
	"tenant_id" uuid NOT NULL,
	"feature_id" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"restriction_mode" text DEFAULT 'all' NOT NULL,
	"allowed_user_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"allowed_group_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"app_scope_mode" text DEFAULT 'all' NOT NULL,
	"app_scope_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"key_id" uuid,
	"model_override" text,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_feature_settings_tenant_id_feature_id_pk" PRIMARY KEY("tenant_id","feature_id"),
	CONSTRAINT "ai_feature_settings_feature_check" CHECK ("feature_id" IN ('app-creation', 'record-search', 'record-analysis', 'thread-summary', 'process-settings', 'app-review', 'app-finder')),
	CONSTRAINT "ai_feature_settings_restriction_check" CHECK ("restriction_mode" IN ('all', 'selected')),
	CONSTRAINT "ai_feature_settings_app_scope_check" CHECK ("app_scope_mode" IN ('all', 'selected'))
);--> statement-breakpoint
ALTER TABLE "ai_feature_settings" ADD CONSTRAINT "ai_feature_settings_key_fk" FOREIGN KEY ("tenant_id","key_id") REFERENCES "public"."ai_provider_keys"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE TABLE "ai_usage_events" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"feature_id" text NOT NULL,
	"channel" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"status" text NOT NULL,
	"failure_category" text,
	"target_app_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"target_record_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_usage_events_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "ai_usage_events_channel_check" CHECK ("channel" IN ('byok', 'platform')),
	CONSTRAINT "ai_usage_events_status_check" CHECK ("status" IN ('succeeded', 'failed')),
	CONSTRAINT "ai_usage_events_feature_check" CHECK ("feature_id" IN ('app-creation', 'record-search', 'record-analysis', 'thread-summary', 'process-settings', 'app-review', 'app-finder'))
);--> statement-breakpoint
ALTER TABLE "ai_usage_events" ADD CONSTRAINT "ai_usage_events_actor_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_usage_events_tenant_created_idx" ON "ai_usage_events" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE TABLE "ai_usage_daily" (
	"tenant_id" uuid NOT NULL,
	"day" date NOT NULL,
	"feature_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "ai_usage_daily_tenant_id_day_feature_id_user_id_channel_pk" PRIMARY KEY("tenant_id","day","feature_id","user_id","channel"),
	CONSTRAINT "ai_usage_daily_channel_check" CHECK ("channel" IN ('byok', 'platform'))
);--> statement-breakpoint
CREATE TABLE "ai_proposals" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"feature_id" text NOT NULL,
	"target_app_id" uuid NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"landing_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_proposals_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "ai_proposals_kind_check" CHECK ("kind" IN ('app-structure', 'process-config')),
	CONSTRAINT "ai_proposals_status_check" CHECK ("status" IN ('draft', 'partially_landed', 'landed', 'discarded')),
	CONSTRAINT "ai_proposals_feature_check" CHECK ("feature_id" IN ('app-creation', 'record-search', 'record-analysis', 'thread-summary', 'process-settings', 'app-review', 'app-finder'))
);--> statement-breakpoint
ALTER TABLE "ai_proposals" ADD CONSTRAINT "ai_proposals_app_fk" FOREIGN KEY ("tenant_id","target_app_id") REFERENCES "public"."apps"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_proposals" ADD CONSTRAINT "ai_proposals_creator_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_proposals_tenant_created_idx" ON "ai_proposals" USING btree ("tenant_id","created_at");--> statement-breakpoint
ALTER TABLE "tenant_ai_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON "tenant_ai_settings" TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "tenant_ai_settings" TO suzubase_runtime;--> statement-breakpoint
ALTER TABLE "ai_provider_keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON "ai_provider_keys" TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "ai_provider_keys" TO suzubase_runtime;--> statement-breakpoint
ALTER TABLE "ai_feature_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON "ai_feature_settings" TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "ai_feature_settings" TO suzubase_runtime;--> statement-breakpoint
ALTER TABLE "ai_usage_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON "ai_usage_events" TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "ai_usage_events" TO suzubase_runtime;--> statement-breakpoint
ALTER TABLE "ai_usage_daily" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON "ai_usage_daily" TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "ai_usage_daily" TO suzubase_runtime;--> statement-breakpoint
ALTER TABLE "ai_proposals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON "ai_proposals" TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "ai_proposals" TO suzubase_runtime;
