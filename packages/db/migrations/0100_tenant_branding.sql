-- 0100: B2-C item 1 (X-S4 tenant branding).
--
-- Tenant-uploaded logo / login background images (raster only: PNG, JPEG,
-- WebP; SVG is never accepted) plus the optional link target for the
-- tenant logo. Asset bytes live in file storage under a branding key;
-- this table is the metadata of record. Public (unauthenticated) reads go
-- through the API's global pool; tenant-scoped writes run under RLS.
CREATE TABLE "tenant_branding_assets" (
  "tenant_id" uuid NOT NULL,
  "kind" text NOT NULL,
  "storage_key" text NOT NULL,
  "content_type" text NOT NULL,
  "byte_size" integer NOT NULL,
  "width" integer NOT NULL,
  "height" integer NOT NULL,
  "sha256" text NOT NULL,
  "updated_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "tenant_branding_assets_pkey" PRIMARY KEY ("tenant_id","kind"),
  CONSTRAINT "tenant_branding_assets_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "tenant_branding_assets_updater_fk" FOREIGN KEY ("tenant_id","updated_by") REFERENCES "public"."tenant_members"("tenant_id","user_id"),
  CONSTRAINT "tenant_branding_assets_kind_check" CHECK ("kind" IN ('logo','background')),
  CONSTRAINT "tenant_branding_assets_type_check" CHECK ("content_type" IN ('image/png','image/jpeg','image/webp')),
  CONSTRAINT "tenant_branding_assets_size_check" CHECK ("byte_size" > 0),
  CONSTRAINT "tenant_branding_assets_sha_check" CHECK ("sha256" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "tenant_branding_assets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "tenant_branding_assets" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "tenant_branding_assets" TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "brand_logo_link_url" text;
--> statement-breakpoint
-- Pre-login branding reads have no tenant context, so (like
-- authentication.sample_site) they go through a SECURITY DEFINER
-- function that exposes only the branding surface of one tenant.
CREATE FUNCTION authentication.tenant_branding(p_tenant_id uuid)
RETURNS TABLE (tenant_name text, logo_link_url text, kind text, storage_key text, content_type text, byte_size integer, width integer, height integer, sha256 text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT t.name, t.brand_logo_link_url, a.kind, a.storage_key, a.content_type, a.byte_size, a.width, a.height, a.sha256
  FROM public.tenants t
  LEFT JOIN public.tenant_branding_assets a ON a.tenant_id = t.id
  WHERE t.id = p_tenant_id
  ORDER BY a.kind;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.tenant_branding(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.tenant_branding(uuid) TO suzubase_runtime;
--> statement-breakpoint
GRANT UPDATE (brand_logo_link_url) ON "tenants" TO suzubase_runtime;
