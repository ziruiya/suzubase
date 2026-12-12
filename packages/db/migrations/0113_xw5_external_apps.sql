-- X-W5 (batch exceed/xw5): external applications -- connection definitions,
-- external app bindings and field mappings. Spec: BATCH3D-XW5-SPEC-20261212
-- (frozen). Only DEFINITIONS live here: external record content is never
-- persisted in SuzuBase (spec section 0-4 / 1.2 N3). Credentials are stored
-- exclusively as gcm1 ciphertext (credential_encrypted); API responses only
-- ever expose credentialSet.
CREATE TABLE "external_connections" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"credential_encrypted" text,
	"enabled" boolean DEFAULT false NOT NULL,
	"allow_private_network" boolean DEFAULT false NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_connections_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "external_connections_kind_check" CHECK ("kind" IN ('rest','relational_db'))
);--> statement-breakpoint
ALTER TABLE "external_connections" ADD CONSTRAINT "external_connections_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_connections" ADD CONSTRAINT "external_connections_tenant_id_created_by_tenant_members_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_connections" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_scope" ON "external_connections" AS PERMISSIVE FOR ALL TO "suzubase_runtime" USING ("tenant_id" = (NULLIF(current_setting('suzubase.tenant_id', true), ''))::uuid) WITH CHECK ("tenant_id" = (NULLIF(current_setting('suzubase.tenant_id', true), ''))::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "external_connections" TO suzubase_runtime;--> statement-breakpoint
CREATE TABLE "external_apps" (
	"tenant_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"entity" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"primary_key_external" text NOT NULL,
	"conflict_detection" jsonb,
	"validated" boolean DEFAULT false NOT NULL,
	"definition_version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_apps_tenant_id_app_id_pk" PRIMARY KEY("tenant_id","app_id")
);--> statement-breakpoint
ALTER TABLE "external_apps" ADD CONSTRAINT "external_apps_tenant_id_app_id_apps_fk" FOREIGN KEY ("tenant_id","app_id") REFERENCES "public"."apps"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_apps" ADD CONSTRAINT "external_apps_tenant_id_connection_id_external_connections_fk" FOREIGN KEY ("tenant_id","connection_id") REFERENCES "public"."external_connections"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_apps" ADD CONSTRAINT "external_apps_tenant_id_created_by_tenant_members_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_apps" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_scope" ON "external_apps" AS PERMISSIVE FOR ALL TO "suzubase_runtime" USING ("tenant_id" = (NULLIF(current_setting('suzubase.tenant_id', true), ''))::uuid) WITH CHECK ("tenant_id" = (NULLIF(current_setting('suzubase.tenant_id', true), ''))::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "external_apps" TO suzubase_runtime;--> statement-breakpoint
CREATE TABLE "external_app_fields" (
	"tenant_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"field_id" uuid NOT NULL,
	"external_name" text NOT NULL,
	"external_type" text NOT NULL,
	"writable" boolean DEFAULT true NOT NULL,
	"is_primary_key" boolean DEFAULT false NOT NULL,
	"options" jsonb,
	CONSTRAINT "external_app_fields_tenant_id_app_id_field_id_pk" PRIMARY KEY("tenant_id","app_id","field_id"),
	CONSTRAINT "external_app_fields_external_type_check" CHECK ("external_type" IN ('text','number','date','datetime','boolean','select'))
);--> statement-breakpoint
ALTER TABLE "external_app_fields" ADD CONSTRAINT "external_app_fields_tenant_id_app_id_external_apps_fk" FOREIGN KEY ("tenant_id","app_id") REFERENCES "public"."external_apps"("tenant_id","app_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_app_fields" ADD CONSTRAINT "external_app_fields_tenant_id_app_id_field_id_fields_fk" FOREIGN KEY ("tenant_id","app_id","field_id") REFERENCES "public"."fields"("tenant_id","app_id","field_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_app_fields" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_scope" ON "external_app_fields" AS PERMISSIVE FOR ALL TO "suzubase_runtime" USING ("tenant_id" = (NULLIF(current_setting('suzubase.tenant_id', true), ''))::uuid) WITH CHECK ("tenant_id" = (NULLIF(current_setting('suzubase.tenant_id', true), ''))::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "external_app_fields" TO suzubase_runtime;
