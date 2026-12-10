-- Batch2-A seg3 X-S1: client certificates (Secure Access).
--
-- Frozen architecture: separate human / machine ingress, admission on the
-- human ingress by "trusted IP OR valid client certificate", principal
-- classification; NO all-path mTLS. The platform never holds a tenant CA
-- private key: only the CA's public certificate (trust anchor) and the
-- public material of each user's device certificate are stored here.
-- Every fingerprint / serial / validity value is parsed from the submitted
-- certificate by the API, never typed in by an administrator.
--
-- Tenant Secure Access policy. mode 'off' = no admission gate;
-- 'ip_or_certificate' = a human-path request passes when its client IP is
-- inside trusted_cidrs OR it carries a verified device certificate of the
-- signed-in principal. max_certificates_per_user is the tenant-adjustable
-- per-user limit of valid certificates (default 5, system hard cap 20).
CREATE TABLE "tenant_secure_access_configs" (
  "tenant_id" uuid PRIMARY KEY NOT NULL,
  "mode" text DEFAULT 'off' NOT NULL,
  "trusted_cidrs" text[] DEFAULT '{}' NOT NULL,
  "max_certificates_per_user" integer DEFAULT 5 NOT NULL,
  "version" integer DEFAULT 0 NOT NULL,
  "updated_by" uuid,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "tenant_secure_access_configs_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "tenant_secure_access_configs_mode_check" CHECK ("mode" IN ('off','ip_or_certificate')),
  CONSTRAINT "tenant_secure_access_configs_limit_check" CHECK ("max_certificates_per_user" BETWEEN 1 AND 20)
);
--> statement-breakpoint
-- Tenant client-CA trust anchors (public certificate only). Two active
-- anchors may coexist (rotation overlap); revocation is a status change
-- that immediately invalidates every device certificate chained to it.
CREATE TABLE "tenant_client_ca_anchors" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "label" text NOT NULL,
  "certificate_pem" text NOT NULL,
  "fingerprint_sha256" text NOT NULL,
  "subject" text NOT NULL,
  "not_before" timestamp with time zone NOT NULL,
  "not_after" timestamp with time zone NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "revoked_at" timestamp with time zone,
  "revoked_by" uuid,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "tenant_client_ca_anchors_pk" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "tenant_client_ca_anchors_fingerprint_unique" UNIQUE ("tenant_id","fingerprint_sha256"),
  CONSTRAINT "tenant_client_ca_anchors_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "tenant_client_ca_anchors_status_check" CHECK ("status" IN ('active','revoked')),
  CONSTRAINT "tenant_client_ca_anchors_revoked_check" CHECK (("status" = 'revoked') = ("revoked_at" IS NOT NULL)),
  CONSTRAINT "tenant_client_ca_anchors_fingerprint_check" CHECK ("fingerprint_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
-- User device certificates (public material only). fingerprint_sha256 is
-- the lowercase hex SHA-256 of the DER certificate -- the exact form the
-- trusted proxy injects (docs/secure-access.md, Header contract).
-- expires_at is the effective expiry: the certificate's own notAfter,
-- capped at registration + validity days (default 365). Revocation is
-- authoritative and permanent (a revoked fingerprint cannot be
-- re-registered: the unique key covers revoked rows too).
CREATE TABLE "user_device_certificates" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL,
  "anchor_id" uuid NOT NULL,
  "device_label" text NOT NULL,
  "certificate_pem" text NOT NULL,
  "serial_number" text NOT NULL,
  "fingerprint_sha256" text NOT NULL,
  "subject" text NOT NULL,
  "not_before" timestamp with time zone NOT NULL,
  "not_after" timestamp with time zone NOT NULL,
  "issued_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "last_used_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "revoked_by" uuid,
  "revoke_reason" text,
  "created_by" uuid NOT NULL,
  CONSTRAINT "user_device_certificates_pk" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "user_device_certificates_fingerprint_unique" UNIQUE ("tenant_id","fingerprint_sha256"),
  CONSTRAINT "user_device_certificates_member_fk" FOREIGN KEY ("tenant_id","user_id")
    REFERENCES "public"."tenant_members"("tenant_id","user_id"),
  CONSTRAINT "user_device_certificates_anchor_fk" FOREIGN KEY ("tenant_id","anchor_id")
    REFERENCES "public"."tenant_client_ca_anchors"("tenant_id","id"),
  CONSTRAINT "user_device_certificates_fingerprint_check" CHECK ("fingerprint_sha256" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "user_device_certificates_serial_check" CHECK ("serial_number" ~ '^[0-9A-F]+$'),
  CONSTRAINT "user_device_certificates_expiry_check" CHECK ("expires_at" <= "not_after"),
  CONSTRAINT "user_device_certificates_revoke_check" CHECK (("revoked_at" IS NULL) = ("revoke_reason" IS NULL)),
  CONSTRAINT "user_device_certificates_reason_check" CHECK ("revoke_reason" IS NULL OR "revoke_reason" IN ('admin','member_disabled'))
);
--> statement-breakpoint
CREATE INDEX "user_device_certificates_user_idx" ON "user_device_certificates" ("tenant_id","user_id");
--> statement-breakpoint
ALTER TABLE tenant_secure_access_configs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON tenant_secure_access_configs TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON tenant_secure_access_configs TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE tenant_client_ca_anchors ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON tenant_client_ca_anchors TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (status, revoked_at, revoked_by) ON tenant_client_ca_anchors TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE user_device_certificates ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON user_device_certificates TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (last_used_at, revoked_at, revoked_by, revoke_reason) ON user_device_certificates TO suzubase_runtime;
