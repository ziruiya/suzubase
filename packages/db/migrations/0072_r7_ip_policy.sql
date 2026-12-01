-- R7 security sub-gate A (T4): tenant IP restriction.
-- Per-tenant allowlist policy + rules, evaluated deny-before-business by
-- IpPolicyService with a strict fail-closed version probe.
CREATE TABLE "tenant_ip_policies" (
  "tenant_id" uuid PRIMARY KEY NOT NULL,
  "enabled" boolean DEFAULT false NOT NULL,
  "version" integer DEFAULT 0 NOT NULL,
  "updated_by" uuid,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "tenant_ip_policies_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action
);--> statement-breakpoint
CREATE TABLE "tenant_ip_rules" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "cidr" text NOT NULL,
  "note" text,
  "created_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "tenant_ip_rules_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
  CONSTRAINT "tenant_ip_rules_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action,
  CONSTRAINT "tenant_ip_rules_tenant_cidr_unique" UNIQUE("tenant_id","cidr")
);--> statement-breakpoint
ALTER TABLE tenant_ip_policies ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON tenant_ip_policies TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON tenant_ip_policies TO suzubase_runtime;--> statement-breakpoint
ALTER TABLE tenant_ip_rules ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON tenant_ip_rules TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON tenant_ip_rules TO suzubase_runtime;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "principal_type" text DEFAULT 'human' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_principal_type_check" CHECK ("principal_type" IN ('human','system'));--> statement-breakpoint
-- System principal per tenant: a users row with no login credentials and no
-- tenant_members row, so every session/token path rejects it (verify_login
-- joins credentials; SessionGuard requires a membership row). It exists so
-- system-side audit rows (e.g. the IP-policy recovery CLI) have a stable
-- actor id: 00000000-0000-0000-0000-0000000000a1 in every tenant.
INSERT INTO "users" ("tenant_id", "id", "email", "display_name", "principal_type")
SELECT "id", '00000000-0000-0000-0000-0000000000a1', 'system@invalid', 'System', 'system' FROM "tenants"
ON CONFLICT DO NOTHING;
