CREATE TABLE "search_reprojection_tasks" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"app_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"target_seq" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "search_reprojection_tasks_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "search_reprojection_tasks_status_check" CHECK ("status" IN ('PENDING','DONE'))
);
--> statement-breakpoint
CREATE INDEX "search_reprojection_tasks_tenant_status_idx" ON "search_reprojection_tasks" ("tenant_id","status","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "search_reprojection_tasks_live_app_idx" ON "search_reprojection_tasks" ("tenant_id","app_id") WHERE "status" = 'PENDING';
--> statement-breakpoint
ALTER TABLE "search_reprojection_tasks" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "search_reprojection_tasks" TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "search_reprojection_tasks" TO suzubase_runtime;
