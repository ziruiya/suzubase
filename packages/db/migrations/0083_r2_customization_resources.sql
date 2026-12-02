-- R2 isolated desktop customization resources.
CREATE TABLE "app_customization_resources" (
  "tenant_id" uuid NOT NULL,
  "app_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "name" text NOT NULL,
  "kind" text NOT NULL,
  "mime_type" text NOT NULL,
  "content" text NOT NULL,
  "sha256" text NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  "sort_order" integer DEFAULT 0 NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "created_by" uuid NOT NULL,
  "updated_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "deleted_at" timestamp with time zone,
  CONSTRAINT "app_customization_resources_tenant_id_app_id_id_pk" PRIMARY KEY("tenant_id","app_id","id"),
  CONSTRAINT "app_customization_resources_tenant_app_id_sha_unique" UNIQUE("tenant_id","app_id","id","sha256"),
  CONSTRAINT "app_customization_kind_check" CHECK ("kind" IN ('javascript','css')),
  CONSTRAINT "app_customization_mime_check" CHECK ("mime_type" IN ('text/javascript','text/css')),
  CONSTRAINT "app_customization_version_check" CHECK ("version" >= 1),
  CONSTRAINT "app_customization_sort_check" CHECK ("sort_order" >= 0 AND "sort_order" <= 100000)
);
--> statement-breakpoint
ALTER TABLE "app_customization_resources" ADD CONSTRAINT "app_customization_resources_tenant_app_fk" FOREIGN KEY ("tenant_id","app_id") REFERENCES "public"."apps"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app_customization_resources" ADD CONSTRAINT "app_customization_resources_creator_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "app_customization_resources" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "app_customization_resources" TO suzubase_runtime USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "app_customization_resources" TO suzubase_runtime;
