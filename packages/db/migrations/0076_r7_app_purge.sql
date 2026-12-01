-- R7 wave 2 (Q11): application lifecycle -- task-based permanent purge.
-- A purge task outlives the application row it destroys, so app_purge_tasks
-- deliberately carries NO foreign key to apps; app code/name are snapshotted
-- at creation. The partial unique index enforces the exclusive lock: at most
-- one active (PENDING/RUNNING/VERIFYING) task per application.
CREATE TABLE "app_purge_tasks" (
  "tenant_id" uuid NOT NULL,
  "app_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "app_code" text NOT NULL,
  "app_name" text NOT NULL,
  "status" text DEFAULT 'PENDING' NOT NULL,
  "step" text,
  "details" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "runtime_index_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "error" text,
  "lease_token" uuid,
  "lease_expires_at" timestamp with time zone,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "completed_at" timestamp with time zone,
  CONSTRAINT "app_purge_tasks_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
  CONSTRAINT "app_purge_tasks_status_check" CHECK ("status" IN ('PENDING','RUNNING','VERIFYING','COMPLETED','FAILED_RETRYABLE','MANUAL')),
  CONSTRAINT "app_purge_tasks_step_check" CHECK ("step" IS NULL OR "step" IN ('references','database','files','portals','verify')),
  CONSTRAINT "app_purge_tasks_creator_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id") ON DELETE no action ON UPDATE no action
);--> statement-breakpoint
CREATE UNIQUE INDEX "app_purge_tasks_one_active_idx" ON "app_purge_tasks" ("tenant_id","app_id") WHERE "status" IN ('PENDING','RUNNING','VERIFYING');--> statement-breakpoint
CREATE INDEX "app_purge_tasks_app_idx" ON "app_purge_tasks" ("tenant_id","app_id","created_at" DESC);--> statement-breakpoint
CREATE INDEX "app_purge_tasks_status_idx" ON "app_purge_tasks" ("tenant_id","status","created_at");--> statement-breakpoint
ALTER TABLE "app_purge_tasks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON "app_purge_tasks" TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "app_purge_tasks" TO suzubase_runtime;--> statement-breakpoint
-- Persistent pending-delete list for storage objects: rows are snapshotted
-- from files before the file rows are deleted, then worked off one by one
-- (PENDING -> DELETED) and verified at the VERIFYING step.
CREATE TABLE "app_purge_task_files" (
  "tenant_id" uuid NOT NULL,
  "task_id" uuid NOT NULL,
  "file_id" uuid NOT NULL,
  "storage_key" text NOT NULL,
  "sha256" text,
  "status" text DEFAULT 'PENDING' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "app_purge_task_files_tenant_id_task_id_file_id_pk" PRIMARY KEY("tenant_id","task_id","file_id"),
  CONSTRAINT "app_purge_task_files_status_check" CHECK ("status" IN ('PENDING','DELETED')),
  CONSTRAINT "app_purge_task_files_task_fk" FOREIGN KEY ("tenant_id","task_id") REFERENCES "public"."app_purge_tasks"("tenant_id","id") ON DELETE no action ON UPDATE no action
);--> statement-breakpoint
ALTER TABLE "app_purge_task_files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_scope ON "app_purge_task_files" TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "app_purge_task_files" TO suzubase_runtime;
--> statement-breakpoint
-- The database step of a purge runs through this SECURITY DEFINER
-- function: the runtime role intentionally holds no DELETE grant on the
-- core record/schema tables (the same pattern as purge_imported_app in
-- migration 0033). Deletes run in FK-safe order, children first; the
-- caller (AppPurgeService) snapshots the file list before invoking it and
-- verifies every surface afterwards.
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
  DELETE FROM app_versions WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM authentication.api_tokens WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM export_jobs WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM csv_jobs WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM import_jobs WHERE tenant_id = p_tenant_id AND target_app_id = p_app_id;
  DELETE FROM bulk_delete_tasks WHERE tenant_id = p_tenant_id AND app_id = p_app_id;
  DELETE FROM apps WHERE tenant_id = p_tenant_id AND id = p_app_id;
  RETURN jsonb_build_object('purged', true);
END $purge$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.purge_application_data(uuid, uuid, uuid, uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.purge_application_data(uuid, uuid, uuid, uuid) TO suzubase_runtime;
--> statement-breakpoint
-- Verification counterpart: the runtime role cannot read every surface
-- (permission_audit is owner-only), so the residual counts that gate the
-- VERIFYING -> COMPLETED transition are computed here, next to the data.
-- Returns per-table counts plus the three headline surfaces.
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
    'search_documents'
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
GRANT EXECUTE ON FUNCTION public.purge_application_verify(uuid, uuid, uuid, uuid) TO suzubase_runtime;--> statement-breakpoint
-- Q11-CODE-05: drop ONE captured physical runtime index. The object name
-- is derived inside from the validated (tenant, app, job) UUID triple --
-- the caller supplies only the job id, which must be present in the
-- task's captured runtime_index_ids list -- so no caller-controlled name
-- ever reaches the DROP statement. Same tenant + task-lease binding.
CREATE OR REPLACE FUNCTION public.purge_drop_runtime_index(
  p_tenant_id uuid, p_app_id uuid, p_task_id uuid, p_lease_token uuid, p_index_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $drop$
DECLARE
  v_session_tenant text := current_setting('suzubase.tenant_id', true);
  v_task record;
  v_name text;
BEGIN
  IF v_session_tenant IS NULL OR v_session_tenant = ''
    OR v_session_tenant::uuid <> p_tenant_id THEN
    RAISE EXCEPTION 'purge tenant binding mismatch' USING ERRCODE = '42501';
  END IF;
  SELECT status, lease_token, lease_expires_at, runtime_index_ids INTO v_task
    FROM app_purge_tasks
    WHERE tenant_id = p_tenant_id AND id = p_task_id AND app_id = p_app_id;
  IF NOT FOUND OR v_task.status NOT IN ('RUNNING', 'VERIFYING')
    OR v_task.lease_token IS DISTINCT FROM p_lease_token
    OR v_task.lease_expires_at IS NULL OR v_task.lease_expires_at <= clock_timestamp()
    OR NOT (v_task.runtime_index_ids @> jsonb_build_array(p_index_id::text)) THEN
    RETURN false;
  END IF;
  v_name := 'sb_runtime_' || md5(p_tenant_id::text || ':' || p_app_id::text || ':' || p_index_id::text);
  EXECUTE format('DROP INDEX IF EXISTS public.%I', v_name);
  RETURN true;
END $drop$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.purge_drop_runtime_index(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.purge_drop_runtime_index(uuid, uuid, uuid, uuid, uuid) TO suzubase_runtime;
