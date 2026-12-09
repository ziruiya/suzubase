-- R2 TRACK-B (B-M06): test-run reference integrity.
-- Sessions gain a draft-generation binding (draft version + config digest);
-- records/actions foreign keys become composite (tenant, session[, record])
-- so a row can never reference a session or record of another tenant or
-- session, and shadow actions can never be marked executed.
ALTER TABLE "testrun_sessions" ADD COLUMN "draft_version" integer;
--> statement-breakpoint
ALTER TABLE "testrun_sessions" ADD COLUMN "config_digest" text;
--> statement-breakpoint
ALTER TABLE "testrun_sessions" ADD CONSTRAINT "testrun_sessions_tenant_id_uq" UNIQUE ("tenant_id","id");
--> statement-breakpoint
ALTER TABLE "testrun_records" ADD CONSTRAINT "testrun_records_tenant_session_id_uq" UNIQUE ("tenant_id","session_id","id");
--> statement-breakpoint
ALTER TABLE "testrun_records" DROP CONSTRAINT "testrun_records_session_fk";
--> statement-breakpoint
ALTER TABLE "testrun_records" ADD CONSTRAINT "testrun_records_session_fk" FOREIGN KEY ("tenant_id","session_id") REFERENCES "public"."testrun_sessions"("tenant_id","id") ON DELETE CASCADE ON UPDATE NO ACTION;
--> statement-breakpoint
ALTER TABLE "testrun_actions" DROP CONSTRAINT "testrun_actions_session_fk";
--> statement-breakpoint
ALTER TABLE "testrun_actions" ADD CONSTRAINT "testrun_actions_session_fk" FOREIGN KEY ("tenant_id","session_id") REFERENCES "public"."testrun_sessions"("tenant_id","id") ON DELETE CASCADE ON UPDATE NO ACTION;
--> statement-breakpoint
ALTER TABLE "testrun_actions" DROP CONSTRAINT "testrun_actions_record_fk";
--> statement-breakpoint
ALTER TABLE "testrun_actions" ADD CONSTRAINT "testrun_actions_record_fk" FOREIGN KEY ("tenant_id","session_id","record_id") REFERENCES "public"."testrun_records"("tenant_id","session_id","id") ON DELETE CASCADE ON UPDATE NO ACTION;
--> statement-breakpoint
ALTER TABLE "testrun_actions" ADD CONSTRAINT "testrun_actions_executed_check" CHECK ("executed" = false);
