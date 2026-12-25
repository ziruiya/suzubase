-- 0135: CORE-B8 (U-02 / P-04) -- self-service password reset tokens.
--
-- Until this batch the only password-reset path was an administrator
-- setting a temporary password (tenant-admin resetPassword); the audit
-- (AUDIT-COMPLETION-GAPS-20261225 A group, U-02) requires the kintone-
-- equivalent self-service chain: request -> mailed token -> reset.
--
-- The table follows the member_local_login_invitations pattern (0098)
-- exactly: the secret is random, shown once (inside the mailed link),
-- and only its sha256 hash is stored (apiTokenHash). One live token per
-- member is enforced in the service by superseding prior pending rows
-- in the issuing transaction (no partial unique index: 'superseded' and
-- 'used' history rows are kept for auditability). Expiry is 30 minutes,
-- enforced in the service on both the lookup and the locked re-read.
--
-- Cross-tenant lookup by hash (the confirm endpoint has no session and
-- no tenant context yet) goes through the SECURITY DEFINER function
-- below, the same shape as authentication.local_login_invitation_by_hash:
-- the runtime role gets no direct cross-tenant SELECT path.
CREATE TABLE "password_reset_tokens" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL,
  "token_hash" text NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "used_at" timestamp with time zone,
  CONSTRAINT "password_reset_tokens_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "password_reset_tokens_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "password_reset_tokens_member_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id"),
  CONSTRAINT "password_reset_tokens_hash_unique" UNIQUE ("token_hash"),
  CONSTRAINT "password_reset_tokens_status_check" CHECK ("status" IN ('pending','used','superseded','expired')),
  CONSTRAINT "password_reset_tokens_hash_check" CHECK ("token_hash" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX "password_reset_tokens_user_idx" ON "password_reset_tokens" ("tenant_id","user_id","status");
--> statement-breakpoint
ALTER TABLE "password_reset_tokens" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "password_reset_tokens" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ("status","used_at") ON "password_reset_tokens" TO suzubase_runtime;
--> statement-breakpoint
CREATE FUNCTION authentication.password_reset_by_hash(lookup_hash text)
RETURNS TABLE (tenant_id uuid, id uuid, user_id uuid, status text, expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT t.tenant_id, t.id, t.user_id, t.status, t.expires_at
  FROM public.password_reset_tokens t WHERE t.token_hash = lookup_hash
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.password_reset_by_hash(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.password_reset_by_hash(text) TO suzubase_runtime;
