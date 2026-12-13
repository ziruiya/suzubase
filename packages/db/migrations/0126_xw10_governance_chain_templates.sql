-- X-W10 governance chain, part 3 of 3: template library (templates and
-- their immutable versions) and per-request capability manifests.
-- Brief: GOVERNANCE-CHAIN-BRIEF-20261214 sections 3.7, 3.8; manifest
-- category set per undecided point 6 recommended value (five classes).
CREATE TABLE "customization_templates" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "name" text NOT NULL,
  "purpose" text NOT NULL,
  "scope_note" text NOT NULL,
  "maintained_by" uuid NOT NULL,
  "status" text DEFAULT 'ACTIVE' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "customization_templates_pk" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "customization_templates_status_check" CHECK ("status" IN ('ACTIVE','RETIRED')),
  CONSTRAINT "customization_templates_maintainer_fk" FOREIGN KEY ("tenant_id","maintained_by") REFERENCES "public"."tenant_members"("tenant_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "customization_templates" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "customization_templates" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "customization_templates" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "customization_template_versions" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "template_id" uuid NOT NULL,
  "version" integer NOT NULL,
  "content_digest" text NOT NULL,
  "capability_manifest" jsonb NOT NULL,
  "items_snapshot" jsonb NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "customization_template_versions_pk" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "customization_template_versions_version_check" CHECK ("version" >= 1),
  CONSTRAINT "customization_template_versions_unique" UNIQUE ("tenant_id","template_id","version"),
  CONSTRAINT "customization_template_versions_template_fk" FOREIGN KEY ("tenant_id","template_id") REFERENCES "public"."customization_templates"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "customization_template_versions_creator_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "customization_template_versions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "customization_template_versions" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "customization_template_versions" TO suzubase_runtime;
--> statement-breakpoint
CREATE TRIGGER "customization_template_versions_immutable" BEFORE UPDATE OR DELETE ON "customization_template_versions"
  FOR EACH ROW EXECUTE FUNCTION "customization_governance_reject_mutation"();
--> statement-breakpoint
CREATE TABLE "customization_capability_manifests" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "request_id" uuid,
  "manifest" jsonb NOT NULL,
  "manifest_digest" text NOT NULL,
  "declared_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "customization_capability_manifests_pk" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "customization_capability_manifests_request_fk" FOREIGN KEY ("tenant_id","request_id") REFERENCES "public"."customization_change_requests"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "customization_capability_manifests_declarer_fk" FOREIGN KEY ("tenant_id","declared_by") REFERENCES "public"."tenant_members"("tenant_id","user_id")
);
--> statement-breakpoint
CREATE INDEX "customization_capability_manifests_request_idx" ON "customization_capability_manifests" ("tenant_id","request_id");
--> statement-breakpoint
ALTER TABLE "customization_capability_manifests" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "customization_capability_manifests" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "customization_capability_manifests" TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "customization_change_requests" ADD CONSTRAINT "customization_change_requests_template_version_fk"
  FOREIGN KEY ("tenant_id","template_version_id") REFERENCES "public"."customization_template_versions"("tenant_id","id");
