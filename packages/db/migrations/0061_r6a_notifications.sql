-- R6-1/R6-2: L8 notification merge identity + sources, L4 email preferences.
-- Merge identity (GPT pre-sign M-01): tenant + recipient + logical event
-- identity + notification purpose, enforced by a partial unique index so
-- concurrent deliveries merge atomically via INSERT ... ON CONFLICT.
ALTER TABLE "notifications" ADD COLUMN "merge_key" text;
--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "sources" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "purpose" text;
--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "priority" integer DEFAULT 2 NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_merge_key_idx" ON "notifications" ("tenant_id", "merge_key") WHERE "merge_key" IS NOT NULL;
--> statement-breakpoint
GRANT UPDATE (title, body, rule_key, sources, priority, payload) ON notifications TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "tenant_members" ADD COLUMN "notification_email_enabled" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
ALTER TABLE "tenant_members" ADD COLUMN "notification_email_scope" text DEFAULT 'all' NOT NULL;
--> statement-breakpoint
ALTER TABLE "tenant_members" ADD COLUMN "notification_email_format" text DEFAULT 'text' NOT NULL;
--> statement-breakpoint
ALTER TABLE "tenant_members" ADD CONSTRAINT "tenant_members_notification_email_scope_check" CHECK ("notification_email_scope" IN ('all','direct'));
--> statement-breakpoint
ALTER TABLE "tenant_members" ADD CONSTRAINT "tenant_members_notification_email_format_check" CHECK ("notification_email_format" IN ('text','html'));
--> statement-breakpoint
GRANT UPDATE (notification_email_enabled, notification_email_scope, notification_email_format) ON tenant_members TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "notification_email_disabled" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
GRANT UPDATE (notification_email_disabled) ON tenants TO suzubase_runtime;

--> statement-breakpoint
-- Import-completion notifications are app-scoped (one per finished job,
-- spanning many records): allow RECORD rows without a record link only
-- for purpose 'import'.
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_record_source_check";--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_record_source_check" CHECK (
  (source_type = 'RECORD' AND app_id IS NOT NULL AND (record_id IS NOT NULL OR purpose = 'import'))
  OR (source_type IN ('SYSTEM', 'SPACE') AND app_id IS NULL AND record_id IS NULL AND event_id IS NULL)
);
