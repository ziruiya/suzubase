-- R6B rework (GPT P1-01/P1-02/P1-03): bulk delete execution lease,
-- webhook config generation (CAS) + retired rule tracking.
ALTER TABLE "bulk_delete_tasks" ADD COLUMN "lease_token" uuid;--> statement-breakpoint
ALTER TABLE "bulk_delete_tasks" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app_webhook_configs" ADD COLUMN "generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app_webhook_configs" ADD COLUMN "retired_rule_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;
