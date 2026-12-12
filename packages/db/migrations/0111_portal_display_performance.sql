-- 0111: BATCH3-C -- X-W1 portal display targets (per-item audience for
-- portal items: applications, spaces, announcements incl. the Todo
-- announcement type) + space categories, and X-W3 performance metering
-- (duration buckets extending the X-W8 metering pipeline in the same
-- flush; U3-08: minute duration rows retained 7 days, hourly
-- aggregates 90 days, independent of the counters' move-semantics
-- rollup so the X-W8 store and endpoints are untouched).
ALTER TABLE "tenant_announcements" ADD COLUMN "kind" text DEFAULT 'announcement' NOT NULL;
--> statement-breakpoint
ALTER TABLE "tenant_announcements" ADD CONSTRAINT "tenant_announcements_kind_check" CHECK ("kind" IN ('announcement','todo'));
--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "category" text;
--> statement-breakpoint
CREATE TABLE "portal_display_targets" (
  "tenant_id" uuid NOT NULL,
  "item_kind" text NOT NULL,
  "item_id" uuid NOT NULL,
  "principal_kind" text NOT NULL,
  "principal_id" uuid NOT NULL,
  "include_descendants" boolean DEFAULT true NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "portal_display_targets_pkey" PRIMARY KEY ("tenant_id", "item_kind", "item_id", "principal_kind", "principal_id"),
  CONSTRAINT "portal_display_targets_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "portal_display_targets_item_kind_check" CHECK ("item_kind" IN ('app','space','announcement')),
  CONSTRAINT "portal_display_targets_principal_kind_check" CHECK ("principal_kind" IN ('user','group','organization'))
);
--> statement-breakpoint
CREATE INDEX "portal_display_targets_item_idx" ON "portal_display_targets" ("tenant_id", "item_kind", "item_id");
--> statement-breakpoint
ALTER TABLE "portal_display_targets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "portal_display_targets" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "portal_display_targets" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "app_request_duration_minute" (
  "tenant_id" uuid NOT NULL,
  "attribution" text NOT NULL,
  "app_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL,
  "bucket_start" timestamp with time zone NOT NULL,
  "total" bigint DEFAULT 0 NOT NULL,
  "succeeded" bigint DEFAULT 0 NOT NULL,
  "failed" bigint DEFAULT 0 NOT NULL,
  "throttled" bigint DEFAULT 0 NOT NULL,
  "total_ms" bigint DEFAULT 0 NOT NULL,
  "max_ms" integer DEFAULT 0 NOT NULL,
  "buckets" bigint[] DEFAULT ARRAY[0,0,0,0,0,0,0,0,0,0,0,0]::bigint[] NOT NULL,
  CONSTRAINT "app_request_duration_minute_pkey" PRIMARY KEY ("tenant_id", "attribution", "app_id", "bucket_start"),
  CONSTRAINT "app_request_duration_minute_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "app_request_duration_minute_attribution_check" CHECK ("attribution" IN ('app','multi','none')),
  CONSTRAINT "app_request_duration_minute_app_check" CHECK (("attribution" = 'app') = ("app_id" <> '00000000-0000-0000-0000-000000000000')),
  CONSTRAINT "app_request_duration_minute_split_check" CHECK ("total" = "succeeded" + "failed" + "throttled"),
  CONSTRAINT "app_request_duration_minute_buckets_check" CHECK (array_length("buckets", 1) = 12)
);
--> statement-breakpoint
CREATE TABLE "app_request_duration_hourly" (
  "tenant_id" uuid NOT NULL,
  "attribution" text NOT NULL,
  "app_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL,
  "bucket_start" timestamp with time zone NOT NULL,
  "total" bigint DEFAULT 0 NOT NULL,
  "succeeded" bigint DEFAULT 0 NOT NULL,
  "failed" bigint DEFAULT 0 NOT NULL,
  "throttled" bigint DEFAULT 0 NOT NULL,
  "total_ms" bigint DEFAULT 0 NOT NULL,
  "max_ms" integer DEFAULT 0 NOT NULL,
  "buckets" bigint[] DEFAULT ARRAY[0,0,0,0,0,0,0,0,0,0,0,0]::bigint[] NOT NULL,
  CONSTRAINT "app_request_duration_hourly_pkey" PRIMARY KEY ("tenant_id", "attribution", "app_id", "bucket_start"),
  CONSTRAINT "app_request_duration_hourly_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "app_request_duration_hourly_attribution_check" CHECK ("attribution" IN ('app','multi','none')),
  CONSTRAINT "app_request_duration_hourly_app_check" CHECK (("attribution" = 'app') = ("app_id" <> '00000000-0000-0000-0000-000000000000')),
  CONSTRAINT "app_request_duration_hourly_split_check" CHECK ("total" = "succeeded" + "failed" + "throttled"),
  CONSTRAINT "app_request_duration_hourly_buckets_check" CHECK (array_length("buckets", 1) = 12)
);
--> statement-breakpoint
CREATE TABLE "app_request_duration_state" (
  "tenant_id" uuid NOT NULL,
  "hour_watermark" timestamp with time zone,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "app_request_duration_state_pkey" PRIMARY KEY ("tenant_id"),
  CONSTRAINT "app_request_duration_state_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id")
);
--> statement-breakpoint
ALTER TABLE "app_request_duration_minute" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "app_request_duration_minute" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "app_request_duration_minute" TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "app_request_duration_hourly" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "app_request_duration_hourly" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "app_request_duration_hourly" TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "app_request_duration_state" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "app_request_duration_state" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "app_request_duration_state" TO suzubase_runtime;
