-- 0098: B2-B segment 3 (X-S6 SCIM 2.0, Users only; contract ① / ②).
--
-- 1. Identity-provisioning connector permission (closure ③): only a tenant
--    administrator who also holds this explicit permission may issue,
--    rotate or revoke SCIM tokens. It is never implied by the administrator
--    role and never grantable through a directory or SCIM token.
ALTER TABLE "tenant_members" ADD COLUMN "can_manage_provisioning" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
GRANT UPDATE ("can_manage_provisioning") ON "tenant_members" TO suzubase_runtime;
--> statement-breakpoint
-- SCIM is the authority for the e-mail of the accounts it manages; the
-- dedicated e-mail change operation of TenantAdminService needs these.
GRANT UPDATE ("email") ON "users" TO suzubase_runtime;
--> statement-breakpoint
GRANT UPDATE ("email") ON "authentication"."login_credentials" TO suzubase_runtime;
--> statement-breakpoint
-- 2. SCIM connector: the identity of one provisioning client (e.g. one
--    Microsoft Entra enterprise application). Audit events name it.
CREATE TABLE "scim_connectors" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "name" text NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "disabled_at" timestamp with time zone,
  CONSTRAINT "scim_connectors_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "scim_connectors_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "scim_connectors_creator_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id"),
  CONSTRAINT "scim_connectors_name_check" CHECK (char_length("name") BETWEEN 1 AND 120)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "scim_connectors_name_uq" ON "scim_connectors" ("tenant_id", lower("name"));
--> statement-breakpoint
ALTER TABLE "scim_connectors" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "scim_connectors" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ("disabled_at") ON "scim_connectors" TO suzubase_runtime;
--> statement-breakpoint
-- 3. SCIM token (sbs1_): an independent credential family. Never a User API
--    directory token (sbd1_), an application token (sb1_), an OAuth token
--    (sbo1_) or SAML material: own table, own prefix, own verification
--    function, own route mapping in SessionGuard. Only the sha256 lookup
--    hash is stored; the secret is shown once. Every token expires
--    (expires_at NOT NULL); rotation keeps the previous token alive for an
--    overlap window by shortening its expiry -- the trigger below forbids
--    ever lengthening an expiry.
CREATE TABLE "authentication"."scim_tokens" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "connector_id" uuid NOT NULL,
  "issued_by" uuid NOT NULL,
  "secret_hash" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "last_used_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "revoked_at" timestamp with time zone,
  "rotated_from" uuid,
  CONSTRAINT "scim_tokens_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "scim_tokens_secret_hash_unique" UNIQUE ("secret_hash"),
  CONSTRAINT "scim_tokens_connector_fk" FOREIGN KEY ("tenant_id","connector_id") REFERENCES "public"."scim_connectors"("tenant_id","id"),
  CONSTRAINT "scim_tokens_issuer_fk" FOREIGN KEY ("tenant_id","issued_by") REFERENCES "public"."tenant_members"("tenant_id","user_id"),
  CONSTRAINT "scim_tokens_hash_check" CHECK ("secret_hash" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "authentication"."scim_tokens" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "authentication"."scim_tokens" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT ("tenant_id","id","connector_id","issued_by","expires_at","last_used_at","created_at","revoked_at","rotated_from"),
  INSERT, UPDATE ("revoked_at","expires_at") ON "authentication"."scim_tokens" TO suzubase_runtime;
--> statement-breakpoint
CREATE FUNCTION authentication.scim_token_expiry_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.expires_at > OLD.expires_at THEN
    RAISE EXCEPTION 'SCIM token expiry can only be shortened' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'SCIM token revocation is final' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER scim_tokens_expiry_guard BEFORE UPDATE ON "authentication"."scim_tokens"
  FOR EACH ROW EXECUTE FUNCTION authentication.scim_token_expiry_guard();
--> statement-breakpoint
-- Verification: a live, unexpired token of an enabled connector, issued by
-- an active human tenant administrator who still holds the provisioning
-- permission. Current DB state on every request (no cached conclusion);
-- last_used_at is stamped here (definer), so the runtime role never needs
-- UPDATE on it.
CREATE FUNCTION authentication.verify_scim_token(lookup_hash text)
RETURNS TABLE (tenant_id uuid, user_id uuid, id uuid, connector_id uuid, connector_name text)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE authentication.scim_tokens t SET last_used_at = clock_timestamp()
  FROM public.scim_connectors c, public.tenant_members m, public.users u
  WHERE t.secret_hash = lookup_hash AND t.revoked_at IS NULL AND t.expires_at > clock_timestamp()
    AND c.tenant_id = t.tenant_id AND c.id = t.connector_id AND c.disabled_at IS NULL
    AND m.tenant_id = t.tenant_id AND m.user_id = t.issued_by
    AND m.disabled_at IS NULL AND m.is_admin AND m.can_manage_provisioning AND m.member_kind = 'member'
    AND u.tenant_id = t.tenant_id AND u.id = t.issued_by AND u.principal_type <> 'system'
  RETURNING t.tenant_id, t.issued_by, t.id, t.connector_id, c.name
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.verify_scim_token(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.verify_scim_token(text) TO suzubase_runtime;
--> statement-breakpoint
-- 4. SCIM identity binding (closure ②, frozen §9-3). The SCIM resource id
--    is the member's immutable internal user id (service-provider assigned,
--    never client-set). externalId is unique per (tenant, connector): the
--    binding never relies on the mutable userName alone. user_name keeps
--    the client's spelling (SCIM userName is case-insensitive; uniqueness
--    is enforced on the lower-cased users.login_name). A member is bound to
--    at most one connector. DELETE deprovisions (deprovisioned_at): the
--    member is deactivated through the segment 1 chain, never removed, and
--    the resource answers 404 afterwards (RFC 7644 §3.6).
CREATE TABLE "scim_users" (
  "tenant_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "connector_id" uuid NOT NULL,
  "external_id" text,
  "user_name" text NOT NULL,
  "given_name" text,
  "family_name" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "deprovisioned_at" timestamp with time zone,
  CONSTRAINT "scim_users_pkey" PRIMARY KEY ("tenant_id","user_id"),
  CONSTRAINT "scim_users_member_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id"),
  CONSTRAINT "scim_users_connector_fk" FOREIGN KEY ("tenant_id","connector_id") REFERENCES "public"."scim_connectors"("tenant_id","id"),
  CONSTRAINT "scim_users_external_id_check" CHECK ("external_id" IS NULL OR char_length("external_id") BETWEEN 1 AND 256),
  CONSTRAINT "scim_users_user_name_check" CHECK (char_length("user_name") BETWEEN 1 AND 128),
  CONSTRAINT "scim_users_name_check" CHECK (coalesce(char_length("given_name"), 0) <= 64 AND coalesce(char_length("family_name"), 0) <= 64)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "scim_users_external_id_uq" ON "scim_users" ("tenant_id","connector_id","external_id")
  WHERE "external_id" IS NOT NULL AND "deprovisioned_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "scim_users_connector_idx" ON "scim_users" ("tenant_id","connector_id");
--> statement-breakpoint
ALTER TABLE "scim_users" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "scim_users" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ("external_id","user_name","given_name","family_name","updated_at","deprovisioned_at") ON "scim_users" TO suzubase_runtime;
--> statement-breakpoint
-- 5. Local sign-in enablement for externally managed accounts (closure ②).
--    SCIM-created members have no local password. When local sign-in is
--    needed, an administrator explicitly issues a one-time set-password
--    invitation (same pattern as guest invitations: random secret shown
--    once, sha256 hash stored, expiry, single pending invitation); the
--    member sets the password, the administrator never learns it.
CREATE TABLE "member_local_login_invitations" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL,
  "token_hash" text NOT NULL,
  "invited_by" uuid NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "accepted_at" timestamp with time zone,
  CONSTRAINT "member_local_login_invitations_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "member_local_login_invitations_hash_unique" UNIQUE ("token_hash"),
  CONSTRAINT "member_local_login_invitations_member_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id"),
  CONSTRAINT "member_local_login_invitations_inviter_fk" FOREIGN KEY ("tenant_id","invited_by") REFERENCES "public"."tenant_members"("tenant_id","user_id"),
  CONSTRAINT "member_local_login_invitations_status_check" CHECK ("status" IN ('pending','accepted','revoked','expired')),
  CONSTRAINT "member_local_login_invitations_hash_check" CHECK ("token_hash" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "member_local_login_invitations_pending_uq" ON "member_local_login_invitations" ("tenant_id","user_id") WHERE "status" = 'pending';
--> statement-breakpoint
ALTER TABLE "member_local_login_invitations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "member_local_login_invitations" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT ("tenant_id","id","user_id","invited_by","status","expires_at","created_at","accepted_at"),
  INSERT, UPDATE ("status","accepted_at") ON "member_local_login_invitations" TO suzubase_runtime;
--> statement-breakpoint
CREATE FUNCTION authentication.local_login_invitation_by_hash(lookup_hash text)
RETURNS TABLE (tenant_id uuid, id uuid, user_id uuid, status text, expires_at timestamptz, invited_by uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT i.tenant_id, i.id, i.user_id, i.status, i.expires_at, i.invited_by
  FROM public.member_local_login_invitations i WHERE i.token_hash = lookup_hash
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.local_login_invitation_by_hash(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.local_login_invitation_by_hash(text) TO suzubase_runtime;
