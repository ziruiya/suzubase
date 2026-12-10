-- Batch2-A seg2 W3: SAML 2.0 SSO (single IdP per tenant, SP-initiated,
-- existing-user mapping only; no LDAP, no multiple IdPs, no JIT
-- provisioning). Protocol processing (AuthnRequest generation, XML
-- parsing, signature verification) is done by @node-saml/node-saml; these
-- tables hold only tenant configuration and the server-side state the
-- protocol needs (request IDs for InResponseTo, RelayState binding, the
-- one-time handoff from ACS to the SPA).
--
-- Tenant SAML configuration. The SP Entity ID / ACS URL are derived from
-- public_base_url (or the platform SUZUBASE_PUBLIC_BASE_URL setting),
-- never from the client Host header.
CREATE TABLE "tenant_saml_configs" (
  "tenant_id" uuid PRIMARY KEY NOT NULL,
  "enabled" boolean DEFAULT false NOT NULL,
  "idp_entity_id" text,
  "idp_sso_url" text,
  "name_id_format" text DEFAULT 'emailAddress' NOT NULL,
  "enforce_saml_only" boolean DEFAULT false NOT NULL,
  "public_base_url" text,
  "post_logout_redirect_url" text,
  "break_glass_allowed_cidrs" text[] DEFAULT '{}' NOT NULL,
  "security_contact_user_id" uuid,
  "version" integer DEFAULT 0 NOT NULL,
  "updated_by" uuid,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "tenant_saml_configs_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "tenant_saml_configs_contact_fk" FOREIGN KEY ("tenant_id","security_contact_user_id")
    REFERENCES "public"."tenant_members"("tenant_id","user_id"),
  CONSTRAINT "tenant_saml_configs_name_id_format_check" CHECK ("name_id_format" IN ('emailAddress','persistent','unspecified')),
  CONSTRAINT "tenant_saml_configs_enabled_check" CHECK (NOT "enabled" OR ("idp_entity_id" IS NOT NULL AND "idp_sso_url" IS NOT NULL)),
  CONSTRAINT "tenant_saml_configs_enforce_check" CHECK (NOT "enforce_saml_only" OR "enabled")
);
--> statement-breakpoint
-- IdP signing certificate, two slots (current + rotation). Each slot keeps
-- the public certificate, its validity window and SHA-256 fingerprint
-- (both parsed from the certificate, never typed in), the activation
-- time and a revocation bit. A certificate verifies signatures only while
-- activated, inside its validity window and not revoked.
CREATE TABLE "tenant_saml_idp_certificates" (
  "tenant_id" uuid NOT NULL,
  "slot" text NOT NULL,
  "certificate_pem" text NOT NULL,
  "fingerprint_sha256" text NOT NULL,
  "not_before" timestamp with time zone NOT NULL,
  "not_after" timestamp with time zone NOT NULL,
  "activated_at" timestamp with time zone NOT NULL,
  "revoked_at" timestamp with time zone,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "tenant_saml_idp_certificates_pk" PRIMARY KEY ("tenant_id","slot"),
  CONSTRAINT "tenant_saml_idp_certificates_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "tenant_saml_idp_certificates_slot_check" CHECK ("slot" IN ('current','next')),
  CONSTRAINT "tenant_saml_idp_certificates_fingerprint_check" CHECK ("fingerprint_sha256" ~ '^[0-9A-F]{2}(:[0-9A-F]{2}){31}$')
);
--> statement-breakpoint
-- Outstanding AuthnRequests. request_id answers InResponseTo and is
-- consumed exactly once; relay_state_hash binds the RelayState the SP
-- issued to that request (tampering = no row); browser_binding_hash binds
-- it to the initiating browser (sha256 of the HttpOnly cookie nonce set at
-- login and required at ACS -- login CSRF defence).
CREATE TABLE "saml_authn_requests" (
  "tenant_id" uuid NOT NULL,
  "request_id" text NOT NULL,
  "relay_state_hash" text NOT NULL,
  "browser_binding_hash" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone,
  CONSTRAINT "saml_authn_requests_pk" PRIMARY KEY ("tenant_id","request_id"),
  CONSTRAINT "saml_authn_requests_relay_unique" UNIQUE ("tenant_id","relay_state_hash"),
  CONSTRAINT "saml_authn_requests_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id")
);
--> statement-breakpoint
-- One-time ACS -> SPA handoff. ACS never returns a session: it stores a
-- hashed short-lived code, and the SPA exchanges it (plus the local TOTP
-- factor for TOTP-protected administrators) for the session.
CREATE TABLE "saml_login_handoffs" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "code_hash" text NOT NULL,
  "user_id" uuid NOT NULL,
  "session_version" integer NOT NULL,
  "factor_failures" integer DEFAULT 0 NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "saml_login_handoffs_pk" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "saml_login_handoffs_code_unique" UNIQUE ("code_hash"),
  CONSTRAINT "saml_login_handoffs_member_fk" FOREIGN KEY ("tenant_id","user_id")
    REFERENCES "public"."tenant_members"("tenant_id","user_id")
);
--> statement-breakpoint
-- persistent NameID <-> immutable internal user_id. Registered by a
-- tenant administrator; a persistent NameID with no row never logs in
-- (no fuzzy merge, no auto-provisioning).
CREATE TABLE "saml_identity_links" (
  "tenant_id" uuid NOT NULL,
  "idp_entity_id" text NOT NULL,
  "name_id" text NOT NULL,
  "user_id" uuid NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "saml_identity_links_pk" PRIMARY KEY ("tenant_id","idp_entity_id","name_id"),
  CONSTRAINT "saml_identity_links_user_unique" UNIQUE ("tenant_id","idp_entity_id","user_id"),
  CONSTRAINT "saml_identity_links_member_fk" FOREIGN KEY ("tenant_id","user_id")
    REFERENCES "public"."tenant_members"("tenant_id","user_id")
);
--> statement-breakpoint
-- Break-glass emergency administrator (member-level marker). Only a
-- regular (non-guest) administrator can carry it.
ALTER TABLE "tenant_members" ADD COLUMN "break_glass" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "tenant_members" ADD CONSTRAINT "tenant_members_break_glass_check"
  CHECK (NOT "break_glass" OR ("is_admin" AND "member_kind" = 'member'));
--> statement-breakpoint
GRANT UPDATE (break_glass) ON tenant_members TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE tenant_saml_configs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON tenant_saml_configs TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON tenant_saml_configs TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE tenant_saml_idp_certificates ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON tenant_saml_idp_certificates TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON tenant_saml_idp_certificates TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE saml_authn_requests ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON saml_authn_requests TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE, UPDATE (consumed_at) ON saml_authn_requests TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE saml_login_handoffs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON saml_login_handoffs TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE, UPDATE (consumed_at, factor_failures) ON saml_login_handoffs TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE saml_identity_links ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON saml_identity_links TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON saml_identity_links TO suzubase_runtime;
