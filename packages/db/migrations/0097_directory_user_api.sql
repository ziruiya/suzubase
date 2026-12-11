-- 0097: B2-B segment 2 (X-S5 User API, contract ②) -- directory API on the
-- existing TenantAdminService write channel.
--
-- 1. External codes (closure ①): organizations and member groups gain a
--    tenant-unique external code. Internal references stay on the immutable
--    UUID axis; the code is a locator only. users.login_name already is the
--    user code (unique per tenant). Code changes go through a dedicated
--    operation (expected-code check under the tenant administration lock +
--    unique constraint backstop + audit); the runtime role gets the column
--    privileges that operation needs.
ALTER TABLE "organizations" ADD COLUMN "code" text;
--> statement-breakpoint
UPDATE "organizations" SET "code" = "id"::text WHERE "code" IS NULL;
--> statement-breakpoint
ALTER TABLE "organizations" ALTER COLUMN "code" SET NOT NULL;
--> statement-breakpoint
-- Rows created without an explicit code (legacy writers, raw fixtures) get a
-- unique opaque code; the dedicated change-code operation renames it.
ALTER TABLE "organizations" ALTER COLUMN "code" SET DEFAULT (gen_random_uuid())::text;
--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_tenant_code_unique" UNIQUE ("tenant_id","code");
--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_code_check"
  CHECK (char_length("code") BETWEEN 1 AND 100 AND "code" !~ '[[:cntrl:]]' AND "code" = btrim("code"));
--> statement-breakpoint
ALTER TABLE "member_groups" ADD COLUMN "code" text;
--> statement-breakpoint
UPDATE "member_groups" SET "code" = "id"::text WHERE "code" IS NULL;
--> statement-breakpoint
ALTER TABLE "member_groups" ALTER COLUMN "code" SET NOT NULL;
--> statement-breakpoint
-- Rows created without an explicit code (legacy writers, raw fixtures) get a
-- unique opaque code; the dedicated change-code operation renames it.
ALTER TABLE "member_groups" ALTER COLUMN "code" SET DEFAULT (gen_random_uuid())::text;
--> statement-breakpoint
ALTER TABLE "member_groups" ADD CONSTRAINT "member_groups_tenant_code_unique" UNIQUE ("tenant_id","code");
--> statement-breakpoint
ALTER TABLE "member_groups" ADD CONSTRAINT "member_groups_code_check"
  CHECK (char_length("code") BETWEEN 1 AND 100 AND "code" !~ '[[:cntrl:]]' AND "code" = btrim("code"));
--> statement-breakpoint
GRANT UPDATE ("login_name") ON "users" TO suzubase_runtime;
--> statement-breakpoint
-- Service-use capability flag written by the directory "services" operation.
-- is_admin deliberately stays without an UPDATE grant: administrator
-- elevation is not part of ordinary user management (closure ④).
GRANT UPDATE ("can_create_apps") ON "tenant_members" TO suzubase_runtime;
--> statement-breakpoint
-- 2. Directory management credential (closure ④): an independent credential
--    type (prefix sbd1_) on the shared credential infrastructure (the
--    authentication schema, the sha256 lookup hash of api tokens, the single
--    SessionGuard merge point, the member deactivation revocation point).
--    It is never an application API token: different table, different
--    prefix, its own verification function, and scopes that are fixed at
--    issuance (the runtime role cannot UPDATE them).
CREATE TABLE "authentication"."directory_tokens" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "issued_by" uuid NOT NULL,
  "label" text NOT NULL,
  "secret_hash" text NOT NULL,
  "scopes" jsonb NOT NULL,
  "expires_at" timestamp with time zone,
  "last_used_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "revoked_at" timestamp with time zone,
  CONSTRAINT "directory_tokens_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "directory_tokens_secret_hash_unique" UNIQUE ("secret_hash"),
  CONSTRAINT "directory_tokens_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "directory_tokens_issuer_fk" FOREIGN KEY ("tenant_id","issued_by") REFERENCES "public"."tenant_members"("tenant_id","user_id"),
  CONSTRAINT "directory_tokens_label_check" CHECK (char_length("label") BETWEEN 1 AND 120),
  CONSTRAINT "directory_tokens_scopes_check" CHECK (
    jsonb_typeof("scopes") = 'array' AND jsonb_array_length("scopes") >= 1
    AND "scopes" <@ '["directory.users.read","directory.users.write","directory.organizations.read","directory.organizations.write","directory.groups.read","directory.groups.write","directory.csv.import","directory.csv.export"]'::jsonb)
);
--> statement-breakpoint
ALTER TABLE "authentication"."directory_tokens" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "authentication"."directory_tokens" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT ("tenant_id","id","issued_by","label","scopes","expires_at","last_used_at","created_at","revoked_at"),
  INSERT, UPDATE ("revoked_at") ON "authentication"."directory_tokens" TO suzubase_runtime;
--> statement-breakpoint
-- Verification: only live tokens of an active, non-guest, human tenant
-- administrator. Losing the administrator role or access kills the token
-- on the next request (no cached conclusion). last_used_at is stamped here
-- (definer), so the runtime role never needs UPDATE on it.
CREATE FUNCTION authentication.verify_directory_token(lookup_hash text)
RETURNS TABLE (tenant_id uuid, user_id uuid, id uuid, scopes jsonb)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE authentication.directory_tokens d SET last_used_at = clock_timestamp()
  FROM public.tenant_members m, public.users u
  WHERE d.secret_hash = lookup_hash AND d.revoked_at IS NULL
    AND (d.expires_at IS NULL OR d.expires_at > clock_timestamp())
    AND m.tenant_id = d.tenant_id AND m.user_id = d.issued_by
    AND m.disabled_at IS NULL AND m.is_admin AND m.member_kind = 'member'
    AND u.tenant_id = d.tenant_id AND u.id = d.issued_by AND u.principal_type <> 'system'
  RETURNING d.tenant_id, d.issued_by, d.id, d.scopes
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.verify_directory_token(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.verify_directory_token(text) TO suzubase_runtime;
--> statement-breakpoint
-- 3. Directory CSV jobs (closure ③): preflight result, impact preview and
--    row-level errors bound to the sha256 of the submitted content. Raw CSV
--    content (it may carry passwords) is never stored: execution requires
--    the same content again and re-validates against current data.
CREATE TABLE "directory_csv_jobs" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "target" text NOT NULL,
  "request_key" text,
  "content_sha256" text NOT NULL,
  "status" text DEFAULT 'previewed' NOT NULL,
  "mode" text,
  "impact_digest" text NOT NULL,
  "preview" jsonb NOT NULL,
  "errors" jsonb NOT NULL,
  "result" jsonb,
  "created_by" uuid NOT NULL,
  "executed_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "executed_at" timestamp with time zone,
  CONSTRAINT "directory_csv_jobs_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "directory_csv_jobs_creator_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id"),
  CONSTRAINT "directory_csv_jobs_target_check" CHECK ("target" IN ('users','organizations','groups','user_organizations','user_groups','user_services')),
  CONSTRAINT "directory_csv_jobs_status_check" CHECK ("status" IN ('previewed','completed','completed_with_errors','failed')),
  CONSTRAINT "directory_csv_jobs_mode_check" CHECK ("mode" IS NULL OR "mode" IN ('atomic','partial')),
  CONSTRAINT "directory_csv_jobs_sha_check" CHECK ("content_sha256" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "directory_csv_jobs_executed_check" CHECK (("status" = 'previewed') = ("executed_at" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "directory_csv_jobs_request_key_uq" ON "directory_csv_jobs" ("tenant_id","request_key") WHERE "request_key" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "directory_csv_jobs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "directory_csv_jobs" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "directory_csv_jobs" TO suzubase_runtime;
