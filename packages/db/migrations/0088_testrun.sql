CREATE TABLE "testrun_sessions" (
  "id" uuid PRIMARY KEY NOT NULL,
  "tenant_id" uuid NOT NULL,
  "app_id" uuid NOT NULL,
  "created_by" uuid NOT NULL,
  "role" text DEFAULT 'submitter' NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "testrun_sessions_role_check" CHECK ("role" IN ('submitter','approver')),
  CONSTRAINT "testrun_sessions_status_check" CHECK ("status" IN ('active','closed')),
  CONSTRAINT "testrun_sessions_member_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "testrun_sessions_app_fk" FOREIGN KEY ("tenant_id","app_id") REFERENCES "public"."apps"("tenant_id","id") ON DELETE CASCADE ON UPDATE NO ACTION
);
--> statement-breakpoint
CREATE UNIQUE INDEX "testrun_sessions_active_uq" ON "testrun_sessions" ("tenant_id","app_id","created_by") WHERE "status" = 'active';
--> statement-breakpoint
CREATE TABLE "testrun_records" (
  "id" uuid PRIMARY KEY NOT NULL,
  "tenant_id" uuid NOT NULL,
  "session_id" uuid NOT NULL,
  "app_id" uuid NOT NULL,
  "data" jsonb NOT NULL,
  "status" text DEFAULT 'draft' NOT NULL,
  "created_by_role" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "testrun_records_status_check" CHECK ("status" IN ('draft','submitted','approved','completed')),
  CONSTRAINT "testrun_records_session_fk" FOREIGN KEY ("session_id") REFERENCES "public"."testrun_sessions"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "testrun_records_app_fk" FOREIGN KEY ("tenant_id","app_id") REFERENCES "public"."apps"("tenant_id","id") ON DELETE CASCADE ON UPDATE NO ACTION
);
--> statement-breakpoint
CREATE INDEX "testrun_records_session_idx" ON "testrun_records" ("tenant_id","session_id");
--> statement-breakpoint
CREATE TABLE "testrun_actions" (
  "id" uuid PRIMARY KEY NOT NULL,
  "tenant_id" uuid NOT NULL,
  "session_id" uuid NOT NULL,
  "record_id" uuid,
  "kind" text NOT NULL,
  "summary" jsonb NOT NULL,
  "executed" boolean DEFAULT false NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "testrun_actions_kind_check" CHECK ("kind" IN ('create_record','notify','webhook','update_fields','advance_workflow','workflow','other')),
  CONSTRAINT "testrun_actions_session_fk" FOREIGN KEY ("session_id") REFERENCES "public"."testrun_sessions"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "testrun_actions_record_fk" FOREIGN KEY ("record_id") REFERENCES "public"."testrun_records"("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
--> statement-breakpoint
CREATE INDEX "testrun_actions_session_idx" ON "testrun_actions" ("tenant_id","session_id");
--> statement-breakpoint
ALTER TABLE "testrun_sessions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "testrun_sessions" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "testrun_records" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "testrun_records" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "testrun_actions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "testrun_actions" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "testrun_sessions" TO suzubase_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "testrun_records" TO suzubase_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "testrun_actions" TO suzubase_runtime;
