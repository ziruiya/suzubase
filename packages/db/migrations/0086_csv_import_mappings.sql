CREATE TABLE "csv_import_mappings" (
  "tenant_id" uuid NOT NULL REFERENCES "public"."tenants"("id"),
  "app_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "name" text NOT NULL,
  "mapping" jsonb NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("tenant_id", "app_id", "id"),
  UNIQUE ("tenant_id", "app_id", "name"),
  FOREIGN KEY ("tenant_id", "app_id") REFERENCES "public"."apps"("tenant_id", "id") ON DELETE CASCADE,
  FOREIGN KEY ("tenant_id", "created_by") REFERENCES "public"."users"("tenant_id", "id")
);
--> statement-breakpoint
ALTER TABLE "csv_import_mappings" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON "csv_import_mappings" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, DELETE ON "csv_import_mappings" TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "csv_jobs" ADD COLUMN "mapping" jsonb;
