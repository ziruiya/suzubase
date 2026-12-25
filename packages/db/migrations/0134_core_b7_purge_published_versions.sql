-- CORE-B7 (defect recorded in DEPLOY-RECORD-COREB6-20261223.md and
-- NEXT-BATCH-LEDGER.md batch-6 entry): an application whose automation
-- rules had ever been published could never be purged through the
-- product path. The BEFORE UPDATE OR DELETE trigger
-- automation_published_version_immutable (migration 0035) raises
-- unconditionally for status='published' rows, so the
-- automation_rule_versions delete inside purge_application_data always
-- aborted the purge and the task fell to FAILED_RETRYABLE; the batch-6
-- production smoke could only clean such applications up with a
-- superuser session in session_replication_role='replica' mode.
--
-- Fix, two parts, both in this migration:
-- 1. prevent_published_automation_version_mutation() gains one narrow
--    exemption: a DELETE of a published row is allowed only while the
--    transaction-local GUC suzubase.purge_task_id names a purge task
--    that is live (RUNNING/VERIFYING) for this exact tenant+app.
--    UPDATEs of published rows stay blocked unconditionally, and any
--    session that sets the GUC to an arbitrary, stale, or foreign task
--    id remains blocked -- the exemption is bound to the same live
--    lease the purge function itself validates.
-- 2. purge_application_data is re-issued from migration 0129 with two
--    changes only: (a) after its tenant-binding and lease checks pass
--    and immediately before the delete block, it binds the transaction
--    to the validated task via set_config('suzubase.purge_task_id',
--    ..., is_local := true); (b) a detach UPDATE nulls
--    outbox.parent_run_id for this application's runs immediately
--    before the automation_runs delete. (b) closes a sibling gap in
--    the same fixture shape, proven during this batch's FK audit:
--    outbox_automation_parent_run_fk is NOT deferrable, and 0129
--    deletes automation_runs before outbox with no detach, so any
--    application whose automation history contains a child run (whose
--    event outbox row points back at the parent run) failed purge the
--    same way -- the detach mirrors purge_record_data (migration
--    0132). The outbox rows themselves are still deleted below in the
--    same call.
--
-- Why not session_replication_role='replica' inside the function:
-- that GUC is superuser-only (the purge function runs as the
-- NOSUPERUSER migration owner via SECURITY DEFINER) and, where it can
-- be set, it disables every trigger including the referential-
-- integrity triggers this function's statement order relies on. The
-- GUC+live-task binding is surgical: only this one trigger consults
-- it, and foreign-key enforcement stays fully active throughout.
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

--> statement-breakpoint
-- CORE-B7 part 1: re-issue the immutability trigger function with the
-- purge-task-bound DELETE exemption described in the header. The
-- trigger itself (name, timing, events) is unchanged from migration
-- 0035; only the function body changes.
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
      ) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'published automation versions are immutable';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;
