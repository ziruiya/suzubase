-- X-W10 governance chain, part 2 of 3: immutable decision records
-- (review / approval, approvals carry the nine-element binding
-- snapshot), immutable test receipts and deployment records.
-- Brief: GOVERNANCE-CHAIN-BRIEF-20261214 sections 3.4, 3.5, 3.6.
-- The existing customization version rows carry no surrogate id (their
-- primary key is tenant/app/resource/version), so the binding stores
-- the version natural key as text "resourceId:version" in
-- binding_customization_version_ref; for BUNDLED approvals that slot
-- carries the candidate_set_digest instead (brief 3.4).
CREATE TABLE "customization_decisions" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "request_id" uuid NOT NULL,
  "round" integer NOT NULL,
  "kind" text NOT NULL,
  "decision" text NOT NULL,
  "decider_id" uuid NOT NULL,
  "comment" text,
  "candidate_set_digest" text NOT NULL,
  "base_app_version" bigint NOT NULL,
  "binding_customization_version_ref" text,
  "binding_artifact_digest" text,
  "binding_capability_manifest_digest" text,
  "binding_review_decision_id" uuid,
  "binding_test_receipt_id" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "customization_decisions_pk" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "customization_decisions_kind_check" CHECK ("kind" IN ('REVIEW','APPROVAL')),
  CONSTRAINT "customization_decisions_decision_check" CHECK ("decision" IN ('PASS','APPROVE','REQUEST_CHANGES','REJECT')),
  CONSTRAINT "customization_decisions_kind_decision_check" CHECK (
    ("kind" = 'REVIEW' AND "decision" IN ('PASS','REQUEST_CHANGES','REJECT'))
    OR ("kind" = 'APPROVAL' AND "decision" IN ('APPROVE','REQUEST_CHANGES','REJECT'))
  ),
  CONSTRAINT "customization_decisions_round_check" CHECK ("round" >= 1),
  CONSTRAINT "customization_decisions_round_unique" UNIQUE ("tenant_id","request_id","round","kind"),
  CONSTRAINT "customization_decisions_request_fk" FOREIGN KEY ("tenant_id","request_id") REFERENCES "public"."customization_change_requests"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "customization_decisions_decider_fk" FOREIGN KEY ("tenant_id","decider_id") REFERENCES "public"."tenant_members"("tenant_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "customization_decisions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "customization_decisions" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "customization_decisions" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "customization_test_receipts" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "request_id" uuid NOT NULL,
  "round" integer NOT NULL,
  "candidate_set_digest" text NOT NULL,
  "config_digest" text NOT NULL,
  "environment_kind" text DEFAULT 'ISOLATED_TEST' NOT NULL,
  "isolation_attestation" jsonb NOT NULL,
  "result" text NOT NULL,
  "executed_by" uuid NOT NULL,
  "detail" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "customization_test_receipts_pk" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "customization_test_receipts_env_check" CHECK ("environment_kind" IN ('ISOLATED_TEST')),
  CONSTRAINT "customization_test_receipts_result_check" CHECK ("result" IN ('PASSED','FAILED')),
  CONSTRAINT "customization_test_receipts_round_check" CHECK ("round" >= 1),
  CONSTRAINT "customization_test_receipts_request_fk" FOREIGN KEY ("tenant_id","request_id") REFERENCES "public"."customization_change_requests"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "customization_test_receipts_executor_fk" FOREIGN KEY ("tenant_id","executed_by") REFERENCES "public"."tenant_members"("tenant_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "customization_test_receipts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "customization_test_receipts" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "customization_test_receipts" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "customization_deployments" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "request_id" uuid NOT NULL,
  "approval_decision_id" uuid NOT NULL,
  "binding_snapshot" jsonb NOT NULL,
  "revalidation_result" jsonb NOT NULL,
  "deployed_by" uuid NOT NULL,
  "outcome" text NOT NULL,
  "failure_reason" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "customization_deployments_pk" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "customization_deployments_outcome_check" CHECK ("outcome" IN ('SUCCEEDED','FAILED')),
  CONSTRAINT "customization_deployments_failure_check" CHECK ("outcome" = 'SUCCEEDED' OR "failure_reason" IS NOT NULL),
  CONSTRAINT "customization_deployments_request_fk" FOREIGN KEY ("tenant_id","request_id") REFERENCES "public"."customization_change_requests"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "customization_deployments_approval_fk" FOREIGN KEY ("tenant_id","approval_decision_id") REFERENCES "public"."customization_decisions"("tenant_id","id"),
  CONSTRAINT "customization_deployments_deployer_fk" FOREIGN KEY ("tenant_id","deployed_by") REFERENCES "public"."tenant_members"("tenant_id","user_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "customization_deployments_succeeded_unique" ON "customization_deployments" ("tenant_id","request_id")
  WHERE "outcome" = 'SUCCEEDED';
--> statement-breakpoint
ALTER TABLE "customization_deployments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "customization_deployments" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "customization_deployments" TO suzubase_runtime;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "customization_governance_reject_mutation"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'customization governance records are immutable';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "customization_decisions_immutable" BEFORE UPDATE OR DELETE ON "customization_decisions"
  FOR EACH ROW EXECUTE FUNCTION "customization_governance_reject_mutation"();
--> statement-breakpoint
CREATE TRIGGER "customization_test_receipts_immutable" BEFORE UPDATE OR DELETE ON "customization_test_receipts"
  FOR EACH ROW EXECUTE FUNCTION "customization_governance_reject_mutation"();
--> statement-breakpoint
CREATE TRIGGER "customization_deployments_immutable" BEFORE UPDATE OR DELETE ON "customization_deployments"
  FOR EACH ROW EXECUTE FUNCTION "customization_governance_reject_mutation"();
