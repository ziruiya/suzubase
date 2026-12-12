-- Batch 4 (X-C1 People + X-C2 direct messages): the tenant-level
-- people surface. Frozen basis: BATCH4-SEG0-EVIDENCE-20261212 (code
-- sampling + live kintone trial) and the ledger freeze rulings --
-- posts have NO visibility scoping (the kintone "addressee" is an
-- @mention, not access control) and NO edit path (authors may only
-- delete); follows are free with no approval state; direct messages
-- have no standalone inbox surface, are deleted single-sided, and
-- administrators have NO read surface for message bodies; guests are
-- not part of X-C; deactivated members' X-C surface is frozen with
-- data retained. Arrival of every X-C event rides the existing
-- notification center as source_type 'PEOPLE' via the dedup
-- direct-insert form (ruling: form 2, same as SYSTEM / SPACE); the
-- mergeNotification path stays RECORD-only.
--
-- Notifications: widen the three standing constraints for 'PEOPLE'
-- (app / record / event links all NULL; dedup identity required,
-- exactly the SYSTEM / SPACE shape).
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_source_type_check";
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_source_type_check"
  CHECK ("source_type" IN ('RECORD', 'SYSTEM', 'SPACE', 'PEOPLE'));
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_record_source_check";
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_record_source_check" CHECK (
  (source_type = 'RECORD' AND app_id IS NOT NULL AND (record_id IS NOT NULL OR purpose = 'import'))
  OR (source_type IN ('SYSTEM', 'SPACE', 'PEOPLE') AND app_id IS NULL AND record_id IS NULL AND event_id IS NULL)
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_dedup_check";
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_dedup_check" CHECK (
  ("source_type" = 'RECORD' AND "dedup_key" IS NULL)
  OR ("source_type" IN ('SYSTEM', 'SPACE', 'PEOPLE') AND "source_event_id" IS NOT NULL AND "dedup_key" IS NOT NULL AND "event_type" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "people_posts" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "author_id" uuid NOT NULL,
  "body" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "deleted_at" timestamp with time zone,
  CONSTRAINT "people_posts_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "people_posts_author_fk" FOREIGN KEY ("tenant_id","author_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE CASCADE,
  CONSTRAINT "people_posts_body_check" CHECK (char_length("body") BETWEEN 1 AND 4000)
);
--> statement-breakpoint
ALTER TABLE "people_posts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "people_posts" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "people_posts" TO suzubase_runtime;
--> statement-breakpoint
CREATE INDEX "people_posts_timeline_idx" ON "people_posts" ("tenant_id","created_at" DESC,"id" DESC);
--> statement-breakpoint
CREATE INDEX "people_posts_author_idx" ON "people_posts" ("tenant_id","author_id","created_at" DESC,"id" DESC);
--> statement-breakpoint
CREATE TABLE "people_post_mentions" (
  "tenant_id" uuid NOT NULL,
  "post_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  CONSTRAINT "people_post_mentions_pkey" PRIMARY KEY ("tenant_id","post_id","user_id"),
  CONSTRAINT "people_post_mentions_post_fk" FOREIGN KEY ("tenant_id","post_id") REFERENCES "public"."people_posts"("tenant_id","id") ON DELETE CASCADE,
  CONSTRAINT "people_post_mentions_user_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE "people_post_mentions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "people_post_mentions" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "people_post_mentions" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "people_comments" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "post_id" uuid NOT NULL,
  "author_id" uuid NOT NULL,
  "body" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "deleted_at" timestamp with time zone,
  CONSTRAINT "people_comments_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "people_comments_post_fk" FOREIGN KEY ("tenant_id","post_id") REFERENCES "public"."people_posts"("tenant_id","id") ON DELETE CASCADE,
  CONSTRAINT "people_comments_author_fk" FOREIGN KEY ("tenant_id","author_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE CASCADE,
  CONSTRAINT "people_comments_body_check" CHECK (char_length("body") BETWEEN 1 AND 4000)
);
--> statement-breakpoint
ALTER TABLE "people_comments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "people_comments" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "people_comments" TO suzubase_runtime;
--> statement-breakpoint
CREATE INDEX "people_comments_post_idx" ON "people_comments" ("tenant_id","post_id","created_at","id");
--> statement-breakpoint
CREATE TABLE "people_comment_mentions" (
  "tenant_id" uuid NOT NULL,
  "comment_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  CONSTRAINT "people_comment_mentions_pkey" PRIMARY KEY ("tenant_id","comment_id","user_id"),
  CONSTRAINT "people_comment_mentions_comment_fk" FOREIGN KEY ("tenant_id","comment_id") REFERENCES "public"."people_comments"("tenant_id","id") ON DELETE CASCADE,
  CONSTRAINT "people_comment_mentions_user_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE "people_comment_mentions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "people_comment_mentions" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "people_comment_mentions" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "people_likes" (
  "tenant_id" uuid NOT NULL,
  "post_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "people_likes_pkey" PRIMARY KEY ("tenant_id","post_id","user_id"),
  CONSTRAINT "people_likes_post_fk" FOREIGN KEY ("tenant_id","post_id") REFERENCES "public"."people_posts"("tenant_id","id") ON DELETE CASCADE,
  CONSTRAINT "people_likes_user_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE "people_likes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "people_likes" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "people_likes" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "people_follows" (
  "tenant_id" uuid NOT NULL,
  "follower_id" uuid NOT NULL,
  "followee_id" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "people_follows_pkey" PRIMARY KEY ("tenant_id","follower_id","followee_id"),
  CONSTRAINT "people_follows_follower_fk" FOREIGN KEY ("tenant_id","follower_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE CASCADE,
  CONSTRAINT "people_follows_followee_fk" FOREIGN KEY ("tenant_id","followee_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE CASCADE,
  CONSTRAINT "people_follows_no_self_check" CHECK ("follower_id" <> "followee_id")
);
--> statement-breakpoint
ALTER TABLE "people_follows" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "people_follows" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "people_follows" TO suzubase_runtime;
--> statement-breakpoint
CREATE INDEX "people_follows_followee_idx" ON "people_follows" ("tenant_id","followee_id");
--> statement-breakpoint
CREATE TABLE "people_files" (
  "tenant_id" uuid NOT NULL,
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
  CONSTRAINT "people_files_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "people_files_uploader_fk" FOREIGN KEY ("tenant_id","uploaded_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE "people_files" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "people_files" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "people_files" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "people_conversations" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "user_a_id" uuid NOT NULL,
  "user_b_id" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_message_at" timestamp with time zone,
  CONSTRAINT "people_conversations_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "people_conversations_pair_unique" UNIQUE ("tenant_id","user_a_id","user_b_id"),
  CONSTRAINT "people_conversations_order_check" CHECK ("user_a_id" < "user_b_id"),
  CONSTRAINT "people_conversations_a_fk" FOREIGN KEY ("tenant_id","user_a_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE CASCADE,
  CONSTRAINT "people_conversations_b_fk" FOREIGN KEY ("tenant_id","user_b_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE "people_conversations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "people_conversations" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "people_conversations" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "people_messages" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "conversation_id" uuid NOT NULL,
  "sender_id" uuid NOT NULL,
  "body" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "people_messages_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "people_messages_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."people_conversations"("tenant_id","id") ON DELETE CASCADE,
  CONSTRAINT "people_messages_sender_fk" FOREIGN KEY ("tenant_id","sender_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE CASCADE,
  CONSTRAINT "people_messages_body_check" CHECK (char_length("body") BETWEEN 1 AND 4000)
);
--> statement-breakpoint
ALTER TABLE "people_messages" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "people_messages" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "people_messages" TO suzubase_runtime;
--> statement-breakpoint
CREATE INDEX "people_messages_thread_idx" ON "people_messages" ("tenant_id","conversation_id","created_at" DESC,"id" DESC);
--> statement-breakpoint
CREATE TABLE "people_message_attachments" (
  "tenant_id" uuid NOT NULL,
  "file_id" uuid NOT NULL,
  "conversation_id" uuid,
  "message_id" uuid,
  "uploaded_by" uuid NOT NULL,
  "state" text DEFAULT 'staged' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "activated_at" timestamp with time zone,
  "released_at" timestamp with time zone,
  CONSTRAINT "people_message_attachments_pkey" PRIMARY KEY ("tenant_id","file_id"),
  CONSTRAINT "people_message_attachments_file_fk" FOREIGN KEY ("tenant_id","file_id") REFERENCES "public"."people_files"("tenant_id","id") ON DELETE CASCADE,
  CONSTRAINT "people_message_attachments_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."people_conversations"("tenant_id","id") ON DELETE CASCADE,
  CONSTRAINT "people_message_attachments_message_fk" FOREIGN KEY ("tenant_id","message_id") REFERENCES "public"."people_messages"("tenant_id","id") ON DELETE CASCADE,
  CONSTRAINT "people_message_attachments_uploader_fk" FOREIGN KEY ("tenant_id","uploaded_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE CASCADE,
  CONSTRAINT "people_message_attachments_state_check" CHECK ("state" IN ('staged','active','released'))
);
--> statement-breakpoint
ALTER TABLE "people_message_attachments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "people_message_attachments" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "people_message_attachments" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "people_message_hides" (
  "tenant_id" uuid NOT NULL,
  "conversation_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "hidden_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "people_message_hides_pkey" PRIMARY KEY ("tenant_id","conversation_id","user_id"),
  CONSTRAINT "people_message_hides_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."people_conversations"("tenant_id","id") ON DELETE CASCADE,
  CONSTRAINT "people_message_hides_user_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE "people_message_hides" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "people_message_hides" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "people_message_hides" TO suzubase_runtime;
