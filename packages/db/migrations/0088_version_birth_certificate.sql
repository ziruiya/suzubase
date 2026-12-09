-- 0088: L3 version birth-certificate trigger (HOTFIX-DESIGN §5A L3, R3A-FIX2 §4/§6;
-- R2 rework M-01: real transaction binding + eight-component hash verification).
-- Every new app_versions row must be preceded, IN THE SAME TRANSACTION, by a
-- birth event in space_audit_events ('app-version.built' or
-- 'app-version.imported') for the same (tenant_id, app_id, version), and:
--
--   (M-01.1 transaction binding) the event's details.birthTxid must equal
--     txid_current()::text of the inserting transaction. This IS the
--     transaction identity: a birth event committed by an earlier
--     transaction carries that transaction's txid (necessarily different),
--     and a txid pre-fetched outside the inserting transaction differs as
--     well, so both fail closed. Timestamps, actor ids and version numbers
--     are never accepted as substitutes.
--
--   (M-01.2 eight-component manifest) the event's details.componentHashes
--     must carry all eight carried components as 64-char hex sha256
--     digests, and each digest must equal
--       encode(sha256(convert_to(suzubase_canonical_json(NEW.<column>), 'UTF8')), 'hex')
--     so a component the writer forgot (silently filled by the column's
--     empty DB default) cannot match a manifest that honestly describes
--     what was meant to be stored.
--
--   (migrationReport, unchanged from the original 0088) the row's
--     migration_report must be consistent with the migrationReport state
--     declared in the event's manifest:
--       built    -> state must be 'none' and migration_report IS NULL
--       imported -> 'none'   => migration_report IS NULL
--                   'source' => jsonb object whose md5(migration_report::text)
--                               equals the declared hash
--     jsonb 'null' is never a legal state.
--
-- Existing rows are unaffected (BEFORE INSERT only). This migration is not
-- yet released (hotfix branch only), so the function is revised in place
-- via CREATE OR REPLACE; the journal gains no new entry.
--
-- Cross-layer hash spec v2: suzubase_canonical_json(jsonb) below and
-- canonicalJson()/canonicalNumber() in apps/api/src/version-row.ts render
-- the SAME bytes for the same value:
--   objects  keys sorted by byte order (COLLATE "C"), rendered recursively
--   arrays   order preserved
--   strings  JSON escaping identical to JSON.stringify (see
--            suzubase_json_escape)
--   numbers  plain decimal, never exponent notation; the stored numeric's
--            text form is flattened (fraction trailing zeros / trailing
--            decimal point stripped; Postgres numeric already renders
--            1e21 as 1000000000000000000000, 1e-7 as 0.0000001 and -0 as 0,
--            verified on PG 16), matching the TS expansion of String(n)
--   boolean / null  literal text

CREATE OR REPLACE FUNCTION public.suzubase_json_escape(v_text text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_out text := '';
  v_ch text;
  v_code integer;
  i integer;
BEGIN
  FOR i IN 1 .. length(v_text) LOOP
    v_ch := substr(v_text, i, 1);
    v_code := ascii(v_ch);
    IF v_ch = '"' THEN
      v_out := v_out || '\"';
    ELSIF v_ch = '\' THEN
      v_out := v_out || '\\';
    ELSIF v_code = 8 THEN
      v_out := v_out || '\b';
    ELSIF v_code = 9 THEN
      v_out := v_out || '\t';
    ELSIF v_code = 10 THEN
      v_out := v_out || '\n';
    ELSIF v_code = 12 THEN
      v_out := v_out || '\f';
    ELSIF v_code = 13 THEN
      v_out := v_out || '\r';
    ELSIF v_code < 32 THEN
      v_out := v_out || '\u' || lpad(to_hex(v_code), 4, '0');
    ELSE
      v_out := v_out || v_ch;
    END IF;
  END LOOP;
  RETURN v_out;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.suzubase_canonical_number(v_text text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  -- v_text is a numeric ::text rendering: plain decimal, possibly with
  -- insignificant trailing zeros in the fraction (jsonb preserves the
  -- scale it was parsed with, e.g. 1.50). Flatten to the shortest form
  -- String(n) would produce on the TS side.
  IF position('.' IN v_text) > 0 THEN
    v_text := regexp_replace(v_text, '0+$', '');
    v_text := regexp_replace(v_text, '\.$', '');
  END IF;
  RETURN v_text;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.suzubase_canonical_json(v_value jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_type text;
  v_out text;
  v_key text;
  v_first boolean;
BEGIN
  IF v_value IS NULL THEN
    RETURN 'null';
  END IF;
  v_type := jsonb_typeof(v_value);
  IF v_type = 'object' THEN
    v_out := '{';
    v_first := true;
    FOR v_key IN
      SELECT k FROM jsonb_object_keys(v_value) AS k ORDER BY k COLLATE "C"
    LOOP
      IF NOT v_first THEN
        v_out := v_out || ',';
      END IF;
      v_first := false;
      v_out := v_out || '"' || public.suzubase_json_escape(v_key) || '":'
        || public.suzubase_canonical_json(v_value -> v_key);
    END LOOP;
    RETURN v_out || '}';
  ELSIF v_type = 'array' THEN
    SELECT '[' || coalesce(string_agg(public.suzubase_canonical_json(elem), ',' ORDER BY ord), '') || ']'
      INTO v_out
      FROM jsonb_array_elements(v_value) WITH ORDINALITY AS t(elem, ord);
    RETURN v_out;
  ELSIF v_type = 'string' THEN
    RETURN '"' || public.suzubase_json_escape(v_value #>> '{}') || '"';
  ELSIF v_type = 'number' THEN
    RETURN public.suzubase_canonical_number(v_value #>> '{}');
  ELSIF v_type = 'boolean' THEN
    RETURN v_value #>> '{}';
  ELSE
    RETURN 'null';
  END IF;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.app_versions_0088_birth_certificate_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_action text;
  v_details jsonb;
  v_state text;
  v_hash text;
  v_hashes jsonb;
  v_component text;
  v_column text;
  v_expected text;
  v_actual text;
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

  -- M-01.1: the birth event must have been written by THIS transaction.
  -- Its declared birthTxid is the txid_current() captured by the writer
  -- inside its own transaction; any event committed earlier, or carrying
  -- a txid fetched in another transaction, cannot match.
  IF v_details ->> 'birthTxid' IS NULL OR v_details ->> 'birthTxid' <> txid_current()::text THEN
    RAISE EXCEPTION 'app_versions birth certificate for tenant % app % version % is not bound to this transaction (birthTxid missing or mismatched)',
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

  -- M-01.2: the manifest must declare all eight carried components as
  -- sha256 hex digests, and every stored column must hash-match its
  -- declared digest under the cross-layer canonical spec v2.
  v_hashes := v_details -> 'componentHashes';
  IF v_hashes IS NULL OR jsonb_typeof(v_hashes) <> 'object' THEN
    RAISE EXCEPTION 'app_versions birth certificate for tenant % app % version % declares no componentHashes manifest',
      NEW.tenant_id, NEW.app_id, NEW.version
      USING ERRCODE = 'raise_exception';
  END IF;

  FOR v_component, v_column IN
    SELECT * FROM (VALUES
      ('aclConfiguration', 'acl_configuration'),
      ('fieldEdits', 'field_edits'),
      ('formLayout', 'form_layout'),
      ('viewConfiguration', 'view_configuration'),
      ('chartConfiguration', 'chart_configuration'),
      ('categoryConfiguration', 'category_configuration'),
      ('notificationRules', 'notification_rules'),
      ('actions', 'actions')
    ) AS t(component, column_name)
  LOOP
    v_expected := v_hashes ->> v_component;
    IF v_expected IS NULL OR v_expected !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'app_versions birth certificate for tenant % app % version % has a missing or malformed componentHashes entry for %',
        NEW.tenant_id, NEW.app_id, NEW.version, v_component
        USING ERRCODE = 'raise_exception';
    END IF;
    EXECUTE format('SELECT encode(sha256(convert_to(public.suzubase_canonical_json($1.%I), ''UTF8'')), ''hex'')', v_column)
      INTO v_actual USING NEW;
    IF v_actual <> v_expected THEN
      RAISE EXCEPTION 'app_versions component % does not match its birth manifest hash (tenant % app % version %)',
        v_component, NEW.tenant_id, NEW.app_id, NEW.version
        USING ERRCODE = 'raise_exception';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

--> statement-breakpoint
CREATE TRIGGER app_versions_0088_birth_certificate_trg
  BEFORE INSERT ON public.app_versions
  FOR EACH ROW
  EXECUTE FUNCTION public.app_versions_0088_birth_certificate_guard();
