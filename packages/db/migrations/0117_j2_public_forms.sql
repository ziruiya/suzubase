-- J2 external public forms (ledger rulings U-J-05 + U-J2-01..07,
-- 2026-12-13; brief J2-CONSTRUCTION-BRIEF-20261213). Anonymous,
-- unauthenticated submissions land in a quarantine inbox
-- (public_form_submissions, status 'pending') and become records ONLY
-- through a reviewer holding the app 'create' grant, who imports via
-- RecordService (source 'import'). This is deliberately stricter than
-- the official kintone form, which stores submissions directly as
-- records (see docs/public-forms.md, differences section).
--
-- Layers: 0 = FeatureGate 'j2-public-forms' (registry, no schema);
-- 1/2 = public_form_tenant_settings (tenant switch + allowed apps);
-- 3 = public_forms.enabled + acceptance window / cap.
--
-- Token resolution: the public path knows only an unguessable token,
-- so the tenant is located through a SECURITY DEFINER function (the
-- sample_site / verify_*_token pattern), never by opening RLS.
--
-- files.uploaded_by re-point: anonymous uploads are owned by the
-- tenant's system principal, which is a users row
-- (principal_type='system') but NOT a tenant_members row, so the
-- standing FK to tenant_members can never hold for them. The FK is
-- re-pointed to users (tenant_id, id): every member is a user, so all
-- existing rows stay valid, and the system principal becomes a lawful
-- uploader identity (it is already the audit actor for system writes).
ALTER TABLE "files" DROP CONSTRAINT "files_tenant_id_uploaded_by_tenant_members_tenant_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_tenant_id_uploaded_by_users_tenant_id_id_fk" FOREIGN KEY ("tenant_id","uploaded_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE TABLE "public_form_tenant_settings" (
  "tenant_id" uuid PRIMARY KEY NOT NULL,
  "enabled" boolean DEFAULT false NOT NULL,
  "allowed_app_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "updated_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "public_form_tenant_settings_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE "public_form_tenant_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "public_form_tenant_settings" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "public_form_tenant_settings" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "public_forms" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "app_id" uuid NOT NULL,
  "name" text NOT NULL,
  "title" text DEFAULT '' NOT NULL,
  "description" text DEFAULT '' NOT NULL,
  "completion_message" text DEFAULT '' NOT NULL,
  "layout" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "public_token" text NOT NULL,
  "enabled" boolean DEFAULT false NOT NULL,
  "starts_at" timestamp with time zone,
  "ends_at" timestamp with time zone,
  "max_submissions" integer,
  "created_by" uuid,
  "updated_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "deleted_at" timestamp with time zone,
  CONSTRAINT "public_forms_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "public_forms_app_fk" FOREIGN KEY ("tenant_id","app_id") REFERENCES "public"."apps"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "public_forms_token_unique" UNIQUE ("public_token"),
  CONSTRAINT "public_forms_max_submissions_check" CHECK ("max_submissions" IS NULL OR "max_submissions" >= 0),
  CONSTRAINT "public_forms_window_check" CHECK ("starts_at" IS NULL OR "ends_at" IS NULL OR "starts_at" < "ends_at")
);
--> statement-breakpoint
ALTER TABLE "public_forms" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "public_forms" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "public_forms" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "public_form_submissions" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "form_id" uuid NOT NULL,
  "app_id" uuid NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "data" jsonb NOT NULL,
  "submitter_ip" text,
  "submitter_user_agent" text,
  "submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
  "reviewed_by" uuid,
  "reviewed_at" timestamp with time zone,
  "discard_reason" text,
  "imported_record_id" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "public_form_submissions_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "public_form_submissions_form_fk" FOREIGN KEY ("tenant_id","form_id") REFERENCES "public"."public_forms"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "public_form_submissions_app_fk" FOREIGN KEY ("tenant_id","app_id") REFERENCES "public"."apps"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "public_form_submissions_status_check" CHECK ("status" IN ('pending','imported','discarded','expired'))
);
--> statement-breakpoint
ALTER TABLE "public_form_submissions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "public_form_submissions" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "public_form_submissions" TO suzubase_runtime;
--> statement-breakpoint
CREATE INDEX "public_form_submissions_inbox_idx" ON "public_form_submissions" ("tenant_id","app_id","status","submitted_at" DESC,"id" DESC);
--> statement-breakpoint
CREATE INDEX "public_form_submissions_form_idx" ON "public_form_submissions" ("tenant_id","form_id","status");
--> statement-breakpoint
CREATE TABLE "public_form_file_bindings" (
  "tenant_id" uuid NOT NULL,
  "file_id" uuid NOT NULL,
  "app_id" uuid NOT NULL,
  "form_id" uuid NOT NULL,
  "submission_id" uuid,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "public_form_file_bindings_pkey" PRIMARY KEY ("tenant_id","file_id"),
  CONSTRAINT "public_form_file_bindings_file_fk" FOREIGN KEY ("tenant_id","app_id","file_id") REFERENCES "public"."files"("tenant_id","app_id","id") ON DELETE cascade,
  CONSTRAINT "public_form_file_bindings_form_fk" FOREIGN KEY ("tenant_id","form_id") REFERENCES "public"."public_forms"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "public_form_file_bindings_submission_fk" FOREIGN KEY ("tenant_id","submission_id") REFERENCES "public"."public_form_submissions"("tenant_id","id") ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE "public_form_file_bindings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "public_form_file_bindings" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "public_form_file_bindings" TO suzubase_runtime;
--> statement-breakpoint
CREATE FUNCTION authentication.resolve_public_form(token text)
RETURNS TABLE (tenant_id uuid, form_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT f.tenant_id, f.id
  FROM public.public_forms f
  WHERE f.public_token = token AND f.deleted_at IS NULL
  LIMIT 1;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.resolve_public_form(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.resolve_public_form(text) TO suzubase_runtime;
