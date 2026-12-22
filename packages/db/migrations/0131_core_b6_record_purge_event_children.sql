-- CORE-B6 (F7 follow-up): purge_record_data (0130) missed the
-- event-linked children of a record: outbox and workflow_events
-- FK-reference record_events (event_id), outbox also references
-- automation_runs (parent_run_id), and workflow_comments references
-- workflow_countersign_instances -- the first permanent-delete attempt
-- on a record with history died on the outbox FK. This migration
-- re-issues the 0130 function verbatim except for the added outbox /
-- workflow_events deletes and the workflow_comments move ahead of the
-- countersign deletes. No other statement changes.
CREATE OR REPLACE FUNCTION public.purge_record_data(
  p_tenant_id uuid, p_app_id uuid, p_record_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $purge$
DECLARE
  v_session_tenant text := current_setting('suzubase.tenant_id', true);
  v_file_ids uuid[];
BEGIN
  IF v_session_tenant IS NULL OR v_session_tenant = ''
    OR v_session_tenant::uuid <> p_tenant_id THEN
    RAISE EXCEPTION 'purge tenant binding mismatch' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM records
    WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND id = p_record_id) THEN
    -- Idempotent retry after the row already went.
    RETURN jsonb_build_object('purged', true, 'already', true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM records
    WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND id = p_record_id
      AND deleted_at IS NOT NULL) THEN
    RETURN jsonb_build_object('purged', false, 'reason', 'record is not in the recycle bin');
  END IF;
  -- Capture attachment file ids before their reference rows go.
  SELECT array_agg(DISTINCT file_id) INTO v_file_ids FROM (
    SELECT file_id FROM file_references
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id
    UNION
    SELECT file_id FROM table_file_references
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id
    UNION
    SELECT file_id FROM guest_file_bindings
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id
  ) refs;
  DELETE FROM automation_run_actions WHERE tenant_id = p_tenant_id AND app_id = p_app_id
    AND run_id IN (SELECT id FROM automation_runs
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id);
  DELETE FROM automation_problem_chains WHERE tenant_id = p_tenant_id
    AND last_run_id IN (SELECT id FROM automation_runs
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id);
  DELETE FROM outbox WHERE tenant_id = p_tenant_id AND app_id = p_app_id
    AND (event_id IN (SELECT event_id FROM record_events
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id)
      OR parent_run_id IN (SELECT id FROM automation_runs
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id));
  DELETE FROM workflow_events WHERE tenant_id = p_tenant_id AND app_id = p_app_id
    AND event_id IN (SELECT event_id FROM record_events
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id);
  DELETE FROM automation_runs WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM automation_schedules WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM workflow_comments WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM workflow_countersign_decisions WHERE tenant_id = p_tenant_id AND app_id = p_app_id
    AND instance_id IN (SELECT id FROM workflow_countersign_instances
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id);
  DELETE FROM workflow_countersign_instances WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM workflow_assignments WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM comment_mentions WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM record_comments WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM table_file_references WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM file_references WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM guest_file_bindings WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM record_categories WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM record_create_keys WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM record_events WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM record_references WHERE tenant_id = p_tenant_id
    AND ((app_id = p_app_id AND record_id = p_record_id)
      OR (target_app_id = p_app_id AND target_record_id = p_record_id));
  DELETE FROM record_search_values WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM record_unique_values WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM record_workflow_state WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM record_table_rows WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM search_documents WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM search_index_outbox WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM notifications WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM permission_audit WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM member_transfer_exceptions WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id;
  DELETE FROM mail_transfer_logs WHERE tenant_id = p_tenant_id AND record_id = p_record_id;
  DELETE FROM testrun_actions WHERE tenant_id = p_tenant_id AND record_id = p_record_id;
  IF v_file_ids IS NOT NULL THEN
    DELETE FROM file_extractions WHERE tenant_id = p_tenant_id AND app_id = p_app_id
      AND file_id = ANY (v_file_ids);
    DELETE FROM files WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND id = ANY (v_file_ids)
      AND NOT EXISTS (SELECT 1 FROM file_references WHERE file_id = files.id)
      AND NOT EXISTS (SELECT 1 FROM table_file_references WHERE file_id = files.id)
      AND NOT EXISTS (SELECT 1 FROM guest_file_bindings WHERE file_id = files.id)
      AND NOT EXISTS (SELECT 1 FROM public_form_file_bindings WHERE file_id = files.id);
  END IF;
  DELETE FROM records WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND id = p_record_id;
  RETURN jsonb_build_object('purged', true);
END $purge$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.purge_record_data(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.purge_record_data(uuid, uuid, uuid) TO suzubase_runtime;
