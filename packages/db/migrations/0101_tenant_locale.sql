-- 0101: B2-C item 2 (X-M1-L locale three concepts).
--
-- The tenant system language (the initial language for NEW members) and
-- per-member locale snapshots: a member's language and display time
-- zone are copied from the tenant system values when the member row is
-- created and are afterwards INDEPENDENT of the tenant settings (later
-- tenant changes never rewrite existing members). The tenant system
-- time zone itself stays the single source of tenants.time_zone
-- (contract 3); there is deliberately no second time-zone field.
ALTER TABLE "tenants" ADD COLUMN "system_language" text DEFAULT 'ja' NOT NULL;
--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_system_language_check" CHECK ("system_language" IN ('ja','zh'));
--> statement-breakpoint
ALTER TABLE "tenant_members" ADD COLUMN "language" text;
--> statement-breakpoint
ALTER TABLE "tenant_members" ADD CONSTRAINT "tenant_members_language_check" CHECK ("language" IN ('ja','zh'));
--> statement-breakpoint
ALTER TABLE "tenant_members" ADD COLUMN "display_time_zone" text;
--> statement-breakpoint
GRANT UPDATE (system_language) ON "tenants" TO suzubase_runtime;
