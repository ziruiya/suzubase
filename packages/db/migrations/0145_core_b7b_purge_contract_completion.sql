-- CORE-B7B (filings F1+F2 of CORE-B7-REVIEW-VERDICT-20261225.md;
-- batch 7 was PASS_WITH_FILING on the strength of these two items):
--
-- F1 -- purge contract completion. The batch-7 FK audit flagged ten
-- foreign keys whose child tables had never been in the purge
-- contract (they entered the schema after migration 0076 froze the
-- delete set): ai_analysis_runs, ai_proposals and ai_review_runs
-- (0110/0109), app_customization_resources (0083),
-- migration_audit_log and authentication.migration_tokens (0033),
-- and workflow_comments (0108, four of the ten keys). The batch-7
-- reviewer proved on a live database that ANY application carrying
-- rows in these tables still failed product purge with
-- FAILED_RETRYABLE -- with workflow_comments_record_fk raising at the
-- records delete -- both for an application carrying only these rows
-- and for one also carrying a published automation graph. This
-- migration adds all seven tables to purge_application_data's delete
-- set, in FK-safe order (workflow_comments ahead of record_events /
-- records / workflow_actions / workflow_countersign_instances; the
-- two migration-channel tables ahead of import_jobs, scoped through
-- the application's import jobs), and adds the same seven surfaces
-- to purge_application_verify (four through the app_id list, three
-- through dedicated counts, because ai_proposals is keyed by
-- target_app_id and the migration tables by import_job_id). The
-- verdict's "rest of the flagged FK surface" adds one second-level
-- child the ten keys did not name: app_customization_resource_versions
-- (0084) FK-references app_customization_resources, so it joins the
-- delete set immediately ahead of its parent (and the verify list),
-- or an application with customization history would still fail at
-- the resources delete.
--
-- F2 -- lease expiry inside the batch-7 trigger exemption. The 0134
-- exemption checked only that the named purge task is RUNNING or
-- VERIFYING for the same tenant+app; the batch-7 reviewer's probe
-- X4b showed a task whose lease had expired an hour earlier still
-- exempted a published-version DELETE. The exemption now also
-- requires lease_expires_at > clock_timestamp(), the same liveness
-- condition purge_application_data itself enforces on its caller.
-- Wording correction (carried in CORE-B7B-BRIEF-20261226.md): the
-- 0134 header described the exemption as "bound to the same live
-- lease the purge function itself validates"; as shipped in 0134
-- that overstated the check (status only, no expiry). With this
-- migration the description is accurate for the status+expiry pair;
-- the lease TOKEN remains checked only inside
-- purge_application_data, because the trigger's GUC carries the
-- task id alone.
CREATE OR REPLACE FUNCTION public.purge_application_data(
  p_tenant_id uuid, p_app_id uuid, p_task_id uuid, p_lease_token uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $purge$
DECLARE
  v_session_tenant text := current_setting('suzubase.tenant_id', true);
  v_task record;
BEGIN
  -- Q11-CODE-01: this privileged boundary does not trust caller-supplied
  -- identity. The tenant argument must equal the database session tenant
  -- (set by the tenant transaction), and the call must be bound to a live
  -- purge task lease: an application merely sitting in the recycle bin is
  -- NOT sufficient authorization to destroy it.
  IF v_session_tenant IS NULL OR v_session_tenant = ''
    OR v_session_tenant::uuid <> p_tenant_id THEN
    RAISE EXCEPTION 'purge tenant binding mismatch' USING ERRCODE = '42501';
  END IF;
  SELECT status, lease_token, lease_expires_at INTO v_task FROM app_purge_tasks
    WHERE tenant_id = p_tenant_id AND id = p_task_id AND app_id = p_app_id;
  IF NOT FOUND OR v_task.status NOT IN ('RUNNING', 'VERIFYING')
    OR v_task.lease_token IS DISTINCT FROM p_lease_token
    OR v_task.lease_expires_at IS NULL OR v_task.lease_expires_at <= clock_timestamp() THEN
    RETURN jsonb_build_object('purged', false, 'reason', 'no valid purge task binding');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM apps WHERE tenant_id = p_tenant_id AND id = p_app_id) THEN
    -- A bound retry after the row already went: the step is idempotently
    -- complete (verification still has to prove every surface is zero).
    RETURN jsonb_build_object('purged', true, 'already', true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM apps WHERE tenant_id = p_tenant_id AND id = p_app_id
    AND deleted_at IS NOT NULL) THEN
    RETURN jsonb_build_object('purged', false, 'reason', 'application is not in the recycle bin');
  END IF;
  -- CORE-B7: bind this transaction to the validated purge task so the
  -- automation published-version immutability trigger can recognize
  -- the product purge path (and only that path) for published-version
  -- DELETEs. Transaction-local: it never outlives this purge call.
  PERFORM set_config('suzubase.purge_task_id', p_task_id::text, true);
  DELETE FROM automation_webhook_attempts WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM automation_webhook_deliveries WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM automation_run_actions WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM automation_problem_chains WHERE tenant_id = p_tenant_id
    AND last_run_id IN (SELECT id FROM automation_runs WHERE tenant_id = p_tenant_id AND app_id = p_app_id);
  -- CORE-B7: child-run outbox rows point back at their parent run
  -- (outbox_automation_parent_run_fk, not deferrable); detach them
  -- before the runs delete, mirroring purge_record_data (0132). The
  -- outbox rows themselves are deleted below in the same call.
  UPDATE outbox SET parent_run_id = NULL
    WHERE tenant_id = p_tenant_id AND app_id = p_app_id
      AND parent_run_id IN (SELECT id FROM automation_runs
        WHERE tenant_id = p_tenant_id AND app_id = p_app_id);
  DELETE FROM automation_runs WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM automation_audit_events WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM automation_grants WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM automation_schedules WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM automation_cadence_slots WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM automation_cadence_plans WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM automation_date_backfills WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM automation_rule_versions WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM automation_rules WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM automation_webhook_endpoints WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM app_webhook_configs WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  -- CORE-B7B (F1): contract-external app-scoped surfaces join the
  -- delete set (verdict CORE-B7-REVIEW-VERDICT-20261225 section 3).
  DELETE FROM ai_analysis_runs WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM ai_review_runs WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM ai_proposals WHERE tenant_id = p_tenant_id AND target_app_id = p_app_id;
  DELETE FROM app_customization_resource_versions WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM app_customization_resources WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM permission_audit WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM record_create_keys WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM notifications WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM outbox WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM record_search_values WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM record_unique_values WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM search_documents WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM search_index_outbox WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM chart_snapshots WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM file_extractions WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM guest_file_bindings WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM file_references WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM table_file_references WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM comment_mentions WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM record_comments WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  -- CORE-B7B (F1): workflow_comments FK-references record_events,
  -- records, workflow_actions and workflow_countersign_instances;
  -- it must be deleted before all four (its correction self-FK is
  -- statement-scoped, the same shape as record_comments).
  DELETE FROM workflow_comments WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM workflow_events WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM record_events WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM workflow_assignments WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM workflow_countersign_decisions WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM workflow_countersign_instances WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM record_workflow_state WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM record_references WHERE tenant_id = p_tenant_id
    AND (app_id = p_app_id OR target_app_id = p_app_id);
  DELETE FROM record_categories WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM record_table_rows WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM records WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM files WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM workflow_actions WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM workflow_states WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM workflow_definitions WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM issued_auto_numbers WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM auto_number_counters WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM app_counters WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  -- runtime_indexes rows FK-reference fields: they must go before fields.
  DELETE FROM runtime_indexes WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM fields WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM csv_jobs WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM app_versions WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM authentication.api_tokens WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM export_jobs WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  -- CORE-B7B (F1): the migration channel's per-job children join the
  -- delete set ahead of import_jobs itself; they are keyed by
  -- import_job_id, so they are scoped through this application's
  -- import jobs.
  DELETE FROM migration_audit_log WHERE tenant_id = p_tenant_id
    AND import_job_id IN (SELECT id FROM import_jobs
      WHERE tenant_id = p_tenant_id AND target_app_id = p_app_id);
  DELETE FROM authentication.migration_tokens WHERE tenant_id = p_tenant_id
    AND import_job_id IN (SELECT id FROM import_jobs
      WHERE tenant_id = p_tenant_id AND target_app_id = p_app_id);
  DELETE FROM import_jobs WHERE tenant_id = p_tenant_id AND target_app_id = p_app_id;
  DELETE FROM bulk_delete_tasks WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM apps WHERE tenant_id = p_tenant_id AND id = p_app_id;
  RETURN jsonb_build_object('purged', true);
END $purge$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.purge_application_data(uuid, uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.purge_application_data(uuid, uuid, uuid, uuid) TO suzubase_runtime;
--> statement-breakpoint
-- CORE-B7B part 1b (F1): re-issue purge_application_verify from
-- migration 0076 with the eight contract-external surfaces added
-- (see header). All pre-existing surfaces and semantics unchanged.
CREATE OR REPLACE FUNCTION public.purge_application_verify(
  p_tenant_id uuid, p_app_id uuid, p_task_id uuid, p_lease_token uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $verify$
DECLARE
  v_tables jsonb := '{}'::jsonb;
  v_total int := 0;
  v_n int;
  v_idx int := 0;
  t text;
  v_session_tenant text := current_setting('suzubase.tenant_id', true);
  v_task record;
BEGIN
  -- Q11-CODE-01: same tenant + task-lease binding as the data function.
  IF v_session_tenant IS NULL OR v_session_tenant = ''
    OR v_session_tenant::uuid <> p_tenant_id THEN
    RAISE EXCEPTION 'purge tenant binding mismatch' USING ERRCODE = '42501';
  END IF;
  SELECT status, lease_token, lease_expires_at INTO v_task FROM app_purge_tasks
    WHERE tenant_id = p_tenant_id AND id = p_task_id AND app_id = p_app_id;
  IF NOT FOUND OR v_task.status NOT IN ('RUNNING', 'VERIFYING')
    OR v_task.lease_token IS DISTINCT FROM p_lease_token
    OR v_task.lease_expires_at IS NULL OR v_task.lease_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'purge task binding mismatch' USING ERRCODE = '42501';
  END IF;
  FOREACH t IN ARRAY ARRAY[
    'records', 'record_table_rows', 'record_categories', 'record_comments', 'comment_mentions',
    'record_events', 'record_references', 'record_create_keys', 'record_search_values',
    'record_unique_values', 'fields', 'app_versions', 'app_counters', 'files', 'file_references',
    'table_file_references', 'file_extractions', 'guest_file_bindings', 'workflow_definitions',
    'workflow_states', 'workflow_actions', 'record_workflow_state', 'workflow_assignments',
    'workflow_events', 'workflow_countersign_instances', 'workflow_countersign_decisions',
    'automation_rules', 'automation_rule_versions', 'automation_grants', 'automation_runs',
    'automation_run_actions', 'automation_schedules', 'automation_cadence_plans',
    'automation_cadence_slots', 'automation_date_backfills', 'automation_webhook_endpoints',
    'automation_webhook_deliveries', 'automation_webhook_attempts', 'automation_audit_events',
    'app_webhook_configs', 'permission_audit', 'notifications', 'outbox', 'search_index_outbox',
    'chart_snapshots', 'export_jobs', 'csv_jobs', 'runtime_indexes', 'bulk_delete_tasks',
    'search_documents',
    'workflow_comments', 'ai_analysis_runs', 'ai_review_runs', 'app_customization_resources',
    'app_customization_resource_versions'
  ] LOOP
    EXECUTE format('SELECT count(*) FROM %I WHERE tenant_id = $1 AND app_id = $2', t)
      INTO v_n USING p_tenant_id, p_app_id;
    v_total := v_total + v_n;
    v_tables := v_tables || jsonb_build_object(t, v_n);
  END LOOP;
  SELECT count(*) INTO v_n FROM apps WHERE tenant_id = p_tenant_id AND id = p_app_id;
  v_total := v_total + v_n;
  v_tables := v_tables || jsonb_build_object('apps', v_n);
  SELECT count(*) INTO v_n FROM record_references
    WHERE tenant_id = p_tenant_id AND target_app_id = p_app_id;
  v_total := v_total + v_n;
  v_tables := v_tables || jsonb_build_object('record_references_as_target', v_n);
  SELECT count(*) INTO v_n FROM import_jobs WHERE tenant_id = p_tenant_id AND target_app_id = p_app_id;
  v_total := v_total + v_n;
  v_tables := v_tables || jsonb_build_object('import_jobs_as_target', v_n);
  -- CORE-B7B (F1): the remaining contract-external surfaces are not
  -- keyed by app_id, so they get dedicated counts, mirroring the
  -- import_jobs_as_target treatment above.
  SELECT count(*) INTO v_n FROM ai_proposals
    WHERE tenant_id = p_tenant_id AND target_app_id = p_app_id;
  v_total := v_total + v_n;
  v_tables := v_tables || jsonb_build_object('ai_proposals_as_target', v_n);
  SELECT count(*) INTO v_n FROM migration_audit_log m
    WHERE m.tenant_id = p_tenant_id AND m.import_job_id IN (
      SELECT id FROM import_jobs
      WHERE tenant_id = p_tenant_id AND target_app_id = p_app_id);
  v_total := v_total + v_n;
  v_tables := v_tables || jsonb_build_object('migration_audit_log_for_app_jobs', v_n);
  SELECT count(*) INTO v_n FROM authentication.migration_tokens mt
    WHERE mt.tenant_id = p_tenant_id AND mt.import_job_id IN (
      SELECT id FROM import_jobs
      WHERE tenant_id = p_tenant_id AND target_app_id = p_app_id);
  v_total := v_total + v_n;
  v_tables := v_tables || jsonb_build_object('migration_tokens_for_app_jobs', v_n);
  SELECT count(*) INTO v_n FROM authentication.api_tokens
    WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  -- Q11-CODE-05: physical runtime index objects captured on the task must
  -- be gone too, not just their registry rows. Names are derived from the
  -- validated UUID triple, never taken from caller input.
  SELECT count(*) INTO v_idx FROM pg_catalog.pg_indexes pi
    WHERE pi.schemaname = 'public' AND pi.indexname IN (
      SELECT 'sb_runtime_' || md5(p_tenant_id::text || ':' || p_app_id::text || ':' || j.id)
        FROM app_purge_tasks tk, jsonb_array_elements_text(tk.runtime_index_ids) AS j(id)
        WHERE tk.tenant_id = p_tenant_id AND tk.id = p_task_id);
  RETURN jsonb_build_object(
    'databaseRows', v_total,
    'searchDocuments', (v_tables ->> 'search_documents')::int,
    'apiTokens', v_n,
    'runtimeIndexObjects', v_idx,
    'tables', v_tables);
END $verify$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.purge_application_verify(uuid, uuid, uuid, uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.purge_application_verify(uuid, uuid, uuid, uuid) TO suzubase_runtime;
--> statement-breakpoint
-- CORE-B7B part 2 (F2): re-issue the immutability trigger function
-- with the lease-expiry condition added to the purge exemption.
-- The trigger itself (name, timing, events) is unchanged from
-- migration 0035; only the function body changes.
CREATE OR REPLACE FUNCTION prevent_published_automation_version_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_purge_task_id text := current_setting('suzubase.purge_task_id', true);
BEGIN
  IF OLD.status = 'published' THEN
    IF TG_OP = 'DELETE'
      AND v_purge_task_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      AND EXISTS (
        SELECT 1 FROM app_purge_tasks t
        WHERE t.tenant_id = OLD.tenant_id
          AND t.app_id = OLD.app_id
          AND t.id = v_purge_task_id::uuid
          AND t.status IN ('RUNNING', 'VERIFYING')
          AND t.lease_expires_at > clock_timestamp()
      ) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'published automation versions are immutable';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;
