-- 0088: L3 version birth-certificate trigger (HOTFIX-DESIGN §5A L3, R3A-FIX2 §4/§6).
-- Every new app_versions row must be preceded, in the same transaction, by a
-- birth event in space_audit_events ('app-version.built' or
-- 'app-version.imported') for the same (tenant_id, app_id, version), and the
-- row's migration_report must be consistent with the migrationReport state
-- declared in that event's manifest:
--   built    -> state must be 'none' and migration_report IS NULL
--   imported -> 'none'   => migration_report IS NULL
--               'source' => jsonb object whose md5(migration_report::text)
--                           equals the declared hash
-- jsonb 'null' is never a legal state. Existing rows are unaffected
-- (BEFORE INSERT only).
CREATE OR REPLACE FUNCTION public.app_versions_0088_birth_certificate_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_action text;
  v_details jsonb;
  v_state text;
  v_hash text;
BEGIN
  SELECT e.action, e.details
    INTO v_action, v_details
    FROM public.space_audit_events e
   WHERE e.tenant_id = NEW.tenant_id
     AND e.app_id = NEW.app_id
     AND e.action IN ('app-version.built', 'app-version.imported')
     AND e.details ->> 'version' = NEW.version::text
   ORDER BY CASE e.action WHEN 'app-version.built' THEN 0 ELSE 1 END
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'app_versions birth certificate missing: no app-version.built/app-version.imported event for tenant % app % version % in this transaction',
      NEW.tenant_id, NEW.app_id, NEW.version
      USING ERRCODE = 'raise_exception';
  END IF;

  v_state := v_details -> 'migrationReport' ->> 'state';
  v_hash := v_details -> 'migrationReport' ->> 'hash';

  IF v_state IS NULL THEN
    RAISE EXCEPTION 'app_versions birth certificate for tenant % app % version % declares no migrationReport state',
      NEW.tenant_id, NEW.app_id, NEW.version
      USING ERRCODE = 'raise_exception';
  END IF;

  IF NEW.migration_report IS NOT NULL AND jsonb_typeof(NEW.migration_report) = 'null' THEN
    RAISE EXCEPTION 'app_versions migration_report jsonb ''null'' is not a legal state (tenant % app % version %)',
      NEW.tenant_id, NEW.app_id, NEW.version
      USING ERRCODE = 'raise_exception';
  END IF;

  IF v_action = 'app-version.built' THEN
    IF v_state <> 'none' THEN
      RAISE EXCEPTION 'app-version.built must declare migrationReport state ''none'' (got ''%'') for tenant % app % version %',
        v_state, NEW.tenant_id, NEW.app_id, NEW.version
        USING ERRCODE = 'raise_exception';
    END IF;
    IF NEW.migration_report IS NOT NULL THEN
      RAISE EXCEPTION 'app_versions migration_report must be SQL NULL when birth event declares state ''none'' (tenant % app % version %)',
        NEW.tenant_id, NEW.app_id, NEW.version
        USING ERRCODE = 'raise_exception';
    END IF;
  ELSIF v_action = 'app-version.imported' THEN
    IF v_state = 'none' THEN
      IF NEW.migration_report IS NOT NULL THEN
        RAISE EXCEPTION 'app_versions migration_report must be SQL NULL when birth event declares state ''none'' (tenant % app % version %)',
          NEW.tenant_id, NEW.app_id, NEW.version
          USING ERRCODE = 'raise_exception';
      END IF;
    ELSIF v_state = 'source' THEN
      IF NEW.migration_report IS NULL OR jsonb_typeof(NEW.migration_report) <> 'object' THEN
        RAISE EXCEPTION 'app_versions migration_report must be a jsonb object when birth event declares state ''source'' (tenant % app % version %)',
          NEW.tenant_id, NEW.app_id, NEW.version
          USING ERRCODE = 'raise_exception';
      END IF;
      IF v_hash IS NULL OR md5(NEW.migration_report::text) <> v_hash THEN
        RAISE EXCEPTION 'app_versions migration_report hash mismatch against birth event declaration (tenant % app % version %)',
          NEW.tenant_id, NEW.app_id, NEW.version
          USING ERRCODE = 'raise_exception';
      END IF;
    ELSE
      RAISE EXCEPTION 'app-version.imported declares unknown migrationReport state ''%'' for tenant % app % version %',
        v_state, NEW.tenant_id, NEW.app_id, NEW.version
        USING ERRCODE = 'raise_exception';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER app_versions_0088_birth_certificate_trg
BEFORE INSERT ON public.app_versions
FOR EACH ROW
EXECUTE FUNCTION public.app_versions_0088_birth_certificate_guard();
