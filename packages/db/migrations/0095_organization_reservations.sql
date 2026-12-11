-- 0095: B2-B segment 4 (X-S8 organization advance scheduling; contract ②).
--
-- One scheduled organization change set per tenant: a baseline snapshot of
-- the organization tree and member relations taken at creation, a structured
-- operation list edited while DRAFT, and a pinned UTC execution instant with
-- the tenant time zone captured at creation. Execution re-validates against
-- live data and applies atomically (full abort on any conflict).
CREATE TABLE "organization_reservations" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "status" text DEFAULT 'DRAFT' NOT NULL,
  "execute_at" timestamp with time zone,
  "time_zone" text NOT NULL,
  "baseline" jsonb NOT NULL,
  "baseline_hash" text NOT NULL,
  "operations" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "claimed_at" timestamp with time zone,
  "applied_at" timestamp with time zone,
  "failure_reason" text,
  CONSTRAINT "organization_reservations_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "organization_reservations_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "organization_reservations_creator_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id"),
  CONSTRAINT "organization_reservations_status_check" CHECK ("status" IN ('DRAFT','SCHEDULED','APPLYING','APPLIED','FAILED','CANCELED')),
  CONSTRAINT "organization_reservations_baseline_hash_check" CHECK ("baseline_hash" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "organization_reservations_one_active_uq" ON "organization_reservations" ("tenant_id")
  WHERE "status" IN ('DRAFT','SCHEDULED','APPLYING');
--> statement-breakpoint
CREATE INDEX "organization_reservations_due_idx" ON "organization_reservations" ("execute_at")
  WHERE "status" = 'SCHEDULED';
--> statement-breakpoint
ALTER TABLE "organization_reservations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "organization_reservations" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "organization_reservations" TO suzubase_runtime;
