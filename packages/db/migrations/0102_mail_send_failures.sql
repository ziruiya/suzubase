-- 0102: B2-C item 3 (X-M1-P send failure history).
--
-- One row per failed platform-relay send attempt of a notification
-- email: recipient, attempt time, the sending server (SMTP host) and
-- the error. The tenant-facing history view reads the last 10 rows of
-- the last month; older rows simply fall out of the view.
CREATE TABLE "mail_send_failures" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "notification_id" uuid,
  "recipient" text NOT NULL,
  "attempted_at" timestamp with time zone DEFAULT now() NOT NULL,
  "server" text NOT NULL,
  "error" text NOT NULL,
  CONSTRAINT "mail_send_failures_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "mail_send_failures_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id")
);
--> statement-breakpoint
CREATE INDEX "mail_send_failures_recent_idx" ON "mail_send_failures" ("tenant_id","attempted_at");
--> statement-breakpoint
ALTER TABLE "mail_send_failures" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "mail_send_failures" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT ON "mail_send_failures" TO suzubase_runtime;
