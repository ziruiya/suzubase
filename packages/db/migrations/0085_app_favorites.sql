CREATE TABLE "app_favorites" (
  "tenant_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "app_id" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "app_favorites_tenant_id_user_id_app_id_pk" PRIMARY KEY("tenant_id","user_id","app_id"),
  CONSTRAINT "app_favorites_member_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "app_favorites_app_fk" FOREIGN KEY ("tenant_id","app_id") REFERENCES "public"."apps"("tenant_id","id") ON DELETE CASCADE ON UPDATE NO ACTION
);
--> statement-breakpoint
CREATE INDEX "app_favorites_app_idx" ON "app_favorites" ("tenant_id","app_id");
--> statement-breakpoint
ALTER TABLE "app_favorites" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "app_favorites" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "app_favorites" TO suzubase_runtime;
