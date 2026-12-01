-- SGA-CODE-04: principal_type='system' is rejected explicitly inside the
-- authentication functions themselves, so even an erroneously created
-- credential / membership / token row for a system principal can never
-- authenticate. (The application layer checks the same condition as
-- defense in depth; see authentication.is_system_principal below.)
CREATE OR REPLACE FUNCTION authentication.verify_login(login_identifier text, login_password text)
RETURNS TABLE (tenant_id uuid, user_id uuid, session_version integer)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH candidates AS MATERIALIZED (
    SELECT c.tenant_id, c.user_id, c.password_hash, m.session_version
    FROM authentication.login_credentials c
    JOIN public.tenant_members m USING (tenant_id, user_id)
    JOIN public.users u ON u.tenant_id = c.tenant_id AND u.id = c.user_id
    WHERE m.disabled_at IS NULL AND u.principal_type <> 'system' AND (c.email = login_identifier OR u.login_name = login_identifier)
  ), matches AS MATERIALIZED (
    SELECT c.tenant_id, c.user_id, c.session_version FROM candidates c
    WHERE c.password_hash = authentication.crypt(
      encode(authentication.digest(login_password, 'sha256'), 'hex'), c.password_hash
    )
    LIMIT 2
  )
  SELECT m.tenant_id, m.user_id, m.session_version FROM matches m
  WHERE (SELECT count(*) FROM matches) = 1;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.verify_login(text, text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.verify_login(text, text) TO suzubase_runtime;--> statement-breakpoint
CREATE OR REPLACE FUNCTION authentication.find_login_account(p_email text)
RETURNS TABLE (tenant_id uuid, user_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = authentication, public AS $$
  SELECT c.tenant_id, c.user_id FROM authentication.login_credentials c
  JOIN public.users u ON u.tenant_id = c.tenant_id AND u.id = c.user_id
  WHERE c.email = p_email AND u.principal_type <> 'system'
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.find_login_account(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.find_login_account(text) TO suzubase_runtime;--> statement-breakpoint
DROP FUNCTION authentication.verify_api_token(text);--> statement-breakpoint
CREATE FUNCTION authentication.verify_api_token(lookup_hash text)
RETURNS TABLE (tenant_id uuid, user_id uuid, app_id uuid, actions jsonb, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT a.tenant_id, a.issued_by, a.app_id, a.actions, a.id
  FROM authentication.api_tokens a
  JOIN public.tenant_members m ON m.tenant_id = a.tenant_id AND m.user_id = a.issued_by
  JOIN public.users u ON u.tenant_id = a.tenant_id AND u.id = a.issued_by
  JOIN public.apps ap ON ap.tenant_id = a.tenant_id AND ap.id = a.app_id
  WHERE a.secret_hash = lookup_hash AND a.revoked_at IS NULL AND m.disabled_at IS NULL AND ap.deleted_at IS NULL
    AND u.principal_type <> 'system'
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.verify_api_token(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.verify_api_token(text) TO suzubase_runtime;--> statement-breakpoint
CREATE OR REPLACE FUNCTION authentication.verify_migration_token(lookup_hash text)
RETURNS TABLE (tenant_id uuid, user_id uuid, import_job_id uuid, target_app_id uuid, expires_at timestamp with time zone)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT t.tenant_id, t.issued_by, t.import_job_id, COALESCE(t.target_app_id, j.target_app_id), t.expires_at
  FROM authentication.migration_tokens t
  JOIN public.import_jobs j ON j.tenant_id = t.tenant_id AND j.id = t.import_job_id
  JOIN public.tenant_members m ON m.tenant_id = t.tenant_id AND m.user_id = t.issued_by
  JOIN public.users u ON u.tenant_id = t.tenant_id AND u.id = t.issued_by
  WHERE t.secret_hash = lookup_hash AND t.revoked_at IS NULL AND t.expires_at > now()
    AND m.disabled_at IS NULL
    AND u.principal_type <> 'system'
    AND j.status NOT IN ('activated', 'failed', 'cancelled')
    AND (t.target_app_id IS NULL OR j.target_app_id IS NULL OR t.target_app_id = j.target_app_id)
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.verify_migration_token(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.verify_migration_token(text) TO suzubase_runtime;--> statement-breakpoint
-- Helper for the application layer's explicit checks: the runtime role
-- cannot SELECT public.users outside a tenant transaction (RLS), so the
-- principal-type lookup itself runs as a definer function. It returns
-- only a boolean and leaks nothing else about the principal.
CREATE FUNCTION authentication.is_system_principal(p_tenant_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.tenant_id = p_tenant_id AND u.id = p_user_id AND u.principal_type = 'system'
  );
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.is_system_principal(uuid, uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.is_system_principal(uuid, uuid) TO suzubase_runtime;
