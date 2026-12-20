-- CORE-B5 (defect found by CORE-B3 production smoke, see
-- DEPLOY-RECORD-COREB3-20261220.md): purge_application_data deleted
-- app_versions before csv_jobs, but csv_jobs carries FK
-- csv_jobs_tenant_id_app_id_schema_version_app_versions_..._fk
-- (migration 0014) referencing app_versions (tenant_id, app_id,
-- schema_version). Every application that had ever been through a CSV
-- import therefore failed purge with an FK violation and the task fell
-- to FAILED_RETRYABLE. This migration re-issues the function from
-- migration 0076 verbatim except that the csv_jobs delete now runs
-- before the app_versions delete. No other statement changes.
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
  DELETE FROM automation_webhook_attempts WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM automation_webhook_deliveries WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM automation_run_actions WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM automation_problem_chains WHERE tenant_id = p_tenant_id
    AND last_run_id IN (SELECT id FROM automation_runs WHERE tenant_id = p_tenant_id AND app_id = p_app_id);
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
  DELETE FROM import_jobs WHERE tenant_id = p_tenant_id AND target_app_id = p_app_id;
  DELETE FROM bulk_delete_tasks WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM apps WHERE tenant_id = p_tenant_id AND id = p_app_id;
  RETURN jsonb_build_object('purged', true);
END $purge$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.purge_application_data(uuid, uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.purge_application_data(uuid, uuid, uuid, uuid) TO suzubase_runtime;
