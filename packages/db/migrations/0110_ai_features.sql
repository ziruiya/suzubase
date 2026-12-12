-- Batch 3-B (AI features): durable outputs of the three AI features whose
-- results must outlive the call — app-review runs (X-AI5), record-analysis
-- runs with action proposals (X-AI2) and thread summaries (X-AI3).
-- Summaries and reports are derived artifacts: they never enter the global
-- search index (U3-03/X-AI3 closing standard) and they are never silent
-- overwrites — thread summaries keep superseded versions.
CREATE TABLE "ai_review_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"items" jsonb NOT NULL,
	"stats" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_analysis_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"filter" jsonb NOT NULL,
	"sample_count" integer NOT NULL,
	"aggregates" jsonb NOT NULL,
	"report" text NOT NULL,
	"actions" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_thread_summaries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"topic_id" uuid NOT NULL,
	"status" text DEFAULT 'current' NOT NULL,
	"summary" text NOT NULL,
	"anchors" jsonb NOT NULL,
	"fingerprint" text NOT NULL,
	"post_count" integer NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_thread_summaries_status_check" CHECK ("status" IN ('current', 'superseded'))
);
--> statement-breakpoint
ALTER TABLE "ai_review_runs" ADD CONSTRAINT "ai_review_runs_app_fk" FOREIGN KEY ("tenant_id","app_id") REFERENCES "public"."apps"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_review_runs" ADD CONSTRAINT "ai_review_runs_creator_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_analysis_runs" ADD CONSTRAINT "ai_analysis_runs_app_fk" FOREIGN KEY ("tenant_id","app_id") REFERENCES "public"."apps"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_analysis_runs" ADD CONSTRAINT "ai_analysis_runs_creator_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_thread_summaries" ADD CONSTRAINT "ai_thread_summaries_topic_fk" FOREIGN KEY ("tenant_id","space_id","topic_id") REFERENCES "public"."space_topics"("tenant_id","space_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_thread_summaries" ADD CONSTRAINT "ai_thread_summaries_creator_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_review_runs_tenant_app_idx" ON "ai_review_runs" USING btree ("tenant_id","app_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_analysis_runs_tenant_app_idx" ON "ai_analysis_runs" USING btree ("tenant_id","app_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_thread_summaries_tenant_topic_idx" ON "ai_thread_summaries" USING btree ("tenant_id","space_id","topic_id","created_at");--> statement-breakpoint
ALTER TABLE "ai_review_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON "ai_review_runs" TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "ai_review_runs" TO suzubase_runtime;--> statement-breakpoint
ALTER TABLE "ai_analysis_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON "ai_analysis_runs" TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "ai_analysis_runs" TO suzubase_runtime;--> statement-breakpoint
ALTER TABLE "ai_thread_summaries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON "ai_thread_summaries" TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "ai_thread_summaries" TO suzubase_runtime;
