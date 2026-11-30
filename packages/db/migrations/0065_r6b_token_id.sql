-- T6: verify_api_token also returns the token id so workflow events can
-- distinguish token / issuer / action. Return-type change needs DROP first.
DROP FUNCTION authentication.verify_api_token(text);--> statement-breakpoint
CREATE FUNCTION authentication.verify_api_token(lookup_hash text)
RETURNS TABLE (tenant_id uuid, user_id uuid, app_id uuid, actions jsonb, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT a.tenant_id, a.issued_by, a.app_id, a.actions, a.id
  FROM authentication.api_tokens a
  JOIN public.tenant_members m ON m.tenant_id = a.tenant_id AND m.user_id = a.issued_by
  JOIN public.apps ap ON ap.tenant_id = a.tenant_id AND ap.id = a.app_id
  WHERE a.secret_hash = lookup_hash AND a.revoked_at IS NULL AND m.disabled_at IS NULL AND ap.deleted_at IS NULL
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.verify_api_token(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.verify_api_token(text) TO suzubase_runtime;
