-- R7 wave 2 (SPA): space topic post attachments -- dual-ownership files.
-- App-domain files stay in "files" keyed by (tenant, app, id); space-domain
-- files get their own entity table keyed by (tenant, space, id), so the app
-- domain carries zero migration risk. Storage keys live in a separate
-- namespace: spaceAttachmentKey uses version segment 2 where the app
-- attachmentKey uses 1, so the two key spaces can never collide.
-- A space_files row is exactly one stored object: tenant usage accounting
-- sums bytes over retained rows and therefore never double-counts an object
-- no matter how its reference state changes.
CREATE TABLE "space_files" (
  "tenant_id" uuid NOT NULL,
  "space_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "uploaded_by" uuid NOT NULL,
  "name" text NOT NULL,
  "content_type" text NOT NULL,
  "bytes" integer NOT NULL,
  "sha256" text,
  "state" "file_state" DEFAULT 'TEMPORARY' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "deleted_at" timestamp with time zone,
  "purged_at" timestamp with time zone,
  CONSTRAINT "space_files_pk" PRIMARY KEY("tenant_id","space_id","id"),
  CONSTRAINT "space_files_space_fk" FOREIGN KEY ("tenant_id","space_id") REFERENCES "public"."spaces"("tenant_id","id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "space_files_uploader_fk" FOREIGN KEY ("tenant_id","uploaded_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action
);--> statement-breakpoint
CREATE INDEX "space_files_space_idx" ON "space_files" ("tenant_id","space_id","created_at");--> statement-breakpoint
ALTER TABLE "space_files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON "space_files" TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "space_files" TO suzubase_runtime;--> statement-breakpoint
-- One reference row per file (duplicate upload = new file, never shared):
-- staged at upload (post_id NULL), activated onto exactly one post,
-- released when the post is edited away from it, soft-deleted, or the
-- staging expires. Visibility (space active, membership, post visible) is
-- evaluated per request; physical cleanup is modelled separately below.
CREATE TABLE "space_post_attachments" (
  "tenant_id" uuid NOT NULL,
  "space_id" uuid NOT NULL,
  "topic_id" uuid NOT NULL,
  "post_id" uuid,
  "file_id" uuid NOT NULL,
  "uploaded_by" uuid NOT NULL,
  "state" text DEFAULT 'staged' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "activated_at" timestamp with time zone,
  "released_at" timestamp with time zone,
  CONSTRAINT "space_post_attachments_pk" PRIMARY KEY("tenant_id","file_id"),
  CONSTRAINT "space_post_attachments_state_check" CHECK ("state" IN ('staged','active','released')),
  CONSTRAINT "space_post_attachments_file_fk" FOREIGN KEY ("tenant_id","space_id","file_id") REFERENCES "public"."space_files"("tenant_id","space_id","id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "space_post_attachments_post_fk" FOREIGN KEY ("tenant_id","space_id","topic_id","post_id") REFERENCES "public"."space_topic_posts"("tenant_id","space_id","topic_id","id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "space_post_attachments_uploader_fk" FOREIGN KEY ("tenant_id","uploaded_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action
);--> statement-breakpoint
CREATE INDEX "space_post_attachments_post_idx" ON "space_post_attachments" ("tenant_id","space_id","post_id","state");--> statement-breakpoint
CREATE INDEX "space_post_attachments_staged_idx" ON "space_post_attachments" ("tenant_id","space_id","state","created_at");--> statement-breakpoint
ALTER TABLE "space_post_attachments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON "space_post_attachments" TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "space_post_attachments" TO suzubase_runtime;--> statement-breakpoint
-- Persistent storage-object cleanup queue for space purge: rows snapshot
-- the storage key BEFORE the space (and, by cascade, its files and
-- references) is deleted, then are worked off with retry until the object
-- is verifiably gone. Deliberately NO foreign key to spaces: a task
-- outlives the space it cleans up after.
CREATE TABLE "space_file_cleanup_tasks" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "space_id" uuid NOT NULL,
  "file_id" uuid NOT NULL,
  "storage_key" text NOT NULL,
  "state" text DEFAULT 'PENDING' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "completed_at" timestamp with time zone,
  CONSTRAINT "space_file_cleanup_tasks_pk" PRIMARY KEY("tenant_id","id"),
  CONSTRAINT "space_file_cleanup_tasks_state_check" CHECK ("state" IN ('PENDING','DONE','FAILED'))
);--> statement-breakpoint
CREATE INDEX "space_file_cleanup_tasks_state_idx" ON "space_file_cleanup_tasks" ("tenant_id","state","created_at");--> statement-breakpoint
ALTER TABLE "space_file_cleanup_tasks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON "space_file_cleanup_tasks" TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "space_file_cleanup_tasks" TO suzubase_runtime;
