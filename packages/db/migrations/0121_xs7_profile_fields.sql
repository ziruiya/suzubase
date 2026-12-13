-- X-S7 user profile custom fields (frozen basis: BATCH2-DOCS-FREEZE s3
-- X-S7 + ledger rulings 2026-12-13 closing U-08 on
-- XS7-U08-EVIDENCE-20261213). Tenants define custom profile items for
-- their members; values live per member and are read through visibility
-- rules.
--
-- Types: the official kintone set is exactly two -- SINGLE_LINE_TEXT
-- and USER_SELECT (cybozu.dev getCustomFields type domain, exhaustive).
-- NUMBER and DATE are SuzuBase extensions beyond the official set and
-- are documented as such (docs/profile-fields.md), never claimed as
-- official alignment.
-- visibility: PUBLIC / PRIVATE (official two-value domain). A PRIVATE
-- value is readable only by the member themself and tenant
-- administrators (the common-administrator position).
-- user_editable: per-field switch for member self-editing (official
-- per-item two-value setting).
-- Type immutability: a field type can never change after creation.
-- The official cloud text for this rule was never located (U-08
-- sub-point, 12 search formulas on record), so this is a SuzuBase
-- house rule, enforced in the service layer and documented as ours.
-- Deletion is archive-only: values are preserved, references are
-- listed before archiving, and archiving with live values is blocked
-- unless the administrator explicitly confirms.
-- Internal references use the immutable field id; the tenant-unique
-- code is the external/adapter key (official APIs key by code).
CREATE TABLE "user_profile_fields" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "code" text NOT NULL,
  "name" text NOT NULL,
  "field_type" text NOT NULL,
  "visibility" text DEFAULT 'PUBLIC' NOT NULL,
  "user_editable" boolean DEFAULT true NOT NULL,
  "workflow_assignee" boolean DEFAULT false NOT NULL,
  "display_order" integer NOT NULL,
  "archived_at" timestamp with time zone,
  "archived_by" uuid,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_by" uuid NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "user_profile_fields_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
  CONSTRAINT "user_profile_fields_tenant_code_unique" UNIQUE("tenant_id","code"),
  CONSTRAINT "user_profile_fields_type_check" CHECK ("field_type" IN ('SINGLE_LINE_TEXT','NUMBER','DATE','USER_SELECT')),
  CONSTRAINT "user_profile_fields_visibility_check" CHECK ("visibility" IN ('PUBLIC','PRIVATE')),
  CONSTRAINT "user_profile_fields_assignee_check" CHECK (NOT "workflow_assignee" OR "field_type" = 'USER_SELECT')
);
--> statement-breakpoint
ALTER TABLE "user_profile_fields" ADD CONSTRAINT "user_profile_fields_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "user_profile_fields" ADD CONSTRAINT "user_profile_fields_created_by_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "user_profile_fields" ADD CONSTRAINT "user_profile_fields_updated_by_fk" FOREIGN KEY ("tenant_id","updated_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "user_profile_fields" ADD CONSTRAINT "user_profile_fields_archived_by_fk" FOREIGN KEY ("tenant_id","archived_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "user_profile_fields" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "user_profile_fields" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "user_profile_fields" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "user_profile_values" (
  "tenant_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "field_id" uuid NOT NULL,
  "value_text" text,
  "value_number" numeric,
  "value_date" date,
  "value_user_id" uuid,
  "updated_by" uuid NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "user_profile_values_pk" PRIMARY KEY("tenant_id","user_id","field_id"),
  CONSTRAINT "user_profile_values_single_value_check" CHECK (num_nonnulls("value_text","value_number","value_date","value_user_id") <= 1)
);
--> statement-breakpoint
ALTER TABLE "user_profile_values" ADD CONSTRAINT "user_profile_values_field_fk" FOREIGN KEY ("tenant_id","field_id") REFERENCES "public"."user_profile_fields"("tenant_id","id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "user_profile_values" ADD CONSTRAINT "user_profile_values_user_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "user_profile_values" ADD CONSTRAINT "user_profile_values_value_user_fk" FOREIGN KEY ("tenant_id","value_user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "user_profile_values" ADD CONSTRAINT "user_profile_values_updated_by_fk" FOREIGN KEY ("tenant_id","updated_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action;
--> statement-breakpoint
CREATE INDEX "user_profile_values_field_idx" ON "user_profile_values" ("tenant_id","field_id");
--> statement-breakpoint
ALTER TABLE "user_profile_values" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "user_profile_values" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "user_profile_values" TO suzubase_runtime;
