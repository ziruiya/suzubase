-- 0106: B2-D X-W2 application governance analysis -- rules and their
-- tenant overrides, exemptions, custom-code approvals, analysis runs,
-- per-application snapshots (daily 90d / weekly 52w), and the violation
-- lifecycle (365d). The analyzer itself lives in the API worker; these
-- tables are its only store. Preset rule definitions live in code and
-- are NOT rows here: a governance_rules row is a tenant override of a
-- preset (same code) or a tenant-defined custom rule.
CREATE TABLE "governance_rules" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "code" text NOT NULL,
  "name" text NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "severity" text NOT NULL,
  "definition" jsonb NOT NULL,
  "scope" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "governance_rules_pkey" PRIMARY KEY ("tenant_id", "id"),
  CONSTRAINT "governance_rules_code_unique" UNIQUE ("tenant_id", "code"),
  CONSTRAINT "governance_rules_severity_check" CHECK ("severity" IN ('low', 'medium', 'high', 'critical')),
  CONSTRAINT "governance_rules_version_check" CHECK ("version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "governance_rule_exemptions" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "rule_code" text NOT NULL,
  "app_id" uuid,
  "expires_at" timestamp with time zone NOT NULL,
  "reason" text NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "governance_rule_exemptions_pkey" PRIMARY KEY ("tenant_id", "id")
);
--> statement-breakpoint
CREATE TABLE "governance_code_approvals" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "app_id" uuid NOT NULL,
  "kind" text DEFAULT 'custom-code' NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "governance_code_approvals_pkey" PRIMARY KEY ("tenant_id", "id"),
  CONSTRAINT "governance_code_approvals_unique" UNIQUE ("tenant_id", "app_id", "kind")
);
--> statement-breakpoint
CREATE TABLE "governance_runs" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "trigger" text NOT NULL,
  "status" text DEFAULT 'queued' NOT NULL,
  "started_at" timestamp with time zone,
  "finished_at" timestamp with time zone,
  "analyzer_version" text NOT NULL,
  "rules_version" text,
  "coverage" jsonb,
  "created_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "governance_runs_pkey" PRIMARY KEY ("tenant_id", "id"),
  CONSTRAINT "governance_runs_trigger_check" CHECK ("trigger" IN ('scheduled', 'manual')),
  CONSTRAINT "governance_runs_status_check" CHECK ("status" IN ('queued', 'running', 'succeeded', 'partial', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "governance_runs_one_running" ON "governance_runs" ("tenant_id") WHERE "status" = 'running';
--> statement-breakpoint
CREATE TABLE "governance_app_snapshots" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "run_id" uuid NOT NULL,
  "app_id" uuid NOT NULL,
  "metrics" jsonb NOT NULL,
  "scores" jsonb NOT NULL,
  "app_config_version" integer,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "governance_app_snapshots_pkey" PRIMARY KEY ("tenant_id", "id"),
  CONSTRAINT "governance_app_snapshots_unique" UNIQUE ("tenant_id", "run_id", "app_id"),
  CONSTRAINT "governance_app_snapshots_run_fk" FOREIGN KEY ("tenant_id", "run_id") REFERENCES "public"."governance_runs"("tenant_id", "id")
);
--> statement-breakpoint
CREATE TABLE "governance_weekly_snapshots" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "week_start" date NOT NULL,
  "app_id" uuid NOT NULL,
  "metrics" jsonb NOT NULL,
  "scores" jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "governance_weekly_snapshots_pkey" PRIMARY KEY ("tenant_id", "id"),
  CONSTRAINT "governance_weekly_snapshots_unique" UNIQUE ("tenant_id", "week_start", "app_id")
);
--> statement-breakpoint
CREATE TABLE "governance_violations" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "rule_code" text NOT NULL,
  "app_id" uuid NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "severity" text NOT NULL,
  "first_seen_run_id" uuid,
  "last_seen_run_id" uuid,
  "first_seen_at" timestamp with time zone NOT NULL,
  "last_seen_at" timestamp with time zone NOT NULL,
  "resolved_at" timestamp with time zone,
  "acknowledged_by" uuid,
  "acknowledged_at" timestamp with time zone,
  "exemption_id" uuid,
  "detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "governance_violations_pkey" PRIMARY KEY ("tenant_id", "id"),
  CONSTRAINT "governance_violations_unique" UNIQUE ("tenant_id", "rule_code", "app_id"),
  CONSTRAINT "governance_violations_status_check" CHECK ("status" IN ('open', 'acknowledged', 'exempted', 'resolved')),
  CONSTRAINT "governance_violations_severity_check" CHECK ("severity" IN ('low', 'medium', 'high', 'critical'))
);
--> statement-breakpoint
CREATE TABLE "governance_violation_events" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "violation_id" uuid NOT NULL,
  "run_id" uuid,
  "event" text NOT NULL,
  "actor_id" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "governance_violation_events_pkey" PRIMARY KEY ("tenant_id", "id"),
  CONSTRAINT "governance_violation_events_event_check" CHECK ("event" IN ('detected', 'persisted', 'acknowledged', 'exempted', 'resolved', 'reopened')),
  CONSTRAINT "governance_violation_events_violation_fk" FOREIGN KEY ("tenant_id", "violation_id") REFERENCES "public"."governance_violations"("tenant_id", "id")
);
--> statement-breakpoint
ALTER TABLE "governance_rules" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "governance_rules" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "governance_rules" TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "governance_rule_exemptions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "governance_rule_exemptions" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "governance_rule_exemptions" TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "governance_code_approvals" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "governance_code_approvals" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "governance_code_approvals" TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "governance_runs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "governance_runs" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "governance_runs" TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "governance_app_snapshots" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "governance_app_snapshots" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "governance_app_snapshots" TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "governance_weekly_snapshots" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "governance_weekly_snapshots" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "governance_weekly_snapshots" TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "governance_violations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "governance_violations" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "governance_violations" TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "governance_violation_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "governance_violation_events" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "governance_violation_events" TO suzubase_runtime;
