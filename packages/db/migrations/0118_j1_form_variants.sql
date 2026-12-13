-- J1 form variants (Web-side scene forms, brief 7): per-version
-- alternate input forms for one application. A variant belongs to one
-- app version row (composite FK into app_versions), so it travels the
-- draft/publish lifecycle with the rest of the schema: draft variants
-- are copied forward by beginDraft, take effect only once their
-- version is published, and stay readable for old versions exactly
-- like field definitions do.
--
-- layout reuses the FormLayout row shape; cells may carry an extra
-- per-cell interface mode (large choice / count stepper / signature)
-- that only applies while the variant form is rendered.
-- subjects stores AclSubject entries (user / organization / group /
-- everyone); subject-based resolution is a SuzuBase extension --
-- kintone Touch publishes no per-subject form assignment mechanism.
CREATE TABLE "app_form_variants" (
	"tenant_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"app_version" integer NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"color" text,
	"layout" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"subjects" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"priority" integer DEFAULT 100 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_form_variants_tenant_id_app_id_app_version_id_pk" PRIMARY KEY("tenant_id","app_id","app_version","id"),
	CONSTRAINT "app_form_variants_name_check" CHECK ("name" <> ''),
	CONSTRAINT "app_form_variants_priority_check" CHECK ("priority" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app_form_variants" ADD CONSTRAINT "app_form_variants_tenant_id_app_id_app_version_app_versions_tenant_id_app_id_version_fk" FOREIGN KEY ("tenant_id","app_id","app_version") REFERENCES "public"."app_versions"("tenant_id","app_id","version") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "app_form_variants_version_idx" ON "app_form_variants" USING btree ("tenant_id","app_id","app_version","enabled","priority","created_at","id");
--> statement-breakpoint
ALTER TABLE "app_form_variants" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "app_form_variants" TO suzubase_runtime USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "app_form_variants" TO suzubase_runtime;
