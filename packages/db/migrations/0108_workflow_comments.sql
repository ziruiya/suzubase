-- 0108: B2-F X-W9 workflow runtime completion -- approval comments bound to
-- the execute transaction, plus per-action runtime configuration.
--   1. workflow_actions.comment_mode / button_hidden -- the frozen U-13
--      granularity is the (action name x pre-execution state) combination,
--      which is exactly the identity of a workflow_actions row inside one
--      workflow version: comment_mode is OPTIONAL / REQUIRED / DISABLED and
--      button_hidden hides the action button on the record screen for that
--      pre-execution state. Defaults preserve the pre-X-W9 behaviour.
--   2. workflow_comments -- approval comments written in the SAME
--      transaction as the workflow action (persist() base), the state
--      change and the workflow event. Approval comments are evidence:
--      no in-place edit and no ordinary delete exist. A correction is an
--      appended row (correction_of + correction_reason) that preserves the
--      original row, its author and its timestamp; a privacy redaction is
--      a separate compliance path (manager-only endpoint) that wipes the
--      body but preserves the row and its metadata. Plain text, at most
--      2,000 characters per comment. event_id links the comment to the
--      workflow event of the transition it accompanied; a comment left on
--      a countersign vote that did not complete the transition links to
--      the countersign instance instead.
ALTER TABLE "workflow_actions" ADD COLUMN "comment_mode" text DEFAULT 'optional' NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_actions" ADD CONSTRAINT "workflow_actions_comment_mode" CHECK ("comment_mode" IN ('optional', 'required', 'disabled'));--> statement-breakpoint
ALTER TABLE "workflow_actions" ADD COLUMN "button_hidden" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE TABLE "workflow_comments" (
	"tenant_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"workflow_id" uuid NOT NULL,
	"action_id" uuid,
	"event_id" uuid,
	"countersign_instance_id" uuid,
	"author_id" uuid NOT NULL,
	"body" text NOT NULL,
	"correction_of" uuid,
	"correction_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"redacted_at" timestamp with time zone,
	"redacted_by" uuid,
	"redaction_reason" text,
	CONSTRAINT "workflow_comments_tenant_id_app_id_record_id_id_pk" PRIMARY KEY("tenant_id","app_id","record_id","id"),
	CONSTRAINT "workflow_comments_body_length" CHECK (char_length("body") <= 2000),
	CONSTRAINT "workflow_comments_correction_reason_length" CHECK ("correction_reason" IS NULL OR char_length("correction_reason") <= 2000),
	CONSTRAINT "workflow_comments_redaction_reason_length" CHECK ("redaction_reason" IS NULL OR char_length("redaction_reason") <= 2000)
);--> statement-breakpoint
ALTER TABLE "workflow_comments" ADD CONSTRAINT "workflow_comments_record_fk" FOREIGN KEY ("tenant_id","app_id","record_id") REFERENCES "public"."records"("tenant_id","app_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_comments" ADD CONSTRAINT "workflow_comments_author_fk" FOREIGN KEY ("tenant_id","author_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_comments" ADD CONSTRAINT "workflow_comments_event_fk" FOREIGN KEY ("tenant_id","app_id","event_id") REFERENCES "public"."record_events"("tenant_id","app_id","event_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_comments" ADD CONSTRAINT "workflow_comments_action_fk" FOREIGN KEY ("tenant_id","app_id","workflow_id","action_id") REFERENCES "public"."workflow_actions"("tenant_id","app_id","workflow_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_comments" ADD CONSTRAINT "workflow_comments_correction_fk" FOREIGN KEY ("tenant_id","app_id","record_id","correction_of") REFERENCES "public"."workflow_comments"("tenant_id","app_id","record_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_comments" ADD CONSTRAINT "workflow_comments_countersign_fk" FOREIGN KEY ("tenant_id","app_id","countersign_instance_id") REFERENCES "public"."workflow_countersign_instances"("tenant_id","app_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workflow_comments_page_idx" ON "workflow_comments" USING btree ("tenant_id","app_id","record_id","created_at","id");--> statement-breakpoint
ALTER TABLE workflow_comments ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON workflow_comments TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (body, redacted_at, redacted_by, redaction_reason) ON workflow_comments TO suzubase_runtime;
