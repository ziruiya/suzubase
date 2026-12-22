-- CORE-B6 rework 2 (F7, review P1-3): 0132 still missed one FK into
-- the purge subgraph -- notifications.event_id references outbox
-- (notification_outbox_fk, 0030, NO ACTION). Every record that ever
-- triggered a notification (follow/mention, automation NOTIFY,
-- workflow notification, import completion -- all land via
-- mergeNotification with record_id + event_id set) kept its
-- notification rows until the tail of the 0132 function, which runs
-- AFTER the outbox delete, so permanent deletion of any such record
-- failed with a 500 (rolled back, no data damage):
--   update or delete on table "outbox" violates foreign key
--   constraint "notification_outbox_fk" on table "notifications"
-- This migration re-issues purge_record_data identical to 0132
-- except that the notifications delete moves ahead of the outbox
-- delete and is widened to a dual anchor: rows are deleted when
-- record_id matches this record OR event_id belongs to this
-- record's event set (the second arm covers notification shapes
-- whose record_id is null, e.g. purpose='import'). The old tail
-- notifications delete is subsumed by the moved one and removed.
-- The delete order of everything else is 0132 verbatim; the full
-- pg_constraint enumeration this order was checked against is in
-- CORE-B6-REWORK2-BRIEF-20261223.md.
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
  -- 5. Notifications of this record BEFORE its outbox rows go:
  --    notification_outbox_fk (tenant, app, event_id) -> outbox is
  --    NO ACTION, so any surviving notification row blocks the
  --    outbox delete below. Dual anchor: record_id match, plus
  --    event_id in this record's event set for shapes whose
  --    record_id is null.
  DELETE FROM notifications WHERE tenant_id = p_tenant_id AND app_id = p_app_id
    AND (record_id = p_record_id
      OR event_id IN (SELECT event_id FROM record_events
        WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id));
  -- 6. Outbox + workflow events of this record's record_events
  --    (both FK-reference record_events; runs no longer point here).
  DELETE FROM outbox WHERE tenant_id = p_tenant_id AND app_id = p_app_id
    AND (event_id IN (SELECT event_id FROM record_events
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id)
      OR parent_run_id IN (SELECT id FROM automation_runs
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id));
  DELETE FROM workflow_events WHERE tenant_id = p_tenant_id AND app_id = p_app_id
    AND event_id IN (SELECT event_id FROM record_events
      WHERE tenant_id = p_tenant_id AND app_id = p_app_id AND record_id = p_record_id);
  -- 7. The runs themselves (record FK is cleared by the record delete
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
