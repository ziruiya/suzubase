-- J4 X-O1 mail sharing, transfer tables (brief
-- J4-CONSTRUCTION-BRIEF-20261213 section 3, migration 3 of 3):
-- transfer (mail -> record) configurations and their execution log.
-- A configuration carries up to two targets, each with its own field
-- mapping; automatic transfer conditions reuse the sort-rule
-- condition shape in up to two groups.
CREATE TABLE "mail_transfer_configs" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "application_id" uuid NOT NULL,
  "targets" jsonb NOT NULL,
  "conditions" jsonb,
  "owner_user_id" uuid NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "mail_transfer_configs_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "mail_transfer_configs_application_fk" FOREIGN KEY ("tenant_id","application_id") REFERENCES "public"."mail_applications"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "mail_transfer_configs_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE "mail_transfer_configs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "mail_transfer_configs" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "mail_transfer_configs" TO suzubase_runtime;
--> statement-breakpoint
CREATE INDEX "mail_transfer_configs_application_idx" ON "mail_transfer_configs" ("tenant_id","application_id");
--> statement-breakpoint
CREATE TABLE "mail_transfer_logs" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "config_id" uuid,
  "message_id" uuid NOT NULL,
  "target_app_id" uuid NOT NULL,
  "record_id" uuid,
  "status" text NOT NULL,
  "error" text,
  "kind" text DEFAULT 'manual' NOT NULL,
  "request" jsonb,
  "actor_user_id" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "mail_transfer_logs_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "mail_transfer_logs_config_fk" FOREIGN KEY ("tenant_id","config_id") REFERENCES "public"."mail_transfer_configs"("tenant_id","id") ON DELETE set null,
  CONSTRAINT "mail_transfer_logs_message_fk" FOREIGN KEY ("tenant_id","message_id") REFERENCES "public"."mail_messages"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "mail_transfer_logs_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade,
  CONSTRAINT "mail_transfer_logs_status_check" CHECK ("status" IN ('succeeded','failed')),
  CONSTRAINT "mail_transfer_logs_kind_check" CHECK ("kind" IN ('manual','auto'))
);
--> statement-breakpoint
ALTER TABLE "mail_transfer_logs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "mail_transfer_logs" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "mail_transfer_logs" TO suzubase_runtime;
--> statement-breakpoint
CREATE INDEX "mail_transfer_logs_message_idx" ON "mail_transfer_logs" ("tenant_id","message_id","created_at" DESC);
--> statement-breakpoint
CREATE INDEX "mail_transfer_logs_config_idx" ON "mail_transfer_logs" ("tenant_id","config_id","created_at" DESC);
