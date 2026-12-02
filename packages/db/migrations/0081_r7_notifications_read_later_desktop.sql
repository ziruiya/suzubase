-- R7 wave-2 FGJ: A3 read-later marks on notifications; L7 desktop
-- notification preference on tenant members.
ALTER TABLE "notifications" ADD COLUMN "read_later_at" timestamp with time zone;
--> statement-breakpoint
GRANT UPDATE (read_later_at) ON "notifications" TO suzubase_runtime;
--> statement-breakpoint
ALTER TABLE "tenant_members" ADD COLUMN "notification_desktop_enabled" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
GRANT UPDATE (notification_desktop_enabled) ON "tenant_members" TO suzubase_runtime;
