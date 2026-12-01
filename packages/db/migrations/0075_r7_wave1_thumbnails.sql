-- R7 wave 1 (P2): app-level thumbnail display switch. The field-side
-- thumbnail size attribute already exists; this adds the app advanced
-- setting that gates server thumbnail supply/rendering per application.
ALTER TABLE "apps" ADD COLUMN "thumbnails_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
GRANT UPDATE (thumbnails_enabled) ON apps TO suzubase_runtime;
