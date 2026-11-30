-- R4: portal composition layer (contract III). Layout documents live in
-- portal_versions.pages and are never an authorization source. Published
-- versions are immutable; rollback copies a SUPERSEDED version into a new
-- PUBLISHED row (v3 M-03). Topic posts gain structured app embeds.
CREATE TABLE "portals" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'custom' NOT NULL,
	"current_published_version" integer,
	"current_draft_version" integer,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "portals_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "portals_kind_check" CHECK ("kind" IN ('home', 'custom'))
);
--> statement-breakpoint
ALTER TABLE "portals" ADD CONSTRAINT "portals_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "portals" ADD CONSTRAINT "portals_author_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "portals_one_home_idx" ON "portals" ("tenant_id") WHERE "kind" = 'home' AND "archived_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "portals_list_idx" ON "portals" ("tenant_id","archived_at","created_at","id");
--> statement-breakpoint
ALTER TABLE portals ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON portals TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON portals TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "portal_versions" (
	"tenant_id" uuid NOT NULL,
	"portal_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"layout_schema_version" integer DEFAULT 1 NOT NULL,
	"pages" jsonb NOT NULL,
	"source_version" integer,
	"base_published_version" integer,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "portal_versions_tenant_id_portal_id_version_pk" PRIMARY KEY("tenant_id","portal_id","version"),
	CONSTRAINT "portal_versions_status_check" CHECK ("status" IN ('DRAFT', 'PUBLISHED', 'SUPERSEDED'))
);
--> statement-breakpoint
ALTER TABLE "portal_versions" ADD CONSTRAINT "portal_versions_portal_fk" FOREIGN KEY ("tenant_id","portal_id") REFERENCES "public"."portals"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "portal_versions" ADD CONSTRAINT "portal_versions_author_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "portal_versions_status_idx" ON "portal_versions" ("tenant_id","portal_id","status","version" DESC);
--> statement-breakpoint
ALTER TABLE portal_versions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON portal_versions TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON portal_versions TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "portal_audit_events" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"portal_id" uuid,
	"actor_id" uuid NOT NULL,
	"action" text NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "portal_audit_events_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "portal_audit_events" ADD CONSTRAINT "portal_audit_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "portal_audit_events_portal_idx" ON "portal_audit_events" ("tenant_id","portal_id","occurred_at" DESC);
--> statement-breakpoint
ALTER TABLE portal_audit_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON portal_audit_events TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON portal_audit_events TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "space_topic_posts" ADD COLUMN "embeds" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
-- R1 fixed shell -> R4 home portal seed (contract III migration clause).
-- Idempotent: tenants that already have a home portal are skipped, and a
-- tenant without any member cannot satisfy the author FK and is skipped
-- (the service-level ensure creates it lazily once a member exists).
INSERT INTO "portals" ("tenant_id", "id", "name", "kind", "current_published_version", "created_by")
SELECT t."id", gen_random_uuid(), 'Home', 'home', 1, m."user_id"
FROM "tenants" t
JOIN LATERAL (
  SELECT tm."user_id" FROM "tenant_members" tm
  WHERE tm."tenant_id" = t."id" AND tm."disabled_at" IS NULL
  ORDER BY tm."is_admin" DESC, tm."user_id"
  LIMIT 1
) m ON true
WHERE NOT EXISTS (SELECT 1 FROM "portals" p WHERE p."tenant_id" = t."id" AND p."kind" = 'home');
--> statement-breakpoint
INSERT INTO "portal_versions" ("tenant_id", "portal_id", "version", "status", "layout_schema_version", "pages", "created_by", "published_at")
SELECT p."tenant_id", p."id", 1, 'PUBLISHED', 1,
  '[{"id":"home","title":"Home","widgets":[
    {"instanceId":"home-announcements","typeId":"announcements","config":{"limit":10},"layout":{"x":0,"y":0,"w":12,"h":4}},
    {"instanceId":"home-process-inbox","typeId":"process-inbox","config":{"limit":20},"layout":{"x":0,"y":4,"w":6,"h":5}},
    {"instanceId":"home-notifications","typeId":"notifications","config":{"limit":10},"layout":{"x":6,"y":4,"w":6,"h":5}},
    {"instanceId":"home-space-list","typeId":"space-list","config":{},"layout":{"x":0,"y":9,"w":12,"h":4}},
    {"instanceId":"home-app-grid","typeId":"app-grid","config":{"showCreate":true},"layout":{"x":0,"y":13,"w":12,"h":6}}
  ]}]'::jsonb,
  p."created_by", now()
FROM "portals" p
WHERE p."kind" = 'home' AND p."current_published_version" = 1
  AND NOT EXISTS (SELECT 1 FROM "portal_versions" v WHERE v."tenant_id" = p."tenant_id" AND v."portal_id" = p."id" AND v."version" = 1);
