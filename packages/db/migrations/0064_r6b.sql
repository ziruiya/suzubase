-- R6B: countersign (K6), app groups (M6), bulk delete (F4), login history
-- and tenant audit (T5), app webhook configs (T8).
ALTER TABLE "workflow_actions" ADD COLUMN "executor_mode" text DEFAULT 'any' NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_actions" ADD CONSTRAINT "workflow_actions_executor_mode_check" CHECK ("executor_mode" IN ('any','all'));--> statement-breakpoint
CREATE TABLE "workflow_countersign_instances" (
	"tenant_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"record_id" uuid NOT NULL,
	"workflow_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"from_state_id" uuid NOT NULL,
	"executor_ids" jsonb NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "workflow_countersign_instances_tenant_id_app_id_id_pk" PRIMARY KEY("tenant_id","app_id","id"),
	CONSTRAINT "workflow_countersign_instances_status_check" CHECK ("status" IN ('open','completed','rejected','cancelled'))
);--> statement-breakpoint
ALTER TABLE "workflow_countersign_instances" ADD CONSTRAINT "workflow_countersign_instances_record_fk" FOREIGN KEY ("tenant_id","app_id","record_id") REFERENCES "public"."records"("tenant_id","app_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_countersign_one_open_idx" ON "workflow_countersign_instances" ("tenant_id","app_id","record_id","action_id") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "workflow_countersign_record_idx" ON "workflow_countersign_instances" ("tenant_id","app_id","record_id","status");--> statement-breakpoint
ALTER TABLE workflow_countersign_instances ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON workflow_countersign_instances TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON workflow_countersign_instances TO suzubase_runtime;--> statement-breakpoint
CREATE TABLE "workflow_countersign_decisions" (
	"tenant_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"instance_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"on_behalf_of" uuid,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_countersign_decisions_tenant_id_app_id_id_pk" PRIMARY KEY("tenant_id","app_id","id"),
	CONSTRAINT "workflow_countersign_decisions_one_vote_idx" UNIQUE("tenant_id","app_id","instance_id","user_id")
);--> statement-breakpoint
ALTER TABLE "workflow_countersign_decisions" ADD CONSTRAINT "workflow_countersign_decisions_instance_fk" FOREIGN KEY ("tenant_id","app_id","instance_id") REFERENCES "public"."workflow_countersign_instances"("tenant_id","app_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE workflow_countersign_decisions ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON workflow_countersign_decisions TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT ON workflow_countersign_decisions TO suzubase_runtime;--> statement-breakpoint
CREATE TABLE "app_groups" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_groups_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "app_groups_tenant_id_name_unique" UNIQUE("tenant_id","name")
);--> statement-breakpoint
ALTER TABLE "app_groups" ADD CONSTRAINT "app_groups_author_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE app_groups ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON app_groups TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON app_groups TO suzubase_runtime;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "group_id" uuid;--> statement-breakpoint
ALTER TABLE "apps" ADD CONSTRAINT "apps_group_fk" FOREIGN KEY ("tenant_id","group_id") REFERENCES "public"."app_groups"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "bulk_delete_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE TABLE "bulk_delete_tasks" (
	"tenant_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"record_ids" jsonb NOT NULL,
	"total" integer NOT NULL,
	"done" integer DEFAULT 0 NOT NULL,
	"failed" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"condition_summary" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "bulk_delete_tasks_tenant_id_app_id_id_pk" PRIMARY KEY("tenant_id","app_id","id"),
	CONSTRAINT "bulk_delete_tasks_status_check" CHECK ("status" IN ('pending','running','completed','partial','failed'))
);--> statement-breakpoint
ALTER TABLE "bulk_delete_tasks" ADD CONSTRAINT "bulk_delete_tasks_app_fk" FOREIGN KEY ("tenant_id","app_id") REFERENCES "public"."apps"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE bulk_delete_tasks ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON bulk_delete_tasks TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON bulk_delete_tasks TO suzubase_runtime;--> statement-breakpoint
CREATE TABLE "login_events" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid,
	"login_name" text NOT NULL,
	"success" boolean NOT NULL,
	"ip" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "login_events_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);--> statement-breakpoint
CREATE INDEX "login_events_tenant_time_idx" ON "login_events" ("tenant_id","created_at" DESC,"id" DESC);--> statement-breakpoint
ALTER TABLE login_events ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON login_events TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON login_events TO suzubase_runtime;--> statement-breakpoint
CREATE TABLE "tenant_audit_events" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" uuid NOT NULL,
	"action" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_audit_events_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);--> statement-breakpoint
CREATE INDEX "tenant_audit_events_tenant_time_idx" ON "tenant_audit_events" ("tenant_id","created_at" DESC,"id" DESC);--> statement-breakpoint
ALTER TABLE tenant_audit_events ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON tenant_audit_events TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON tenant_audit_events TO suzubase_runtime;--> statement-breakpoint
CREATE TABLE "app_webhook_configs" (
	"tenant_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"endpoint_id" uuid NOT NULL,
	"events" jsonb NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"rule_ids" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_webhook_configs_tenant_id_app_id_pk" PRIMARY KEY("tenant_id","app_id")
);--> statement-breakpoint
ALTER TABLE "app_webhook_configs" ADD CONSTRAINT "app_webhook_configs_app_fk" FOREIGN KEY ("tenant_id","app_id") REFERENCES "public"."apps"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE app_webhook_configs ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON app_webhook_configs TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON app_webhook_configs TO suzubase_runtime;--> statement-breakpoint
ALTER TABLE "workflow_events" ADD COLUMN "token_id" uuid;--> statement-breakpoint
-- Failed-login lookup for accounts that exist (T5): lets the login path
-- attribute a failed attempt to its tenant without weakening the
-- credential check itself. SECURITY DEFINER, returns identity only.
CREATE OR REPLACE FUNCTION authentication.find_login_account(p_email text)
RETURNS TABLE (tenant_id uuid, user_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = authentication, public AS $$
  SELECT c.tenant_id, c.user_id FROM authentication.login_credentials c WHERE c.email = p_email
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.find_login_account(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.find_login_account(text) TO suzubase_runtime;
