-- R7-J T7: OAuth 2.0 authorization server (authorization code + PKCE).
-- Five tenant tables with RLS, plus narrow SECURITY DEFINER resolvers the
-- session guard and the public token endpoints use before a tenant
-- context exists (mirrors authentication.verify_api_token).
CREATE TABLE "oauth_clients" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "client_id" text NOT NULL,
  "name" text NOT NULL,
  "client_type" text NOT NULL,
  "secret_hash" text,
  "redirect_uris" jsonb NOT NULL,
  "allowed_scopes" jsonb NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "oauth_clients_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
  CONSTRAINT "oauth_clients_tenant_client_unique" UNIQUE("tenant_id","client_id"),
  CONSTRAINT "oauth_clients_type_check" CHECK ("client_type" IN ('public','confidential')),
  CONSTRAINT "oauth_clients_secret_check" CHECK (("client_type" = 'confidential') = ("secret_hash" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "oauth_grants" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL,
  "client_row_id" uuid NOT NULL,
  "scopes" jsonb NOT NULL,
  "app_ids" jsonb NOT NULL,
  "session_version_at_issue" integer NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "revoked_at" timestamp with time zone,
  CONSTRAINT "oauth_grants_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
  CONSTRAINT "oauth_grants_status_check" CHECK ("status" IN ('active','revoked'))
);
--> statement-breakpoint
CREATE TABLE "oauth_authorization_codes" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "code_hash" text NOT NULL,
  "grant_id" uuid NOT NULL,
  "redirect_uri" text NOT NULL,
  "pkce_challenge" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "oauth_authorization_codes_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
  CONSTRAINT "oauth_authorization_codes_hash_unique" UNIQUE("code_hash")
);
--> statement-breakpoint
CREATE TABLE "oauth_tokens" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "family_id" uuid NOT NULL,
  "grant_id" uuid NOT NULL,
  "code_id" uuid,
  "kind" text NOT NULL,
  "token_hash" text NOT NULL,
  "scopes" jsonb NOT NULL,
  "app_ids" jsonb NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "oauth_tokens_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
  CONSTRAINT "oauth_tokens_hash_unique" UNIQUE("token_hash"),
  CONSTRAINT "oauth_tokens_kind_check" CHECK ("kind" IN ('access','refresh'))
);
--> statement-breakpoint
CREATE TABLE "oauth_consent_transactions" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL,
  "session_version" integer NOT NULL,
  "client_row_id" uuid NOT NULL,
  "redirect_uri" text NOT NULL,
  "scopes" jsonb NOT NULL,
  "app_ids" jsonb NOT NULL,
  "code_challenge" text NOT NULL,
  "state" text,
  "csrf_hash" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "decided_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "oauth_consent_transactions_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD CONSTRAINT "oauth_clients_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD CONSTRAINT "oauth_clients_tenant_id_created_by_tenant_members_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD CONSTRAINT "oauth_grants_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD CONSTRAINT "oauth_grants_tenant_id_user_id_tenant_members_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD CONSTRAINT "oauth_grants_tenant_id_client_row_id_oauth_clients_fk" FOREIGN KEY ("tenant_id","client_row_id") REFERENCES "public"."oauth_clients"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oauth_authorization_codes" ADD CONSTRAINT "oauth_codes_tenant_id_grant_id_oauth_grants_fk" FOREIGN KEY ("tenant_id","grant_id") REFERENCES "public"."oauth_grants"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oauth_tokens" ADD CONSTRAINT "oauth_tokens_tenant_id_grant_id_oauth_grants_fk" FOREIGN KEY ("tenant_id","grant_id") REFERENCES "public"."oauth_grants"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oauth_consent_transactions" ADD CONSTRAINT "oauth_consent_tenant_id_client_row_id_oauth_clients_fk" FOREIGN KEY ("tenant_id","client_row_id") REFERENCES "public"."oauth_clients"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oauth_clients" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "oauth_clients" TO suzubase_runtime USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "oauth_grants" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "oauth_grants" TO suzubase_runtime USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "oauth_authorization_codes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "oauth_authorization_codes" TO suzubase_runtime USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "oauth_tokens" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "oauth_tokens" TO suzubase_runtime USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "oauth_consent_transactions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "oauth_consent_transactions" TO suzubase_runtime USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "oauth_clients" TO suzubase_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "oauth_grants" TO suzubase_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "oauth_authorization_codes" TO suzubase_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "oauth_tokens" TO suzubase_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "oauth_consent_transactions" TO suzubase_runtime;
--> statement-breakpoint
CREATE FUNCTION authentication.verify_oauth_token(lookup_hash text)
RETURNS TABLE (tenant_id uuid, user_id uuid, token_id uuid, grant_id uuid, client_row_id uuid, kind text, expires_at timestamp with time zone, consumed_at timestamp with time zone, revoked_at timestamp with time zone)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT t.tenant_id, g.user_id, t.id, t.grant_id, g.client_row_id, t.kind, t.expires_at, t.consumed_at, t.revoked_at
  FROM public.oauth_tokens t
  JOIN public.oauth_grants g ON g.tenant_id = t.tenant_id AND g.id = t.grant_id
  WHERE t.token_hash = lookup_hash
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.verify_oauth_token(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.verify_oauth_token(text) TO suzubase_runtime;
--> statement-breakpoint
CREATE FUNCTION authentication.verify_oauth_client(lookup_client_id text, lookup_secret_hash text)
RETURNS TABLE (tenant_id uuid, client_row_id uuid, client_type text, enabled boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.tenant_id, c.id, c.client_type, c.enabled
  FROM public.oauth_clients c
  WHERE c.client_id = lookup_client_id
    AND (c.client_type = 'public' OR c.secret_hash = lookup_secret_hash)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.verify_oauth_client(text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.verify_oauth_client(text, text) TO suzubase_runtime;
--> statement-breakpoint
CREATE FUNCTION authentication.find_oauth_client(lookup_client_id text)
RETURNS TABLE (tenant_id uuid, client_row_id uuid, client_type text, enabled boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.tenant_id, c.id, c.client_type, c.enabled
  FROM public.oauth_clients c
  WHERE c.client_id = lookup_client_id
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.find_oauth_client(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.find_oauth_client(text) TO suzubase_runtime;
--> statement-breakpoint
CREATE FUNCTION authentication.oauth_code_context(lookup_hash text)
RETURNS TABLE (tenant_id uuid, code_id uuid, grant_id uuid, client_row_id uuid, user_id uuid, redirect_uri text, pkce_challenge text, expires_at timestamp with time zone, consumed_at timestamp with time zone)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.tenant_id, c.id, c.grant_id, g.client_row_id, g.user_id, c.redirect_uri, c.pkce_challenge, c.expires_at, c.consumed_at
  FROM public.oauth_authorization_codes c
  JOIN public.oauth_grants g ON g.tenant_id = c.tenant_id AND g.id = c.grant_id
  WHERE c.code_hash = lookup_hash
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.oauth_code_context(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.oauth_code_context(text) TO suzubase_runtime;
