-- 0103: X-M1-S tenant-custom SMTP configuration.
--
-- One row per tenant that has touched its mail sending settings. The
-- mode selects the sending path: 'platform-relay' (the X-M1-P platform
-- relay; also the effective mode when no row exists) or 'tenant-smtp'
-- (the tenant's own SMTP server, aligned field-by-field with the
-- official system-mail matrix: sender address, host, port + encryption,
-- auth toggle, account name, password, test mail). The SMTP password
-- is never stored in plaintext: password_ciphertext carries the
-- AES-256-GCM ciphertext of the platform credential channel (the gcm1
-- format used for webhook secrets, see automation-webhook.ts).
CREATE TABLE "tenant_mail_configs" (
  "tenant_id" uuid NOT NULL,
  "mode" text DEFAULT 'platform-relay' NOT NULL,
  "from_address" text,
  "host" text,
  "port" integer,
  "encryption" text,
  "auth_enabled" boolean DEFAULT false NOT NULL,
  "auth_user" text,
  "password_ciphertext" text,
  "updated_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "tenant_mail_configs_pkey" PRIMARY KEY ("tenant_id"),
  CONSTRAINT "tenant_mail_configs_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "tenant_mail_configs_mode_check" CHECK ("mode" IN ('platform-relay', 'tenant-smtp')),
  CONSTRAINT "tenant_mail_configs_encryption_check" CHECK ("encryption" IS NULL OR "encryption" IN ('plain', 'ssl', 'starttls'))
);
--> statement-breakpoint
ALTER TABLE "tenant_mail_configs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "tenant_mail_configs" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "tenant_mail_configs" TO suzubase_runtime;
