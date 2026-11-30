-- R6-6C: worker failure classification monitoring. One row per tenant /
-- component / category per maintenance flush window.
CREATE TABLE "worker_health" (
  "tenant_id" uuid NOT NULL,
  "id" uuid NOT NULL DEFAULT gen_random_uuid(),
  "component" text NOT NULL,
  "category" text NOT NULL,
  "failures" integer NOT NULL,
  "sample" text,
  "window_start" timestamp with time zone NOT NULL,
  "window_end" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "worker_health_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);--> statement-breakpoint
CREATE INDEX "worker_health_tenant_time_idx" ON "worker_health" ("tenant_id","window_end" DESC,"id" DESC);--> statement-breakpoint
ALTER TABLE worker_health ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON worker_health TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT ON worker_health TO suzubase_runtime;
