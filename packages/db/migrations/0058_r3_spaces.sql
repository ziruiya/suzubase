-- R3: spaces (contract II). Space membership is an authorization boundary
-- layered into AuthorizationService.appScope; apps.space_id is app-level
-- metadata (never part of a schema version) and soft-deleting a space never
-- clears it (no ON DELETE SET NULL anywhere in this file).
CREATE TABLE "spaces" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"visibility" text DEFAULT 'public' NOT NULL,
	"cover_ref" text,
	"portal_multi_topic" boolean DEFAULT false NOT NULL,
	"lock_membership" boolean DEFAULT false NOT NULL,
	"only_admins_create_apps" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "spaces_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "spaces_visibility_check" CHECK ("visibility" IN ('public','members-only')),
	CONSTRAINT "spaces_status_check" CHECK ("status" IN ('active','deleted')),
	CONSTRAINT "spaces_deleted_consistency" CHECK (("status" = 'deleted') = ("deleted_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "spaces" ADD CONSTRAINT "spaces_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "spaces" ADD CONSTRAINT "spaces_author_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "spaces_list_idx" ON "spaces" USING btree ("tenant_id","status","created_at","id");
--> statement-breakpoint
ALTER TABLE spaces ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON spaces TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON spaces TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "space_covers" (
	"tenant_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"content_type" text NOT NULL,
	"data" bytea NOT NULL,
	"sha256" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_covers_pk" PRIMARY KEY("tenant_id","space_id"),
	CONSTRAINT "space_covers_size_check" CHECK (octet_length("data") <= 5242880)
);
--> statement-breakpoint
ALTER TABLE "space_covers" ADD CONSTRAINT "space_covers_space_fk" FOREIGN KEY ("tenant_id","space_id") REFERENCES "public"."spaces"("tenant_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE space_covers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON space_covers TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON space_covers TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "space_members" (
	"tenant_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"include_descendants" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_members_pk" PRIMARY KEY("tenant_id","space_id","subject_kind","subject_id"),
	CONSTRAINT "space_members_subject_kind_check" CHECK ("subject_kind" IN ('user','organization','group')),
	CONSTRAINT "space_members_role_check" CHECK ("role" IN ('admin','member'))
);
--> statement-breakpoint
ALTER TABLE "space_members" ADD CONSTRAINT "space_members_space_fk" FOREIGN KEY ("tenant_id","space_id") REFERENCES "public"."spaces"("tenant_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "space_members_subject_idx" ON "space_members" USING btree ("tenant_id","subject_kind","subject_id");
--> statement-breakpoint
ALTER TABLE space_members ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON space_members TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON space_members TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "space_id" uuid;
--> statement-breakpoint
ALTER TABLE "apps" ADD CONSTRAINT "apps_space_fk" FOREIGN KEY ("tenant_id","space_id") REFERENCES "public"."spaces"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "apps_space_idx" ON "apps" USING btree ("tenant_id","space_id");
--> statement-breakpoint
GRANT UPDATE (space_id) ON apps TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "space_topics" (
	"tenant_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "space_topics_pk" PRIMARY KEY("tenant_id","space_id","id")
);
--> statement-breakpoint
ALTER TABLE "space_topics" ADD CONSTRAINT "space_topics_space_fk" FOREIGN KEY ("tenant_id","space_id") REFERENCES "public"."spaces"("tenant_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "space_topics" ADD CONSTRAINT "space_topics_author_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "space_topics_one_default_idx" ON "space_topics" USING btree ("tenant_id","space_id") WHERE "is_default" AND "archived_at" IS NULL;
--> statement-breakpoint
ALTER TABLE space_topics ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON space_topics TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON space_topics TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "space_topic_posts" (
	"tenant_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"topic_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"author_id" uuid NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "space_topic_posts_pk" PRIMARY KEY("tenant_id","space_id","topic_id","id")
);
--> statement-breakpoint
ALTER TABLE "space_topic_posts" ADD CONSTRAINT "space_topic_posts_topic_fk" FOREIGN KEY ("tenant_id","space_id","topic_id") REFERENCES "public"."space_topics"("tenant_id","space_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "space_topic_posts" ADD CONSTRAINT "space_topic_posts_author_fk" FOREIGN KEY ("tenant_id","author_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "space_topic_posts_list_idx" ON "space_topic_posts" USING btree ("tenant_id","space_id","topic_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);
--> statement-breakpoint
ALTER TABLE space_topic_posts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON space_topic_posts TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON space_topic_posts TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "space_topic_reactions" (
	"tenant_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"topic_id" uuid NOT NULL,
	"post_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"emoji" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_topic_reactions_pk" PRIMARY KEY("tenant_id","post_id","user_id","emoji")
);
--> statement-breakpoint
ALTER TABLE "space_topic_reactions" ADD CONSTRAINT "space_topic_reactions_post_fk" FOREIGN KEY ("tenant_id","space_id","topic_id","post_id") REFERENCES "public"."space_topic_posts"("tenant_id","space_id","topic_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "space_topic_reactions" ADD CONSTRAINT "space_topic_reactions_user_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE space_topic_reactions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON space_topic_reactions TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON space_topic_reactions TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "space_audit_events" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"space_id" uuid,
	"app_id" uuid,
	"actor_id" uuid NOT NULL,
	"action" text NOT NULL,
	"details" jsonb DEFAULT '{}' NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_audit_events_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE INDEX "space_audit_events_space_idx" ON "space_audit_events" USING btree ("tenant_id","space_id","occurred_at" DESC NULLS LAST);
--> statement-breakpoint
ALTER TABLE space_audit_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON space_audit_events TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT ON space_audit_events TO suzubase_runtime;
--> statement-breakpoint
-- Space topic "notify" posts land in the notifications table as a third
-- source kind (no app/record/event link; payload carries space/topic ids).
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_source_type_check";
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_source_type_check"
  CHECK ("source_type" IN ('RECORD', 'SYSTEM', 'SPACE'));
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_record_source_check";
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_record_source_check"
  CHECK (
    ("source_type" = 'RECORD' AND "app_id" IS NOT NULL AND "record_id" IS NOT NULL)
    OR
    ("source_type" IN ('SYSTEM', 'SPACE') AND "app_id" IS NULL AND "record_id" IS NULL AND "event_id" IS NULL)
  );
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_dedup_check";
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_dedup_check"
  CHECK (
    ("source_type" = 'RECORD' AND "dedup_key" IS NULL)
    OR
    ("source_type" = 'SYSTEM' AND "source_event_id" IS NOT NULL AND "dedup_key" IS NOT NULL AND "event_type" IS NOT NULL)
    OR
    ("source_type" = 'SPACE' AND "source_event_id" IS NOT NULL AND "dedup_key" IS NOT NULL AND "event_type" IS NOT NULL)
  );
--> statement-breakpoint
ALTER TABLE "automation_rules" ADD COLUMN "auth_paused_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "automation_rules" ADD COLUMN "auth_pause_reason" text;
--> statement-breakpoint
GRANT UPDATE (auth_paused_at, auth_pause_reason) ON automation_rules TO suzubase_runtime;

-- R3: automation authorization latch writes two new audit actions.
ALTER TABLE automation_audit_events DROP CONSTRAINT automation_audit_events_action_check;
ALTER TABLE automation_audit_events ADD CONSTRAINT automation_audit_events_action_check
  CHECK (action IN (
    'RULE_CREATED','RULE_UPDATED','RULE_ARCHIVED','GRANT_APPROVED','GRANT_REVOKED',
    'PREFLIGHT','PUBLISHED','ENABLED','DISABLED',
    'RATE_LIMITED','BACKLOG_LIMITED','CHAIN_PAUSED','CHAIN_RESUMED',
    'MANUAL_RUN','RUN_RETRIED','RUN_HISTORY_PRUNED','SCHEDULE_BACKLOG_ALERT',
    'SCHEDULE_MISSED_ALERT','WEBHOOK_DELIVERY_RESEND',
    'AUTHORIZATION_PAUSED','AUTHORIZATION_RESUMED'
  ));
