-- R7 security sub-gate B: tenant guests.
-- A guest is a tenant_members row with member_kind='guest', bound to spaces
-- through guest_memberships (never space_members, never groups). Identity is
-- resolved from this column on every request; JWT claims never override it.
ALTER TABLE "tenant_members" ADD COLUMN "member_kind" text DEFAULT 'member' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_members" ADD CONSTRAINT "tenant_members_member_kind_check" CHECK ("member_kind" IN ('member','guest'));--> statement-breakpoint
ALTER TABLE "tenant_members" ADD CONSTRAINT "tenant_members_guest_row_check" CHECK ("member_kind" <> 'guest' OR ("is_admin" = false AND "can_create_apps" = false AND "organization_id" IS NULL));--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.reject_guest_group_member() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.tenant_members
             WHERE tenant_id = NEW.tenant_id AND user_id = NEW.user_id AND member_kind = 'guest') THEN
    RAISE EXCEPTION 'guests cannot join groups' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER group_members_reject_guest
  BEFORE INSERT OR UPDATE ON public.group_members
  FOR EACH ROW EXECUTE FUNCTION public.reject_guest_group_member();--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.reject_guest_conversion_with_groups() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.member_kind = 'guest' AND OLD.member_kind <> 'guest'
     AND EXISTS (SELECT 1 FROM public.group_members
                 WHERE tenant_id = NEW.tenant_id AND user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'a member with group memberships cannot become a guest' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER tenant_members_reject_guest_with_groups
  BEFORE UPDATE OF member_kind ON public.tenant_members
  FOR EACH ROW EXECUTE FUNCTION public.reject_guest_conversion_with_groups();--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "guest_access" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE TABLE "guest_memberships" (
  "tenant_id" uuid NOT NULL,
  "space_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "invited_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "guest_memberships_tenant_id_space_id_user_id_pk" PRIMARY KEY("tenant_id","space_id","user_id"),
  CONSTRAINT "guest_memberships_status_check" CHECK ("status" IN ('active','revoked','left')),
  CONSTRAINT "guest_memberships_space_fk" FOREIGN KEY ("tenant_id","space_id") REFERENCES "public"."spaces"("tenant_id","id") ON DELETE no action ON UPDATE no action,
  CONSTRAINT "guest_memberships_member_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action,
  CONSTRAINT "guest_memberships_inviter_fk" FOREIGN KEY ("tenant_id","invited_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action
);--> statement-breakpoint
CREATE INDEX "guest_memberships_user_idx" ON "guest_memberships" ("tenant_id","user_id","status");--> statement-breakpoint
ALTER TABLE guest_memberships ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON guest_memberships TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON guest_memberships TO suzubase_runtime;--> statement-breakpoint
CREATE TABLE "guest_invitations" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "space_id" uuid NOT NULL,
  "email" text NOT NULL,
  "token_hash" text NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "invited_by" uuid NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "accepted_by_user_id" uuid,
  "accepted_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "guest_invitations_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
  CONSTRAINT "guest_invitations_status_check" CHECK ("status" IN ('pending','accepted','expired','revoked')),
  CONSTRAINT "guest_invitations_space_fk" FOREIGN KEY ("tenant_id","space_id") REFERENCES "public"."spaces"("tenant_id","id") ON DELETE no action ON UPDATE no action,
  CONSTRAINT "guest_invitations_inviter_fk" FOREIGN KEY ("tenant_id","invited_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action,
  CONSTRAINT "guest_invitations_acceptor_fk" FOREIGN KEY ("tenant_id","accepted_by_user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action
);--> statement-breakpoint
CREATE UNIQUE INDEX "guest_invitations_one_pending_idx" ON "guest_invitations" ("tenant_id","space_id",lower("email")) WHERE "status" = 'pending';--> statement-breakpoint
CREATE INDEX "guest_invitations_token_idx" ON "guest_invitations" ("token_hash");--> statement-breakpoint
ALTER TABLE guest_invitations ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON guest_invitations TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON guest_invitations TO suzubase_runtime;--> statement-breakpoint
CREATE TABLE "guest_file_bindings" (
  "tenant_id" uuid NOT NULL,
  "file_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "app_id" uuid NOT NULL,
  "field_id" uuid NOT NULL,
  "record_id" uuid,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "guest_file_bindings_tenant_id_file_id_pk" PRIMARY KEY("tenant_id","file_id"),
  CONSTRAINT "guest_file_bindings_file_fk" FOREIGN KEY ("tenant_id","app_id","file_id") REFERENCES "public"."files"("tenant_id","app_id","id") ON DELETE no action ON UPDATE no action,
  CONSTRAINT "guest_file_bindings_member_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action,
  CONSTRAINT "guest_file_bindings_app_fk" FOREIGN KEY ("tenant_id","app_id") REFERENCES "public"."apps"("tenant_id","id") ON DELETE no action ON UPDATE no action
);--> statement-breakpoint
ALTER TABLE guest_file_bindings ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON guest_file_bindings TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON guest_file_bindings TO suzubase_runtime;--> statement-breakpoint
-- Identity-kind lookup for pre-tenant-context paths (API-token guard):
-- the pooled runtime connection has no tenant setting, so this goes
-- through a SECURITY DEFINER helper like is_system_principal (0073).
CREATE OR REPLACE FUNCTION authentication.member_kind(lookup_tenant uuid, lookup_user uuid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT member_kind FROM public.tenant_members
  WHERE tenant_id = lookup_tenant AND user_id = lookup_user
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.member_kind(uuid, uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.member_kind(uuid, uuid) TO suzubase_runtime;--> statement-breakpoint
-- Public invitation lookup for the unauthenticated accept endpoint: the
-- token hash alone identifies the tenant, like the login helpers. Only
-- non-secret fields are exposed; the accept flow re-validates everything
-- inside the tenant transaction.
CREATE OR REPLACE FUNCTION authentication.guest_invitation_by_hash(lookup_hash text)
RETURNS TABLE (tenant_id uuid, id uuid, space_id uuid, email text, status text,
               expires_at timestamptz, invited_by uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = public, authentication AS $$
  SELECT tenant_id, id, space_id, email, status, expires_at, invited_by
  FROM public.guest_invitations WHERE token_hash = lookup_hash
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.guest_invitation_by_hash(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.guest_invitation_by_hash(text) TO suzubase_runtime;
