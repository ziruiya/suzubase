-- B2-G X-W6: Web Push. Browser subscriptions are per member; the
-- subscription switch lives in the member's notification preferences and
-- defaults OFF (explicit opt-in only). Delivery state rides its own
-- table (the siem_deliveries precedent), never the notifications row:
-- the push worker scans notifications rows downstream of every insert
-- path (the planner merge point plus the direct insert sites) and fans
-- out one delivery per active subscription.
CREATE TABLE "push_subscriptions" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL,
  "endpoint" text NOT NULL,
  "p256dh" text NOT NULL,
  "auth" text NOT NULL,
  "user_agent" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "push_subscriptions_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "push_subscriptions_endpoint_unique" UNIQUE ("tenant_id","endpoint"),
  CONSTRAINT "push_subscriptions_member_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE CASCADE,
  CONSTRAINT "push_subscriptions_endpoint_check" CHECK (char_length("endpoint") BETWEEN 1 AND 2048),
  CONSTRAINT "push_subscriptions_key_check" CHECK (char_length("p256dh") BETWEEN 1 AND 256 AND char_length("auth") BETWEEN 1 AND 128)
);
--> statement-breakpoint
ALTER TABLE "push_subscriptions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "push_subscriptions" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "push_subscriptions" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "push_deliveries" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "subscription_id" uuid NOT NULL,
  "notification_id" uuid NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
  "claim_until" timestamp with time zone,
  "last_error" text,
  "last_http_status" integer,
  "sent_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "push_deliveries_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "push_deliveries_subscription_fk" FOREIGN KEY ("tenant_id","subscription_id") REFERENCES "public"."push_subscriptions"("tenant_id","id") ON DELETE CASCADE,
  CONSTRAINT "push_deliveries_notification_fk" FOREIGN KEY ("tenant_id","notification_id") REFERENCES "public"."notifications"("tenant_id","id") ON DELETE CASCADE,
  CONSTRAINT "push_deliveries_unique" UNIQUE ("tenant_id","subscription_id","notification_id"),
  CONSTRAINT "push_deliveries_status_check" CHECK ("status" IN ('pending', 'sending', 'sent', 'dead', 'permanent_failure')),
  CONSTRAINT "push_deliveries_attempts_check" CHECK ("attempts" >= 0)
);
--> statement-breakpoint
CREATE INDEX "push_deliveries_due_idx" ON "push_deliveries" ("tenant_id", "status", "next_attempt_at");
--> statement-breakpoint
CREATE INDEX "push_deliveries_notification_idx" ON "push_deliveries" ("tenant_id", "notification_id");
--> statement-breakpoint
ALTER TABLE "push_deliveries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "push_deliveries" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "push_deliveries" TO suzubase_runtime;
