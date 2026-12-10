-- Batch2-A seg1 X-S3: tenant password policy (independent policy fields,
-- separate member / administrator sets), real password_changed_at,
-- must-change marker, and credential-scoped password history.
--
-- Policy storage. The two pre-existing columns stay as the member policy
-- (password_minimum / password_complexity); their DEFAULTS move to the new
-- baseline (15 / complexity off) for tenants created from now on. Stored
-- values of existing tenants are NOT rewritten.
ALTER TABLE "tenants" ALTER COLUMN "password_minimum" SET DEFAULT 15;
--> statement-breakpoint
ALTER TABLE "tenants" ALTER COLUMN "password_complexity" SET DEFAULT false;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "password_forbid_login_name" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "password_max_age_days" integer;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "password_history" integer DEFAULT 5 NOT NULL;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "admin_password_minimum" integer DEFAULT 15 NOT NULL;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "admin_password_complexity" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "admin_password_forbid_login_name" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "admin_password_max_age_days" integer;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "admin_password_history" integer DEFAULT 5 NOT NULL;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "password_expiry_grace_until" timestamp with time zone;
--> statement-breakpoint
-- Existing tenants: the administrator set starts equal to the tenant's
-- current stored member policy, so no existing tenant is put into an
-- "administrator weaker than member" state by this migration.
UPDATE "tenants" SET "admin_password_minimum" = "password_minimum",
  "admin_password_complexity" = "password_complexity";
--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_password_policy_check" CHECK (
  "password_minimum" BETWEEN 8 AND 128 AND "admin_password_minimum" BETWEEN 8 AND 128
  AND "password_history" BETWEEN 0 AND 24 AND "admin_password_history" BETWEEN 0 AND 24
  AND ("password_max_age_days" IS NULL OR "password_max_age_days" BETWEEN 1 AND 3650)
  AND ("admin_password_max_age_days" IS NULL OR "admin_password_max_age_days" BETWEEN 1 AND 3650)
);
--> statement-breakpoint
GRANT UPDATE (password_forbid_login_name, password_max_age_days, password_history,
  admin_password_minimum, admin_password_complexity, admin_password_forbid_login_name,
  admin_password_max_age_days, admin_password_history, password_expiry_grace_until) ON tenants TO suzubase_runtime;
--> statement-breakpoint
-- Credential state. Existing rows are backfilled with the migration time
-- (the column default evaluates once for the ADD COLUMN rewrite).
ALTER TABLE "authentication"."login_credentials" ADD COLUMN "password_changed_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
ALTER TABLE "authentication"."login_credentials" ADD COLUMN "must_change_password" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
GRANT SELECT (password_changed_at, must_change_password), UPDATE (password_changed_at, must_change_password)
  ON authentication.login_credentials TO suzubase_runtime;
--> statement-breakpoint
-- Password history: bcrypt hashes only (the same crypt() form as
-- login_credentials.password_hash). The runtime role has NO privilege on
-- this table at all; it is reachable only through the two SECURITY
-- DEFINER functions below, which answer "is this candidate one of the
-- last N" and "append current + prune". There is no read path.
CREATE TABLE "authentication"."password_history" (
  "tenant_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "seq" bigint GENERATED ALWAYS AS IDENTITY,
  "password_hash" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  CONSTRAINT "password_history_pk" PRIMARY KEY ("tenant_id","user_id","seq"),
  CONSTRAINT "password_history_bcrypt_check" CHECK ("password_hash" LIKE '$2%'),
  CONSTRAINT "password_history_credential_fk" FOREIGN KEY ("tenant_id","user_id")
    REFERENCES "authentication"."login_credentials"("tenant_id","user_id") ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE authentication.password_history ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON authentication.password_history FROM PUBLIC;
--> statement-breakpoint
-- Every existing credential's current hash becomes its first generation.
INSERT INTO authentication.password_history (tenant_id, user_id, password_hash)
SELECT tenant_id, user_id, password_hash FROM authentication.login_credentials
WHERE password_hash LIKE '$2%';
--> statement-breakpoint
CREATE FUNCTION authentication.password_in_history(p_tenant uuid, p_user uuid, p_password text, p_depth integer)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM (
      SELECT h.password_hash FROM authentication.password_history h
      WHERE h.tenant_id = p_tenant AND h.user_id = p_user
        AND p_tenant = nullif(current_setting('suzubase.tenant_id', true), '')::uuid
      ORDER BY h.seq DESC
      LIMIT greatest(least(p_depth, 24), 0)
    ) recent
    WHERE recent.password_hash = authentication.crypt(
      encode(authentication.digest(p_password, 'sha256'), 'hex'), recent.password_hash)
  );
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.password_in_history(uuid, uuid, text, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.password_in_history(uuid, uuid, text, integer) TO suzubase_runtime;
--> statement-breakpoint
-- Append the credential's CURRENT hash as the newest generation, then
-- delete every generation beyond p_keep. Returns the number deleted.
CREATE FUNCTION authentication.record_password_history(p_tenant uuid, p_user uuid, p_keep integer)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_deleted integer;
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('suzubase.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant context mismatch' USING ERRCODE = '42501';
  END IF;
  INSERT INTO authentication.password_history (tenant_id, user_id, password_hash)
  SELECT c.tenant_id, c.user_id, c.password_hash FROM authentication.login_credentials c
  WHERE c.tenant_id = p_tenant AND c.user_id = p_user;
  DELETE FROM authentication.password_history h
  WHERE h.tenant_id = p_tenant AND h.user_id = p_user AND h.seq NOT IN (
    SELECT k.seq FROM authentication.password_history k
    WHERE k.tenant_id = p_tenant AND k.user_id = p_user
    ORDER BY k.seq DESC LIMIT greatest(least(p_keep, 24), 0)
  );
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.record_password_history(uuid, uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.record_password_history(uuid, uuid, integer) TO suzubase_runtime;
