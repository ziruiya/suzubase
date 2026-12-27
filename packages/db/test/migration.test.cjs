const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { Client } = require('pg');
const journal = require('../migrations/meta/_journal.json');

const run = promisify(execFile);

function databaseUrl(setting, database) {
  const url = new URL(process.env[setting]);
  url.pathname = `/${database}`;
  return url.toString();
}

test('all Drizzle migrations run from an empty PostgreSQL database and can be rerun', async (t) => {
  const database = `suzubase_empty_${randomBytes(6).toString('hex')}`;
  const control = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  const adminUrl = databaseUrl('ADMIN_DATABASE_URL', database);
  const migrationUrl = databaseUrl('MIGRATION_DATABASE_URL', database);
  const inspect = new Client({ connectionString: adminUrl });
  await control.connect();
  try {
    await control.query(`CREATE DATABASE ${database} TEMPLATE template0`);
    await inspect.connect();
    assert.equal((await inspect.query("SELECT to_regclass('public.records') AS name")).rows[0].name, null);
    for (const runNumber of [1, 2]) {
      const { stdout } = await run(process.execPath, [resolve(__dirname, '../dist/migrate.js')], {
        env: { ...process.env, ADMIN_DATABASE_URL: adminUrl, MIGRATION_DATABASE_URL: migrationUrl },
      });
      t.diagnostic(`Run ${runNumber} on ${runNumber === 1 ? 'empty' : 'migrated'} database\n${stdout.trim()}`);
      assert.equal(Number((await inspect.query('SELECT count(*) FROM drizzle.__drizzle_migrations')).rows[0].count),
        journal.entries.length);
    }
    const { rows } = await inspect.query(`
      SELECT c.relname, c.relrowsecurity, pg_get_userbyid(c.relowner) as owner
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'r' AND n.nspname IN ('public', 'authentication')
      ORDER BY c.relname
    `);
    assert.deepEqual(rows.map(({ relname }) => relname), [
      'ai_analysis_runs', 'ai_feature_settings', 'ai_proposals', 'ai_provider_keys', 'ai_review_runs', 'ai_thread_summaries', 'ai_usage_daily', 'ai_usage_events', 'api_tokens', 'app_counters', 'app_customization_resource_versions', 'app_customization_resources', 'app_favorites', 'app_form_variants', 'app_groups', 'app_purge_task_files', 'app_purge_tasks', 'app_request_counters_daily', 'app_request_counters_hourly', 'app_request_counters_minute', 'app_request_duration_hourly', 'app_request_duration_minute', 'app_request_duration_state', 'app_versions', 'app_webhook_configs', 'apps', 'auto_number_counters',
      'automation_audit_events', 'automation_cadence_plans', 'automation_cadence_slots', 'automation_date_backfills', 'automation_grants', 'automation_problem_chains', 'automation_rule_versions', 'automation_rules',
      'automation_run_actions', 'automation_runs', 'automation_schedules', 'automation_webhook_attempts', 'automation_webhook_deliveries', 'automation_webhook_endpoints',
      'bulk_delete_tasks', 'chart_snapshots', 'comment_mentions', 'connector_connections', 'connector_excel_row_events', 'connector_excel_watches', 'connector_file_events', 'connector_file_watches', 'csv_import_mappings', 'csv_jobs',
      'customization_capability_manifests', 'customization_change_requests', 'customization_decisions', 'customization_deployments', 'customization_governance_app_exemptions', 'customization_request_items', 'customization_template_versions', 'customization_templates', 'customization_test_receipts',
      'deployment_instance', 'directory_csv_jobs', 'directory_tokens', 'export_jobs',
      'external_app_fields', 'external_apps', 'external_connections',
      'fields', 'file_extractions', 'file_references', 'files', 'governance_app_snapshots', 'governance_code_approvals', 'governance_rule_exemptions', 'governance_rules', 'governance_runs', 'governance_violation_events', 'governance_violations', 'governance_weekly_snapshots', 'group_members', 'guest_file_bindings', 'guest_invitations', 'guest_memberships', 'import_jobs',
      'issued_auto_numbers', 'login_credentials', 'login_events', 'mail_accounts', 'mail_application_grants', 'mail_applications', 'mail_folders', 'mail_item_defs', 'mail_message_files', 'mail_messages', 'mail_pull_logs', 'mail_send_failures', 'mail_settings', 'mail_signatures', 'mail_sort_rules', 'mail_threads', 'mail_transfer_configs', 'mail_transfer_logs', 'member_groups', 'member_local_login_invitations', 'member_transfer_exceptions',
      'migration_audit_log', 'migration_tokens', 'notifications', 'oauth_authorization_codes', 'oauth_clients', 'oauth_consent_transactions', 'oauth_grants',
      'oauth_tokens', 'organization_reservations', 'organizations', 'outbox', 'password_history', 'password_reset_tokens',
      'people_comment_mentions', 'people_comments', 'people_conversations', 'people_files', 'people_follows', 'people_likes', 'people_message_attachments', 'people_message_hides', 'people_messages', 'people_post_mentions', 'people_posts', 'permission_audit', 'portal_audit_events',
      'portal_display_targets', 'portal_versions', 'portals', 'public_form_file_bindings', 'public_form_submissions', 'public_form_tenant_settings', 'public_forms', 'push_deliveries', 'push_subscriptions', 'record_categories', 'record_comments', 'record_create_keys', 'record_events', 'record_references',
      'record_search_values', 'record_table_rows', 'record_unique_values', 'record_workflow_state', 'records', 'runtime_indexes', 'saml_authn_requests',
      'saml_identity_links', 'saml_login_handoffs', 'sample_site', 'scim_connectors', 'scim_tokens', 'scim_users', 'search_documents', 'search_index_outbox',
      'search_index_state', 'search_reprojection_tasks', 'search_tokens', 'siem_deliveries', 'siem_destination_state', 'siem_destinations', 'siem_pull_tokens', 'space_audit_events', 'space_covers', 'space_file_cleanup_tasks', 'space_files',
      'space_members', 'space_post_attachments', 'space_templates', 'space_topic_posts', 'space_topic_reactions', 'space_topics', 'spaces', 'statistics_metering_state', 'table_file_references',
      'tenant_ai_settings', 'tenant_announcements', 'tenant_audit_events', 'tenant_basic_gates', 'tenant_branding_assets', 'tenant_client_ca_anchors', 'tenant_customization_governance_settings', 'tenant_feature_states', 'tenant_ip_policies', 'tenant_ip_rules', 'tenant_mail_configs', 'tenant_members', 'tenant_saml_configs', 'tenant_saml_idp_certificates', 'tenant_secure_access_configs', 'tenants', 'testrun_actions', 'testrun_records', 'testrun_sessions', 'user_device_certificates', 'user_profile_fields', 'user_profile_values', 'users', 'worker_health', 'workflow_actions',
      'workflow_assignments', 'workflow_comments', 'workflow_countersign_decisions', 'workflow_countersign_instances', 'workflow_definitions', 'workflow_events', 'workflow_states',
    ]);
    assert.ok(rows.every(({ relrowsecurity, owner }) => relrowsecurity && owner === 'suzubase_migration'));
    // 0093: SAML requests carry both the RelayState hash and the
    // initiating-browser binding hash (login CSRF defence).
    const { rows: samlColumns } = await inspect.query(`
      SELECT column_name, is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'saml_authn_requests'
        AND column_name IN ('relay_state_hash', 'browser_binding_hash')
      ORDER BY column_name
    `);
    assert.deepEqual(samlColumns, [
      { column_name: 'browser_binding_hash', is_nullable: 'NO' },
      { column_name: 'relay_state_hash', is_nullable: 'NO' },
    ]);
    // 0094 (X-S1): the runtime role may only stamp use / revocation on
    // device certificates and status on trust anchors; parsed certificate
    // material (PEM, fingerprint, serial, validity) is never rewritable.
    const { rows: certificatePrivileges } = await inspect.query(`
      SELECT t.table_name, c.column_name, has_column_privilege('suzubase_runtime', t.table_name, c.column_name, 'UPDATE') AS can_update
      FROM (VALUES ('user_device_certificates'), ('tenant_client_ca_anchors')) t(table_name)
      JOIN information_schema.columns c ON c.table_schema = 'public' AND c.table_name = t.table_name
      WHERE c.column_name IN ('certificate_pem', 'fingerprint_sha256', 'serial_number', 'not_after', 'expires_at', 'last_used_at', 'revoked_at', 'status')
      ORDER BY 1, 2
    `);
    assert.deepEqual(certificatePrivileges.map(({ table_name, column_name, can_update }) => `${table_name}.${column_name}:${can_update}`), [
      'tenant_client_ca_anchors.certificate_pem:false', 'tenant_client_ca_anchors.fingerprint_sha256:false',
      'tenant_client_ca_anchors.not_after:false', 'tenant_client_ca_anchors.revoked_at:true', 'tenant_client_ca_anchors.status:true',
      'user_device_certificates.certificate_pem:false', 'user_device_certificates.expires_at:false',
      'user_device_certificates.fingerprint_sha256:false', 'user_device_certificates.last_used_at:true',
      'user_device_certificates.not_after:false', 'user_device_certificates.revoked_at:true', 'user_device_certificates.serial_number:false',
    ]);
  } finally {
    await inspect.end();
    try {
      await control.query(`DROP DATABASE IF EXISTS ${database}`);
    } finally {
      await control.end();
    }
  }
});
