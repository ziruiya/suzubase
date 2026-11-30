-- R6-6A elevate governance: elevation memberships carry provenance + expiry.
ALTER TABLE "space_members" ADD COLUMN "via_elevation" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "space_members" ADD COLUMN "elevation_expires_at" timestamp with time zone;
