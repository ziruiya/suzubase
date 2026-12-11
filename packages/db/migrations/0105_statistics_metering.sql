-- 0105: X-W8 statistics -- persistent per-application request metering
-- (contract III: the single statistics store shared by the X-W8 public
-- statistics endpoints and the X-W2 governance analyzer), plus the app
-- creation / modification instants the statistics surface reports.
--
-- Metering shape: one row per tenant / attribution / app / bucket.
-- attribution is app (the request is attributable to exactly one
-- application), multi (one request spanning several applications,
-- counted once in this bucket and never fanned out into per-app rows)
-- or none (an authenticated tenant request with no application
-- context). Non-app rows carry the zero UUID in app_id; the CHECK
-- keeps the two representations in lockstep. There is deliberately NO
-- foreign key to apps: counters are statistics history and must not
-- block application purge.
--
-- The apps timestamps arrive WITH a now() default so future rows are
-- stamped by the database itself, but every pre-existing row is reset
-- to NULL in this same migration: an application created before 0105
-- has no trustworthy creation instant, and unknown stays unknown
-- (never backfilled with the migration instant).
ALTER TABLE "apps" ADD COLUMN "created_at" timestamp with time zone DEFAULT now();
--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "updated_at" timestamp with time zone;
--> statement-breakpoint
UPDATE "apps" SET "created_at" = NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "suzubase_apps_touch_updated_at"() RETURNS trigger AS $func$
BEGIN
  NEW."updated_at" = now();
  RETURN NEW;
END;
$func$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "apps_touch_updated_at" BEFORE UPDATE ON "apps"
  FOR EACH ROW EXECUTE FUNCTION "suzubase_apps_touch_updated_at"();
--> statement-breakpoint
CREATE TABLE "app_request_counters_minute" (
  "tenant_id" uuid NOT NULL,
  "attribution" text NOT NULL,
  "app_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL,
  "bucket_start" timestamp with time zone NOT NULL,
  "total" bigint DEFAULT 0 NOT NULL,
  "succeeded" bigint DEFAULT 0 NOT NULL,
  "failed" bigint DEFAULT 0 NOT NULL,
  "throttled" bigint DEFAULT 0 NOT NULL,
  CONSTRAINT "app_request_counters_minute_pkey" PRIMARY KEY ("tenant_id", "attribution", "app_id", "bucket_start"),
  CONSTRAINT "app_request_counters_minute_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "app_request_counters_minute_attribution_check" CHECK ("attribution" IN ('app', 'multi', 'none')),
  CONSTRAINT "app_request_counters_minute_app_check" CHECK (("attribution" = 'app') = ("app_id" <> '00000000-0000-0000-0000-000000000000')),
  CONSTRAINT "app_request_counters_minute_split_check" CHECK ("total" = "succeeded" + "failed" + "throttled")
);
--> statement-breakpoint
CREATE TABLE "app_request_counters_hourly" (
  "tenant_id" uuid NOT NULL,
  "attribution" text NOT NULL,
  "app_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL,
  "bucket_start" timestamp with time zone NOT NULL,
  "total" bigint DEFAULT 0 NOT NULL,
  "succeeded" bigint DEFAULT 0 NOT NULL,
  "failed" bigint DEFAULT 0 NOT NULL,
  "throttled" bigint DEFAULT 0 NOT NULL,
  CONSTRAINT "app_request_counters_hourly_pkey" PRIMARY KEY ("tenant_id", "attribution", "app_id", "bucket_start"),
  CONSTRAINT "app_request_counters_hourly_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "app_request_counters_hourly_attribution_check" CHECK ("attribution" IN ('app', 'multi', 'none')),
  CONSTRAINT "app_request_counters_hourly_app_check" CHECK (("attribution" = 'app') = ("app_id" <> '00000000-0000-0000-0000-000000000000')),
  CONSTRAINT "app_request_counters_hourly_split_check" CHECK ("total" = "succeeded" + "failed" + "throttled")
);
--> statement-breakpoint
CREATE TABLE "app_request_counters_daily" (
  "tenant_id" uuid NOT NULL,
  "attribution" text NOT NULL,
  "app_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL,
  "local_date" date NOT NULL,
  "day_start_utc" timestamp with time zone NOT NULL,
  "time_zone" text NOT NULL,
  "total" bigint DEFAULT 0 NOT NULL,
  "succeeded" bigint DEFAULT 0 NOT NULL,
  "failed" bigint DEFAULT 0 NOT NULL,
  "throttled" bigint DEFAULT 0 NOT NULL,
  CONSTRAINT "app_request_counters_daily_pkey" PRIMARY KEY ("tenant_id", "attribution", "app_id", "local_date"),
  CONSTRAINT "app_request_counters_daily_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "app_request_counters_daily_attribution_check" CHECK ("attribution" IN ('app', 'multi', 'none')),
  CONSTRAINT "app_request_counters_daily_app_check" CHECK (("attribution" = 'app') = ("app_id" <> '00000000-0000-0000-0000-000000000000')),
  CONSTRAINT "app_request_counters_daily_split_check" CHECK ("total" = "succeeded" + "failed" + "throttled")
);
--> statement-breakpoint
CREATE TABLE "statistics_metering_state" (
  "tenant_id" uuid NOT NULL,
  "coverage_start" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "statistics_metering_state_pkey" PRIMARY KEY ("tenant_id"),
  CONSTRAINT "statistics_metering_state_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id")
);
--> statement-breakpoint
ALTER TABLE "app_request_counters_minute" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "app_request_counters_minute" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "app_request_counters_minute" TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "app_request_counters_hourly" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "app_request_counters_hourly" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "app_request_counters_hourly" TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "app_request_counters_daily" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "app_request_counters_daily" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "app_request_counters_daily" TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "statistics_metering_state" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "statistics_metering_state" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "statistics_metering_state" TO suzubase_runtime;
