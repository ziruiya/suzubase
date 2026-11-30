-- R6B follow-up: token-attributed workflow events (T6) need API_TOKEN in
-- the actor_type check (the TS type was widened in 0062's batch).
ALTER TABLE "workflow_events" DROP CONSTRAINT "workflow_events_actor_type_check";--> statement-breakpoint
ALTER TABLE "workflow_events" ADD CONSTRAINT "workflow_events_actor_type_check" CHECK ("actor_type" IN ('USER', 'AUTOMATION', 'API_TOKEN'));
