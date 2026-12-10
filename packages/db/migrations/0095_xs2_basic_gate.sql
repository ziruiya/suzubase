-- Batch2-A seg4 X-S2: BASIC authentication as a perimeter access gate.
--
-- Positioning (frozen): a SHARED-SECRET perimeter gate in front of the
-- human ingress. It is NOT user authentication (no identity, no session is
-- ever derived from it) and NOT a replacement for an OAuth password grant.
-- Users still sign in through the normal session mechanism after passing
-- it. See docs/secure-access.md, BASIC section.
--
-- The secret is system-generated (256 random bits), shown exactly once at
-- generation / rotation, and only its salted scrypt hash is stored here.
-- No plaintext column exists. secret_id identifies the current secret
-- generation (rotation changes it; in-process verification caches are keyed
-- by it). Revocation clears the hash and turns the gate off.
CREATE TABLE "tenant_basic_gates" (
  "tenant_id" uuid PRIMARY KEY NOT NULL,
  "enabled" boolean DEFAULT false NOT NULL,
  "secret_hash" text,
  "secret_id" uuid,
  "secret_created_at" timestamp with time zone,
  "secret_created_by" uuid,
  "version" integer DEFAULT 0 NOT NULL,
  "updated_by" uuid,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "tenant_basic_gates_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  -- An enabled gate always has a secret.
  CONSTRAINT "tenant_basic_gates_enabled_check" CHECK (NOT "enabled" OR "secret_hash" IS NOT NULL),
  -- Secret columns are set and cleared together.
  CONSTRAINT "tenant_basic_gates_secret_check" CHECK (
    ("secret_hash" IS NULL) = ("secret_id" IS NULL) AND ("secret_hash" IS NULL) = ("secret_created_at" IS NULL)),
  -- Only the strong-hash encoding is storable (scrypt$N$r$p$salt$hash,
  -- base64url): a plaintext or fast-hash value cannot be written.
  CONSTRAINT "tenant_basic_gates_hash_check" CHECK (
    "secret_hash" IS NULL OR "secret_hash" ~ '^scrypt\$[0-9]+\$[0-9]+\$[0-9]+\$[A-Za-z0-9_-]{22,}\$[A-Za-z0-9_-]{43,}$')
);
--> statement-breakpoint
ALTER TABLE tenant_basic_gates ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON tenant_basic_gates TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON tenant_basic_gates TO suzubase_runtime;
