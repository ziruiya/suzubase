-- B2-G N2-F1 (plan C): tenant-scoped global-search read-only token family
-- (sbg1_). Independent credential family (never sb1_ / sbd1_ / sbs1_ /
-- sbo1_ / sba1_): own table in the authentication schema, own definer
-- verification function, closed route mapping in SessionGuard
-- (@SearchTokenEndpoint handlers only). The token's only power is the
-- tenant-wide global search read (GET /search/global); what it can see is
-- re-derived per request from the issuing member's CURRENT ACL, so apps
-- excluded at the index layer (N1-20 searchExcluded) and apps the issuer
-- may not view never enter its results.
CREATE TABLE "authentication"."search_tokens" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "issued_by" uuid NOT NULL,
  "label" text NOT NULL,
  "secret_hash" text NOT NULL,
  "last_used_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "revoked_at" timestamp with time zone,
  CONSTRAINT "search_tokens_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "search_tokens_secret_hash_unique" UNIQUE ("secret_hash"),
  CONSTRAINT "search_tokens_issuer_fk" FOREIGN KEY ("tenant_id","issued_by") REFERENCES "public"."tenant_members"("tenant_id","user_id"),
  CONSTRAINT "search_tokens_hash_check" CHECK ("secret_hash" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "search_tokens_label_check" CHECK (char_length("label") BETWEEN 1 AND 120)
);
--> statement-breakpoint
ALTER TABLE "authentication"."search_tokens" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "authentication"."search_tokens" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT ("tenant_id","id","issued_by","label","last_used_at","created_at","revoked_at"),
  INSERT, UPDATE ("revoked_at") ON "authentication"."search_tokens" TO suzubase_runtime;
--> statement-breakpoint
-- Verification: a live token (unrevoked; this family carries no expiry)
-- whose issuing member is still an active human tenant member. Unlike the
-- SIEM family, ongoing administrator status is NOT required: the token
-- confers no standing privilege of its own — every search request
-- re-derives visibility from the issuer's current ACL inside
-- GlobalSearchService, so a demoted or de-privileged issuer's token
-- automatically sees less, and a disabled / guest / system issuer fails
-- here outright. Current DB state on every request (no cached
-- conclusion); last_used_at is stamped here (definer), so the runtime
-- role never needs UPDATE on it.
CREATE FUNCTION authentication.verify_search_token(lookup_hash text)
RETURNS TABLE (tenant_id uuid, user_id uuid, id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE authentication.search_tokens t SET last_used_at = clock_timestamp()
  FROM public.tenant_members m, public.users u
  WHERE t.secret_hash = lookup_hash AND t.revoked_at IS NULL
    AND m.tenant_id = t.tenant_id AND m.user_id = t.issued_by
    AND m.disabled_at IS NULL AND m.member_kind = 'member'
    AND u.tenant_id = t.tenant_id AND u.id = t.issued_by AND u.principal_type = 'human'
  RETURNING t.tenant_id, t.issued_by, t.id
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.verify_search_token(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.verify_search_token(text) TO suzubase_runtime;
