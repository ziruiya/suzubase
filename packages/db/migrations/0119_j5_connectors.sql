CREATE TABLE "connector_connections" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"service" text NOT NULL,
	"name" text NOT NULL,
	"external_tenant_id" text,
	"status" text DEFAULT 'pending_auth' NOT NULL,
	"subject" text,
	"credential_encrypted" text,
	"pending_auth_encrypted" text,
	"last_error_category" text,
	"last_error_message" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connector_connections_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "connector_connections_service_check" CHECK ("service" IN ('teams','outlook')),
	CONSTRAINT "connector_connections_status_check" CHECK ("status" IN ('pending_auth','active','expired','revoked','error'))
);
--> statement-breakpoint
ALTER TABLE "connector_connections" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "connector_connections" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "connector_connections" TO suzubase_runtime;
--> statement-breakpoint
CREATE INDEX "connector_connections_tenant_idx" ON "connector_connections" USING btree ("tenant_id");
