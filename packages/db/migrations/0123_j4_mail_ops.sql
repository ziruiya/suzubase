-- J4 X-O1 mail sharing, operations tables (brief
-- J4-CONSTRUCTION-BRIEF-20261213 section 3, migration 2 of 3): sort
-- rules, signatures, tenant mail settings, per-application grants and
-- the pull log; mail_send_failures gains the account link; the
-- notification center learns the MAIL source type (the PEOPLE shape:
-- app / record / event links all NULL, dedup identity required).
CREATE TABLE "mail_sort_rules" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "application_id" uuid NOT NULL,
  "conditions" jsonb NOT NULL,
  "actions" jsonb NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "sort" integer DEFAULT 0 NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "mail_sort_rules_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "mail_sort_rules_application_fk" FOREIGN KEY ("tenant_id","application_id") REFERENCES "public"."mail_applications"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "mail_sort_rules_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE "mail_sort_rules" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "mail_sort_rules" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "mail_sort_rules" TO suzubase_runtime;
--> statement-breakpoint
CREATE INDEX "mail_sort_rules_application_idx" ON "mail_sort_rules" ("tenant_id","application_id","sort");
--> statement-breakpoint
CREATE TABLE "mail_signatures" (
  "tenant_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "account_id" uuid NOT NULL,
  "body" text DEFAULT '' NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "mail_signatures_pkey" PRIMARY KEY ("tenant_id","user_id","account_id"),
  CONSTRAINT "mail_signatures_account_fk" FOREIGN KEY ("tenant_id","account_id") REFERENCES "public"."mail_accounts"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "mail_signatures_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE "mail_signatures" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "mail_signatures" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "mail_signatures" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "mail_settings" (
  "tenant_id" uuid NOT NULL,
  "mail_notification_enabled" boolean DEFAULT true NOT NULL,
  "trash_retention_days" integer DEFAULT 30 NOT NULL,
  "storage_cap" integer DEFAULT 100000 NOT NULL,
  "address_book_app_id" uuid,
  "address_book_name_field_id" text,
  "address_book_email_field_id" text,
  "updated_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "mail_settings_pkey" PRIMARY KEY ("tenant_id"),
  CONSTRAINT "mail_settings_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade,
  CONSTRAINT "mail_settings_trash_retention_check" CHECK ("trash_retention_days" >= 0),
  CONSTRAINT "mail_settings_storage_cap_check" CHECK ("storage_cap" > 0)
);
--> statement-breakpoint
ALTER TABLE "mail_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "mail_settings" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "mail_settings" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "mail_application_grants" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "application_id" uuid NOT NULL,
  "subject_type" text NOT NULL,
  "subject_id" uuid NOT NULL,
  "level" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "mail_application_grants_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "mail_application_grants_application_fk" FOREIGN KEY ("tenant_id","application_id") REFERENCES "public"."mail_applications"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "mail_application_grants_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade,
  CONSTRAINT "mail_application_grants_subject_unique" UNIQUE ("tenant_id","application_id","subject_type","subject_id"),
  CONSTRAINT "mail_application_grants_subject_type_check" CHECK ("subject_type" IN ('user','group')),
  CONSTRAINT "mail_application_grants_level_check" CHECK ("level" >= 0 AND "level" <= 15)
);
--> statement-breakpoint
ALTER TABLE "mail_application_grants" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "mail_application_grants" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "mail_application_grants" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "mail_pull_logs" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "account_id" uuid NOT NULL,
  "kind" text NOT NULL,
  "uid" bigint,
  "size" bigint,
  "reason" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "mail_pull_logs_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "mail_pull_logs_account_fk" FOREIGN KEY ("tenant_id","account_id") REFERENCES "public"."mail_accounts"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "mail_pull_logs_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade,
  CONSTRAINT "mail_pull_logs_kind_check" CHECK ("kind" IN ('oversize','error','info'))
);
--> statement-breakpoint
ALTER TABLE "mail_pull_logs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "mail_pull_logs" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "mail_pull_logs" TO suzubase_runtime;
--> statement-breakpoint
CREATE INDEX "mail_pull_logs_account_idx" ON "mail_pull_logs" ("tenant_id","account_id","created_at" DESC);
--> statement-breakpoint
ALTER TABLE "mail_send_failures" ADD COLUMN "account_id" uuid;
--> statement-breakpoint
CREATE INDEX "mail_send_failures_account_idx" ON "mail_send_failures" ("tenant_id","account_id","attempted_at" DESC);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_source_type_check";
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_source_type_check"
  CHECK ("source_type" IN ('RECORD', 'SYSTEM', 'SPACE', 'PEOPLE', 'MAIL'));
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_record_source_check";
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_record_source_check" CHECK (
  (source_type = 'RECORD' AND app_id IS NOT NULL AND (record_id IS NOT NULL OR purpose = 'import'))
  OR (source_type IN ('SYSTEM', 'SPACE', 'PEOPLE', 'MAIL') AND app_id IS NULL AND record_id IS NULL AND event_id IS NULL)
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_dedup_check";
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_dedup_check" CHECK (
  ("source_type" = 'RECORD' AND "dedup_key" IS NULL)
  OR ("source_type" IN ('SYSTEM', 'SPACE', 'PEOPLE', 'MAIL') AND "source_event_id" IS NOT NULL AND "dedup_key" IS NOT NULL AND "event_type" IS NOT NULL)
);
