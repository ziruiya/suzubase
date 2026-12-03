CREATE TABLE "app_customization_resource_versions" (
  "tenant_id" uuid NOT NULL,
  "app_id" uuid NOT NULL,
  "resource_id" uuid NOT NULL,
  "version" integer NOT NULL,
  "kind" text NOT NULL,
  "mime_type" text NOT NULL,
  "content" text NOT NULL,
  "sha256" text NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "app_customization_resource_versions_pk" PRIMARY KEY("tenant_id","app_id","resource_id","version"),
  CONSTRAINT "app_customization_resource_versions_version_check" CHECK ("version" >= 1),
  CONSTRAINT "app_customization_resource_versions_kind_check" CHECK ("kind" IN ('javascript','css')),
  CONSTRAINT "app_customization_resource_versions_mime_check" CHECK ("mime_type" IN ('text/javascript','text/css')),
  CONSTRAINT "app_customization_resource_versions_resource_fk" FOREIGN KEY ("tenant_id","app_id","resource_id") REFERENCES "public"."app_customization_resources"("tenant_id","app_id","id") ON DELETE NO ACTION ON UPDATE NO ACTION,
  CONSTRAINT "app_customization_resource_versions_creator_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE NO ACTION ON UPDATE NO ACTION
);
--> statement-breakpoint
ALTER TABLE "app_customization_resource_versions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "app_customization_resource_versions" TO suzubase_runtime USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT ON "app_customization_resource_versions" TO suzubase_runtime;
