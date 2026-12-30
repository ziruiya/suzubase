import { setTimeout as delay } from 'node:timers/promises';
import { maintenanceTenants, withIndexDdl, withTenantTransaction, workerHealth } from '@suzubase/db';
import { runIndexJob } from './runtime-index-worker';
import { ExternalDataService } from './external-apps';
import { deliverNotificationEmail, deliverNotifications, resolveTenantSender, smtpSender } from './notification-worker';
import { cleanupFiles, cleanupSpaceFiles, processSpaceFileCleanup } from './file-maintenance';
import { processPublicFormRetention } from './public-forms';
import { processMailPull } from './mail-pull';
import { ExportService } from './export';
import { ImportExecutionService, ImportFinalizer, ImportOrchestrator, ImportService } from './import';
import { AppSchemaService } from './app-schema';
import { FeatureGateService } from './feature-gates';
import { SpacesService } from './spaces';
import { AuthorizationService } from './authorization';
import { AutomationService } from './automation';
import { NotificationPlanner } from './notification-planner';
import { RecordQueryService } from './record-query';
import { AggregationService } from './aggregation';
import { ChartsService } from './charts';
import { FileService } from './files';
import { RecordService } from './records';
import { SearchIndexer } from './search-indexer';
import { AttachmentExtractionService } from './attachment-extraction';
import { AppPurgeService } from './app-purge';
import { WorkflowRuntimeService } from './workflow-runtime';
import { TenantAdminService } from './tenant-admin';
import { rollupStatistics } from './statistics-rollup';
import { processGovernance } from './governance-worker';
import { processSiem } from './siem-worker';
import { pruneAuditRetention, pruneMailFailureRetention } from './audit-retention';
import { processPush } from './push-worker';
import { processAiUsageRetention } from './ai';

function configuredInteger(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > 87600) throw new Error('Invalid ' + name);
  return value;
}


// R6-6C: worker failure classification. Failures are counted per tenant /
// component / category during the cycle and flushed to worker_health at
// the end of each maintenance cycle (and at the end of the search loop),
// where the tenant admin surface presents them.
const failureWindowStart = new Date();
const failureCounts = new Map<string, {
  tenantId: string; component: string; category: string; count: number; sample: string;
}>();
function classifyFailure(error: unknown): string {
  const code = (error as { code?: string } | null)?.code ?? '';
  const message = error instanceof Error ? error.message : String(error);
  if (code === '55P03' || /lock timeout/i.test(message)) return 'lock_timeout';
  if (code === '57014' || /statement timeout|canceling statement/i.test(message)) return 'query_timeout';
  if (code === '40001') return 'serialization';
  if (['ECONNREFUSED', 'ENOTFOUND', '08006', '08001', '08003'].includes(code)) return 'connection';
  if (/smtp|nodemailer|mail/i.test(message)) return 'smtp';
  return 'error';
}
// GPT R6C P2-02: the persisted failure sample must never carry raw
// exception text -- database and service errors can embed SQL literals,
// URLs, addresses or identifiers. Persist only the error code plus a
// redacted summary with quoted literals, URLs, emails, UUIDs and long
// hex/base64 tokens stripped.
function redactFailureSample(error: unknown): string {
  const code = (error as { code?: string } | null)?.code ?? '';
  const message = error instanceof Error ? error.message : String(error);
  const redacted = message
    .replace(/https?:\/\/\S+/g, '[url]')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '[uuid]')
    .replace(/'[^']*'|"[^"]*"/g, '[...]')
    .replace(/\b[A-Za-z0-9+/=_-]{24,}\b/g, '[token]')
    .replace(/\s+/g, ' ')
    .trim();
  return ((code ? `[${code}] ` : '') + redacted).slice(0, 300);
}
function noteFailure(tenantId: string, component: string, error: unknown) {
  const category = classifyFailure(error);
  const key = tenantId + '|' + component + '|' + category;
  const entry = failureCounts.get(key) ?? { tenantId, component, category, count: 0, sample: '' };
  entry.count++;
  entry.sample = redactFailureSample(error);
  failureCounts.set(key, entry);
}
async function flushWorkerHealth() {
  if (!failureCounts.size) return;
  const entries = [...failureCounts.values()];
  failureCounts.clear();
  const byTenant = new Map<string, typeof entries>();
  for (const entry of entries) {
    const list = byTenant.get(entry.tenantId) ?? [];
    list.push(entry);
    byTenant.set(entry.tenantId, list);
  }
  for (const [tenantId, list] of byTenant) {
    try {
      await withTenantTransaction({ tenantId, userId: '00000000-0000-0000-0000-000000000000' }, async (tx) => {
        for (const entry of list) {
          await tx.insert(workerHealth).values({
            tenantId, component: entry.component, category: entry.category,
            failures: entry.count, sample: entry.sample, windowStart: failureWindowStart.toISOString(),
          });
        }
      });
    } catch (error) {
      console.error('Worker health flush failed', { tenantId, error });
    }
  }
}

async function main() {
  const interval = configuredInteger('MAINTENANCE_INTERVAL_SECONDS', 60);
  const retention = {
    deletedHours: configuredInteger('ATTACHMENT_RETENTION_HOURS', 720),
    temporaryHours: configuredInteger('ATTACHMENT_TEMPORARY_EXPIRY_HOURS', 24),
  };
  let send: ReturnType<typeof smtpSender>;
  try { send = smtpSender(); } catch (error) {
    console.error('SMTP configuration rejected', error instanceof Error ? error.message : String(error));
  }
  const once = process.argv.includes('--once');
  let stopping = false;
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
    stopping = true;
    stop.abort();
  });

  // R5 (contract IV): the search indexer runs on its own short loop so the
  // 5-second index-latency target holds independently of the 60-second
  // maintenance cycle. Lag beyond 30s is logged as the alerting signal and
  // is also exposed on the admin status endpoint.
  const searchIndexer = new SearchIndexer(new AppSchemaService(new AuthorizationService(), new FeatureGateService()));
  const attachmentExtractor = new AttachmentExtractionService();
  const searchLoop = (async () => {
    while (!stopping) {
      try {
        const tenants = await maintenanceTenants();
        for (const context of tenants) {
          if (stopping) break;
          try {
            // R5 gate 2: extraction feeds the indexer -- run it first so
            // its outbox events are committed before the indexer consumes.
            try {
              const extraction = await attachmentExtractor.process(context);
              if (extraction.processed) {
                console.info('Attachment extraction', { tenantId: context.tenantId, ...extraction });
              }
            } catch (error) {
              console.error('Attachment extraction failed', { tenantId: context.tenantId, error });
              noteFailure(context.tenantId, 'attachment-extraction', error);
              if (once) process.exitCode = 1;
            }
            const result = await searchIndexer.process(context);
            if (result.built || result.applied) {
              console.info('Search index', { tenantId: context.tenantId, ...result });
            }
            if (result.lagSeconds > 30) {
              console.warn('Search index lag exceeds 30s', { tenantId: context.tenantId, ...result });
            }
          } catch (error) {
            console.error('Search index failed', { tenantId: context.tenantId, error });
              noteFailure(context.tenantId, 'search-index', error);
            if (once) process.exitCode = 1;
          }
        }
      } catch (error) {
        console.error('Search index tenant enumeration failed', error);
        if (once) process.exitCode = 1;
      }
      if (once) { await flushWorkerHealth(); break; }
      await delay(2000, undefined, { signal: stop.signal }).catch(() => undefined);
    }
  })();
  void searchLoop;
  do {
    try {
      // B2-D X-W8: statistics metering rollup (minute -> hourly ->
      // daily, move semantics, idempotent); failures are logged per
      // tenant inside rollupStatistics and never break the cycle.
      await rollupStatistics();
      // B2-D X-W2: governance analysis (queued manual runs, the daily
      // scheduled run, weekly trend snapshots, retention).
      await processGovernance();
      // BATCH3-A U3-06: AI metering retention (closed-day aggregates,
      // 90-day detail, 13-month aggregates); per-tenant failures are
      // logged inside and never break the cycle.
      await processAiUsageRetention();
      const tenants = await maintenanceTenants();
      for (const context of tenants) {
        if (stopping) break;
        try {
          const notifications = await deliverNotifications(context, Boolean(send));
          if (notifications.inserted) console.info('Notification delivery', { tenantId: context.tenantId, ...notifications });
          // X-M1-S: tenants in tenant-smtp mode send through their
          // own server; resolveTenantSender falls back to the
          // platform sender for everyone else.
          const tenantSend = await resolveTenantSender(context, send);
          if (tenantSend) {
            for (let i = 0; i < 20 && !stopping; i++) {
              if (!await deliverNotificationEmail(context, tenantSend)) break;
            }
          }
          // B2-G X-W6: Web Push fan-out + delivery rides the same
          // per-tenant cycle (scan is downstream of the notifications
          // table itself, so every insert path is covered).
          const push = await processPush(context);
          if (push.created || push.attempted) console.info('Push delivery', { tenantId: context.tenantId, ...push });
        } catch (error) {
          console.error('Notification worker failed', { tenantId: context.tenantId, error });
              noteFailure(context.tenantId, 'notifications', error);
          if (once) process.exitCode = 1;
        }
        try {
          const authorization = new AuthorizationService();
          const schema = new AppSchemaService(authorization, new FeatureGateService());
          const planner = new NotificationPlanner(schema, authorization);
          const externalData = new ExternalDataService(schema, authorization);
          const automation = new AutomationService(schema, authorization,
            new RecordService(schema, authorization, new RecordQueryService(schema, authorization, externalData),
              new FileService(schema, authorization), planner, externalData, new FeatureGateService()),
            new WorkflowRuntimeService(schema, authorization, planner));
          const processed = await automation.processOutbox(context);
          if (processed.events || processed.createdRuns) console.info('Automation outbox', { tenantId: context.tenantId, ...processed });
          const schedules = await automation.processSchedules(context);
          if (schedules.claimedPlans || schedules.resumedSlots || schedules.runsCreated || schedules.slotsSkipped) {
            console.info('Automation schedules', { tenantId: context.tenantId, ...schedules });
          }
          const dateRelative = await automation.processDateRelativeSchedules(context);
          if (dateRelative.backfilledRecords || dateRelative.claimed || dateRelative.missed || dateRelative.invalidated) {
            console.info('Automation date-relative schedules', { tenantId: context.tenantId, ...dateRelative });
          }
          const fileWatches = await automation.processConnectorFileWatches(context);
          if (fileWatches.watches || fileWatches.fired) {
            console.info('Automation connector file watches', { tenantId: context.tenantId, ...fileWatches });
          }
          const excelWatches = await automation.processConnectorExcelWatches(context);
          if (excelWatches.watches || excelWatches.fired) {
            console.info('Automation connector excel watches', { tenantId: context.tenantId, ...excelWatches });
          }
          const webhookDeliveries = await automation.processWebhookDeliveries(context);
          if (webhookDeliveries.attempted) {
            console.info("Automation webhook deliveries", { tenantId: context.tenantId, ...webhookDeliveries });
          }
          const pruned = await automation.pruneRunHistory(context);
          if (pruned.pruned) console.info('Automation run history pruned', { tenantId: context.tenantId, ...pruned });
        } catch (error) {
          console.error('Automation worker failed', { tenantId: context.tenantId, error });
              noteFailure(context.tenantId, 'automation', error);
          if (once) process.exitCode = 1;
        }
        try {
          // B2-E X-W7: SIEM fan-out enqueue, delivery and HEC ack polling.
          const siem = await processSiem(context);
          if (siem.enqueued || siem.attempted || siem.indexed) {
            console.info('SIEM delivery', { tenantId: context.tenantId, ...siem });
          }
        } catch (error) {
          console.error('SIEM worker failed', { tenantId: context.tenantId, error });
          noteFailure(context.tenantId, 'siem', error);
          if (once) process.exitCode = 1;
        }
        try {
          const authorization = new AuthorizationService();
          const schema = new AppSchemaService(authorization, new FeatureGateService());
          const planner = new NotificationPlanner(schema, authorization);
          const admin = new TenantAdminService(schema, authorization,
            new WorkflowRuntimeService(schema, authorization, planner));
          const reservations = await admin.processDueOrganizationReservations(context);
          if (reservations.applied || reservations.failed) {
            console.info('Organization reservations', { tenantId: context.tenantId, ...reservations });
          }
        } catch (error) {
          console.error('Organization reservation worker failed', { tenantId: context.tenantId, error });
          noteFailure(context.tenantId, 'organization-reservations', error);
          if (once) process.exitCode = 1;
        }
        try {
          const authorization = new AuthorizationService();
          const schema = new AppSchemaService(authorization, new FeatureGateService());
          const query = new RecordQueryService(schema, authorization, new ExternalDataService(schema, authorization));
          const charts = new ChartsService(schema, new AggregationService(schema, authorization, query));
          const snapshots = await charts.processScheduledSnapshots(context);
          if (snapshots.created || snapshots.skipped) {
            console.info('Chart snapshots', { tenantId: context.tenantId, ...snapshots });
          }
        } catch (error) {
          console.error('Chart snapshot worker failed', { tenantId: context.tenantId, error });
              noteFailure(context.tenantId, 'chart-snapshots', error);
          if (once) process.exitCode = 1;
        }
        try {
          const exports = new ExportService(new AppSchemaService(new AuthorizationService(), new FeatureGateService()));
          const done = await exports.processQueued(context);
          for (const job of done) {
            if (job.status === 'sealed') console.info('Export sealed', { tenantId: context.tenantId, ...job });
            else if (job.status === 'failed') console.error('Export failed', { tenantId: context.tenantId, ...job });
          }
        } catch (error) {
          console.error('Export worker failed', { tenantId: context.tenantId, error });
              noteFailure(context.tenantId, 'export', error);
          if (once) process.exitCode = 1;
        }
        try {
          const authorization = new AuthorizationService();
          const schema = new AppSchemaService(authorization, new FeatureGateService());
          const imports = new ImportService(schema);
          const orchestrator = new ImportOrchestrator(
            new ImportExecutionService(schema, authorization, imports),
            new ImportFinalizer(schema, authorization, imports), imports, schema);
          const done = await orchestrator.processQueued(context);
          for (const job of done) {
            if (job.status === 'ready') console.info('Import staged', { tenantId: context.tenantId, ...job });
            else if (job.status === 'failed') console.error('Import failed', { tenantId: context.tenantId, ...job });
          }
        } catch (error) {
          console.error('Import worker failed', { tenantId: context.tenantId, error });
              noteFailure(context.tenantId, 'import', error);
          if (once) process.exitCode = 1;
        }
        try {
          // R6-6A: elevation expiry sweep.
          const spacesService = new SpacesService(new AuthorizationService());
          const { expired } = await spacesService.expireElevations(context);
          if (expired) console.info('Elevation sweep', { tenantId: context.tenantId, expired });
        } catch (error) {
          console.error('Elevation sweep failed', { tenantId: context.tenantId, error });
              noteFailure(context.tenantId, 'elevation-sweep', error);
          if (once) process.exitCode = 1;
        }
        try {
          // R6B T5 retention, B2-G X-S9 aligned: login events and tenant
          // audit events both 1095 days (audit-retention.ts).
          const pruned = await pruneAuditRetention(context);
          if (pruned.login || pruned.audit) console.info('Audit retention', { tenantId: context.tenantId, ...pruned });
        } catch (error) {
          console.error('Audit retention failed', { tenantId: context.tenantId, error });
              noteFailure(context.tenantId, 'audit-retention', error);
          if (once) process.exitCode = 1;
        }
        try {
          // Perfection D4 (P-04): mail send failure history retention,
          // 90 days (audit-retention.ts). The first production run's
          // count lands in this log line for the report-back.
          const pruned = await pruneMailFailureRetention(context);
          if (pruned.mailFailures) console.info('Mail failure retention', { tenantId: context.tenantId, ...pruned });
        } catch (error) {
          console.error('Mail failure retention failed', { tenantId: context.tenantId, error });
              noteFailure(context.tenantId, 'mail-failure-retention', error);
          if (once) process.exitCode = 1;
        }
        try {
          // R7-W2 Q11: drive queued application purge tasks.
          const purge = new AppPurgeService(new AuthorizationService(), new AppSchemaService(new AuthorizationService(), new FeatureGateService()));
          const processed = await purge.processPending(context);
          if (processed) console.info('Application purge', { tenantId: context.tenantId, processed });
        } catch (error) {
          console.error('Application purge failed', { tenantId: context.tenantId, error });
              noteFailure(context.tenantId, 'app-purge', error);
          if (once) process.exitCode = 1;
        }
        try {
          const result = await cleanupFiles(context, retention);
          if (result.expiredTemporary || result.purgedDeleted || result.failed) {
            console.info('Attachment cleanup', { tenantId: context.tenantId, ...result });
          }
          if (once && result.failed) process.exitCode = 1;
        } catch (error) {
          console.error('Attachment maintenance failed', { tenantId: context.tenantId, error });
              noteFailure(context.tenantId, 'attachment-maintenance', error);
          if (once) process.exitCode = 1;
        }
        try {
          // J2 (U-J2-05): quarantine retention -- pending expiry at
          // 180 days, discarded/expired metadata deletion at 90 days,
          // unconsumed staged-file purge.
          const j2 = await processPublicFormRetention(context.tenantId);
          if (j2.expired || j2.deletedRows || j2.purgedFiles) {
            console.info('Public form retention', { tenantId: context.tenantId, ...j2 });
          }
        } catch (error) {
          console.error('Public form retention failed', { tenantId: context.tenantId, error });
              noteFailure(context.tenantId, 'public-form-retention', error);
          if (once) process.exitCode = 1;
        }
        try {
          // J4 (X-O1 mail sharing): IMAP pull (5-minute per-account
          // gate), auto sort/transfer, trash retention, storage cap.
          const j4 = await processMailPull(context);
          if (j4.pulled || j4.failedAccounts || j4.purgedTrash || j4.capped) {
            console.info('Mail pull', { tenantId: context.tenantId, ...j4 });
          }
        } catch (error) {
          console.error('Mail pull failed', { tenantId: context.tenantId, error });
              noteFailure(context.tenantId, 'mail-pull', error);
          if (once) process.exitCode = 1;
        }
        try {
          // R7 wave 2 (SPA): space-file retention (staged expiry + deleted purge).
          const spaceResult = await cleanupSpaceFiles(context, retention);
          if (spaceResult.expiredStaged || spaceResult.purgedDeleted || spaceResult.failed) {
            console.info('Space attachment cleanup', { tenantId: context.tenantId, ...spaceResult });
          }
          if (once && spaceResult.failed) process.exitCode = 1;
        } catch (error) {
          console.error('Space attachment maintenance failed', { tenantId: context.tenantId, error });
              noteFailure(context.tenantId, 'space-attachment-maintenance', error);
          if (once) process.exitCode = 1;
        }
        try {
          // R7 wave 2 (SPA): work off space-purge storage cleanup tasks.
          const taskResult = await processSpaceFileCleanup(context);
          if (taskResult.done || taskResult.failed) {
            console.info('Space file cleanup tasks', { tenantId: context.tenantId, ...taskResult });
          }
          if (once && taskResult.failed) process.exitCode = 1;
        } catch (error) {
          console.error('Space file cleanup tasks failed', { tenantId: context.tenantId, error });
              noteFailure(context.tenantId, 'space-file-cleanup', error);
          if (once) process.exitCode = 1;
        }
      }
      const indexConnection = process.env.INDEX_DATABASE_URL;
      if (indexConnection && !stopping) {
        await withIndexDdl(indexConnection, async (ddl) => {
          for (const context of tenants) {
            if (stopping) break;
            const result = await runIndexJob(context, ddl);
            if (result) console.info('Runtime index job', { tenantId: context.tenantId, ...result });
          }
        }).catch((error) => {
          console.error('Runtime index channel failed', error instanceof Error ? error.message : String(error));
          if (once) process.exitCode = 1;
        });
      }
    } catch (error) {
      console.error('Could not enumerate maintenance tenants', error);
      if (once) process.exitCode = 1;
    }
    await flushWorkerHealth();
    if (!once && !stopping) await delay(interval * 1000, undefined, { signal: stop.signal }).catch(() => undefined);
  } while (!once && !stopping);
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
