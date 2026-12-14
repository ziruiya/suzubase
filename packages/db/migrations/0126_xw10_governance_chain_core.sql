-- X-W10 governance chain (customization change governance), part 1 of 3:
-- tenant governance settings (+ reviewer/approver pools), per-app
-- exemptions, change requests and their ordered candidate items.
-- Brief: GOVERNANCE-CHAIN-BRIEF-20261214 (sections 3.1, 3.2, 3.3;
-- undecided points resolved to the brief recommended values by the
-- main line, 2026-12-14: point 1 = per-app exemption added, point 3 =
-- tenant-level reviewer/approver pools stored on the settings row).
-- State names and flow are this product own definitions (see
-- docs/customization-governance.md); they do not claim parity with any
-- upstream product behaviour.
CREATE TABLE "tenant_customization_governance_settings" (
  "tenant_id" uuid PRIMARY KEY NOT NULL,
  "governance_enabled" boolean DEFAULT false NOT NULL,
  "mode" text DEFAULT 'STANDARD' NOT NULL,
  "mandatory" boolean DEFAULT false NOT NULL,
  "reviewer_pool" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "approver_pool" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "updated_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "tenant_customization_governance_settings_mode_check" CHECK ("mode" IN ('STANDARD','SMALL_TENANT')),
  CONSTRAINT "tenant_customization_governance_settings_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade,
  CONSTRAINT "tenant_customization_governance_settings_updated_by_fk" FOREIGN KEY ("tenant_id","updated_by") REFERENCES "public"."tenant_members"("tenant_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "tenant_customization_governance_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "tenant_customization_governance_settings" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "tenant_customization_governance_settings" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "customization_governance_app_exemptions" (
  "tenant_id" uuid NOT NULL,
  "app_id" uuid NOT NULL,
  "reason" text NOT NULL,
  "exempted_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "revoked_by" uuid,
  "revoked_at" timestamp with time zone,
  CONSTRAINT "customization_governance_app_exemptions_pk" PRIMARY KEY ("tenant_id","app_id"),
  CONSTRAINT "customization_governance_app_exemptions_app_fk" FOREIGN KEY ("tenant_id","app_id") REFERENCES "public"."apps"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "customization_governance_app_exemptions_by_fk" FOREIGN KEY ("tenant_id","exempted_by") REFERENCES "public"."tenant_members"("tenant_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "customization_governance_app_exemptions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "customization_governance_app_exemptions" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "customization_governance_app_exemptions" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "customization_change_requests" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "app_id" uuid NOT NULL,
  "request_type" text NOT NULL,
  "title" text NOT NULL,
  "purpose" text NOT NULL,
  "applicant_id" uuid NOT NULL,
  "status" text DEFAULT 'DRAFT' NOT NULL,
  "template_version_id" uuid,
  "base_app_version" bigint NOT NULL,
  "current_decision_round" integer DEFAULT 1 NOT NULL,
  "attention_reason" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "submitted_at" timestamp with time zone,
  CONSTRAINT "customization_change_requests_pk" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "customization_change_requests_type_check" CHECK ("request_type" IN ('JS_CSS','CUSTOM_VIEW','CAPABILITY','BUNDLED')),
  CONSTRAINT "customization_change_requests_status_check" CHECK ("status" IN ('DRAFT','IN_REVIEW','CHANGES_REQUESTED','REJECTED','REVIEW_PASSED','TEST_PASSED','APPROVED','DEPLOYED','WITHDRAWN','APPROVAL_INVALIDATED')),
  CONSTRAINT "customization_change_requests_round_check" CHECK ("current_decision_round" >= 1),
  CONSTRAINT "customization_change_requests_app_fk" FOREIGN KEY ("tenant_id","app_id") REFERENCES "public"."apps"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "customization_change_requests_applicant_fk" FOREIGN KEY ("tenant_id","applicant_id") REFERENCES "public"."tenant_members"("tenant_id","user_id")
);
--> statement-breakpoint
CREATE INDEX "customization_change_requests_app_status_idx" ON "customization_change_requests" ("tenant_id","app_id","status");
--> statement-breakpoint
CREATE INDEX "customization_change_requests_applicant_status_idx" ON "customization_change_requests" ("tenant_id","applicant_id","status");
--> statement-breakpoint
CREATE UNIQUE INDEX "customization_change_requests_open_unique" ON "customization_change_requests" ("tenant_id","app_id")
  WHERE "status" IN ('IN_REVIEW','CHANGES_REQUESTED','REVIEW_PASSED','TEST_PASSED','APPROVED');
--> statement-breakpoint
ALTER TABLE "customization_change_requests" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "customization_change_requests" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "customization_change_requests" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "customization_request_items" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "request_id" uuid NOT NULL,
  "position" integer NOT NULL,
  "item_kind" text NOT NULL,
  "customization_version_id" uuid,
  "customization_version_no" integer,
  "view_candidate_ref" jsonb,
  "capability_manifest_id" uuid,
  "artifact_digest" text NOT NULL,
  CONSTRAINT "customization_request_items_pk" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "customization_request_items_kind_check" CHECK ("item_kind" IN ('CUSTOMIZATION_VERSION','CUSTOM_VIEW_CANDIDATE','CAPABILITY_MANIFEST')),
  CONSTRAINT "customization_request_items_position_check" CHECK ("position" >= 0),
  CONSTRAINT "customization_request_items_position_unique" UNIQUE ("tenant_id","request_id","position"),
  CONSTRAINT "customization_request_items_request_fk" FOREIGN KEY ("tenant_id","request_id") REFERENCES "public"."customization_change_requests"("tenant_id","id") ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX "customization_request_items_request_idx" ON "customization_request_items" ("tenant_id","request_id","position");
--> statement-breakpoint
ALTER TABLE "customization_request_items" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "customization_request_items" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "customization_request_items" TO suzubase_runtime;
