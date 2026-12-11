-- 0096: B2-B segment 1 (contract ② foundation) -- member deactivation
-- three-state machine (U-01 ruling: access revocation is separated from the
-- business-responsibility handover).
--
--   active                          -> access allowed
--   deactivation_pending_transfer   -> access revoked, responsibility items
--                                      still waiting for a handover
--   inactive                        -> access revoked, handover complete (or
--                                      nothing was pending)
--
-- disabled_at stays the single access-revocation marker every credential
-- path already checks (SessionGuard / login / verify_api_token / OAuth), so
-- both non-active states deny access without touching those paths. The
-- constraint below keeps the two columns from ever disagreeing.
ALTER TABLE "tenant_members" ADD COLUMN "status" text DEFAULT 'active' NOT NULL;
--> statement-breakpoint
UPDATE "tenant_members" SET "status" = 'inactive' WHERE "disabled_at" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "tenant_members" ADD CONSTRAINT "tenant_members_status_check"
  CHECK ("status" IN ('active','deactivation_pending_transfer','inactive'));
--> statement-breakpoint
ALTER TABLE "tenant_members" ADD CONSTRAINT "tenant_members_status_access_check"
  CHECK (("status" = 'active') = ("disabled_at" IS NULL));
--> statement-breakpoint
-- Preset transferee (U-01: "有预设有效转交人则自动转交"). Explicitly chosen by
-- a tenant administrator; never defaulted to an administrator.
ALTER TABLE "tenant_members" ADD COLUMN "transferee_user_id" uuid;
--> statement-breakpoint
ALTER TABLE "tenant_members" ADD CONSTRAINT "tenant_members_transferee_fk"
  FOREIGN KEY ("tenant_id","transferee_user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE NO ACTION ON UPDATE NO ACTION;
--> statement-breakpoint
ALTER TABLE "tenant_members" ADD CONSTRAINT "tenant_members_transferee_self_check"
  CHECK ("transferee_user_id" IS NULL OR "transferee_user_id" <> "user_id");
--> statement-breakpoint
-- Management exception queue: one row per responsibility item of a
-- deactivated member that could not be handed over automatically. The
-- original responsible subject (user_id) and the workflow assignment itself
-- are kept untouched until an administrator resolves the item.
CREATE TABLE "member_transfer_exceptions" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL,
  "item_kind" text DEFAULT 'workflow_assignment' NOT NULL,
  "app_id" uuid NOT NULL,
  "record_id" uuid NOT NULL,
  "reason" text NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "resolution" text,
  "resolved_by" uuid,
  "resolved_to_user_id" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "resolved_at" timestamp with time zone,
  CONSTRAINT "member_transfer_exceptions_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "member_transfer_exceptions_kind_check" CHECK ("item_kind" IN ('workflow_assignment')),
  CONSTRAINT "member_transfer_exceptions_reason_check" CHECK ("reason" IN ('no_preset_transferee','preset_transferee_unavailable','transfer_rejected')),
  CONSTRAINT "member_transfer_exceptions_status_check" CHECK ("status" IN ('open','resolved')),
  CONSTRAINT "member_transfer_exceptions_resolution_check" CHECK (
    ("status" = 'open' AND "resolution" IS NULL AND "resolved_at" IS NULL)
    OR ("status" = 'resolved' AND "resolution" IN ('transferred','handled_elsewhere','reactivated') AND "resolved_at" IS NOT NULL)),
  CONSTRAINT "member_transfer_exceptions_member_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE NO ACTION ON UPDATE NO ACTION,
  CONSTRAINT "member_transfer_exceptions_record_fk" FOREIGN KEY ("tenant_id","app_id","record_id") REFERENCES "public"."records"("tenant_id","app_id","id") ON DELETE CASCADE ON UPDATE NO ACTION
);
--> statement-breakpoint
CREATE UNIQUE INDEX "member_transfer_exceptions_open_uq" ON "member_transfer_exceptions" ("tenant_id","user_id","item_kind","app_id","record_id") WHERE "status" = 'open';
--> statement-breakpoint
CREATE INDEX "member_transfer_exceptions_status_idx" ON "member_transfer_exceptions" ("tenant_id","status","created_at");
--> statement-breakpoint
ALTER TABLE "member_transfer_exceptions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "member_transfer_exceptions" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "member_transfer_exceptions" TO suzubase_runtime;
--> statement-breakpoint
GRANT UPDATE ("status", "transferee_user_id") ON "tenant_members" TO suzubase_runtime;
