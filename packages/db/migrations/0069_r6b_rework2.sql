-- R6B rework round 2 (GPT P1-03-R1): webhook config switch lease --
-- serializes the whole materialization switch per app on the config row.
ALTER TABLE "app_webhook_configs" ADD COLUMN "switch_token" uuid;--> statement-breakpoint
ALTER TABLE "app_webhook_configs" ADD COLUMN "switch_expires_at" timestamp with time zone;
