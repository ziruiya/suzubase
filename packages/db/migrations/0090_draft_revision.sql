ALTER TABLE "apps" ADD COLUMN "draft_revision" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "draft_layout_revision" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
GRANT UPDATE (draft_revision, draft_layout_revision) ON "apps" TO suzubase_runtime;
