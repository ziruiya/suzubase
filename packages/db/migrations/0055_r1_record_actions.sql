-- R1-06: versioned record action buttons live with the other per-version app configuration.
ALTER TABLE "app_versions" ADD COLUMN "actions" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
GRANT UPDATE (actions) ON app_versions TO suzubase_runtime;
