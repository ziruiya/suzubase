-- CORE-B6 rework (F7, review P1-1/P1-2): purge_record_data as issued
-- by 0130/0131 violates the foreign-key graph for any record touched
-- by automation, so permanent deletion always failed (500, rolled
-- back) for exactly the records most likely to be purged:
--   * 0131 deleted outbox before automation_runs, but
--     automation_runs.event_id FK-references outbox
--     (0035_p3a_automation.sql) -- every automation run carries an
--     eventId, so every automation-touched record hit this.
--   * automation_runs.parent_run_id is a self-referencing FK
--     (tenant_id, parent_run_id) -> automation_runs(tenant_id, id),
--     and outbox.parent_run_id references automation_runs the same
--     way: a child run (possibly of ANOTHER record) or an outbox row
--     pointing at this record's run blocked the run delete.
--   * automation_problem_chains.last_run_id FK-references
--     automation_runs (0040_p3b_runtime_guardrails.sql).
--   * automation_webhook_deliveries (FK -> automation_run_actions)
--     and its child automation_webhook_attempts (FK -> deliveries via
--     delivery_row_id, 0047_p3d_webhooks.sql) were missing from the
--     delete set entirely (the application-level purge deletes both).
-- This migration re-issues the function with the delete set and order
-- derived from that FK graph:
--   attempts -> deliveries -> run_actions -> problem_chains ->
--   cycle-breaking UPDATEs (runs.parent_run_id, outbox.parent_run_id,
--   runs.event_id set NULL, scoped to this record's runs/events) ->
--   outbox -> workflow_events -> runs -> the 0131 remainder verbatim.
-- The cycle-breaking UPDATEs only detach OTHER rows (child runs of
-- other records, outbox rows, runs triggered by this record's events)
-- from rows that are about to be deleted; the child run itself
-- survives with parent_run_id NULL.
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
  -- Automation subgraph, in FK order. This record's runs:
  --   (SELECT id FROM automation_runs WHERE ... record_id = p_record_id)
  -- 1. Webhook attempts hang off deliveries (delivery_row_id), which
  --    hang off run_actions (run_id, action_id): deepest first.
  DELETE FROM automation_webhook_attempts WHERE tenant_id = p_tenant_id AND app_id = p_app_id
    AND delivery_row_id IN (SELECT id FROM automation_webhook_deliveries
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id
        AND run_id IN (SELECT id FROM automation_runs
          WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id));
  DELETE FROM automation_webhook_deliveries WHERE tenant_id = p_tenant_id AND app_id = p_app_id
    AND run_id IN (SELECT id FROM automation_runs
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id);
  -- 2. Run actions of this record's runs.
  DELETE FROM automation_run_actions WHERE tenant_id = p_tenant_id AND app_id = p_app_id
    AND run_id IN (SELECT id FROM automation_runs
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id);
  -- 3. Problem chains whose last run is one of this record's runs
  --    (chains FK-reference runs and are not deleted with them).
  DELETE FROM automation_problem_chains WHERE tenant_id = p_tenant_id
    AND last_run_id IN (SELECT id FROM automation_runs
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id);
  -- 4. Break the three FK cycles/edges into the rows deleted below:
  --    child runs of other records keep living with a NULL parent;
  --    outbox rows of chained runs detach; runs (of any record)
  --    triggered by this record's events detach from those events.
  UPDATE automation_runs SET parent_run_id = NULL
    WHERE tenant_id = p_tenant_id
      AND parent_run_id IN (SELECT id FROM automation_runs
        WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id);
  UPDATE outbox SET parent_run_id = NULL
    WHERE tenant_id = p_tenant_id
      AND parent_run_id IN (SELECT id FROM automation_runs
        WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id);
  UPDATE automation_runs SET event_id = NULL
    WHERE tenant_id = p_tenant_id AND app_id = p_app_id
      AND event_id IN (SELECT event_id FROM record_events
        WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id);
  -- 5. Outbox + workflow events of this record's record_events
  --    (both FK-reference record_events; runs no longer point here).
  DELETE FROM outbox WHERE tenant_id = p_tenant_id AND app_id = p_app_id
    AND (event_id IN (SELECT event_id FROM record_events
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id)
      OR parent_run_id IN (SELECT id FROM automation_runs
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id));
  DELETE FROM workflow_events WHERE tenant_id = p_tenant_id AND app_id = p_app_id
    AND event_id IN (SELECT event_id FROM record_events
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id);
  -- 6. The runs themselves (record FK is cleared by the record delete
  --    at the end of this function).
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
