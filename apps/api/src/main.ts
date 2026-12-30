import 'reflect-metadata';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { JwtModule } from '@nestjs/jwt';
import { SessionController, SessionProfileController, SessionGuard } from './identity';
import { TenantAdminController, TenantAdminService } from './tenant-admin';
import { DirectoryCompatController, DirectoryController, DirectoryCsvService } from './directory-api';
import { AppGroupController, AppGroupService, AppWebhookController, AppWebhookService, BulkDeleteController, BulkDeleteService } from './admin-collab';
import { AuthorizationService } from './authorization';
import { AppSchemaController, AppSchemaService } from './app-schema';
import { DesignerEntryController } from './designer-entry';
import { AppPurgeController, AppPurgeService } from './app-purge';
import { FileController, FileService, maxAttachmentBytes } from './files';
import { ApiTokenController, ApiTokenService } from './api-tokens';
import { NotificationController, NotificationPreferencesController, NotificationService, SystemNotificationController } from './notifications';
import { OAuthController, OAuthService } from './oauth';
import { SamlAdminController, SamlAdminService, SamlController } from './saml';
import { SecureAccessService } from './secure-access-gate';
import { SecureAccessAdminController, SecureAccessAdminService } from './secure-access';
import { PerimeterController, PerimeterService } from './basic-gate';
import { BasicGateAdminController, BasicGateAdminService } from './basic-gate-admin';
import { BrandingService, PublicBrandingController, TenantBrandingController } from './branding';
import { flushRequestMeters, installRequestMetering } from './request-metering';
import { AppStatisticsController, SpaceStatisticsController, StatisticsService } from './statistics';
import { GovernanceController, GovernanceService } from './governance';
import { SiemController, SiemPullController, SiemPullService, SiemService } from './siem';
import { AiAdminController, AiAdminService, AiGatewayController, AiGatewayService, AiProposalController, AiProposalService } from './ai';
import { AiFeaturesController, AiFeaturesService } from './ai-features';
import { FeatureGateController, FeatureGateService } from './feature-gates';
import { ConnectorController, ConnectorService } from './connectors';
import { WorkflowOverviewController, WorkflowOverviewService } from './workflow-overview';
import { ExternalAppsController, ExternalAppsService, ExternalConnectionsController, ExternalDataService, ExternalRecordsController } from './external-apps';
import { ApiErrorShapeFilter } from './locale';
import { NotificationPlanner } from './notification-planner';
import { CommentController, CommentService } from './comments';
import { CsvController, CsvService } from './csv';
import { AppCreationController, AppCreationService } from './app-creation';
import { SpaceTemplatesController, SpaceTemplatesService } from './space-templates';
import { ExportController, ExportService } from './export';
import { ImportController, ImportExecutionService, ImportFinalizer, ImportOrchestrator, ImportService, MigrationController, MigrationGuard, TokenReissueController, maxImportPackageBytes } from './import';
import { RuntimeIndexController, RuntimeIndexService } from './runtime-indexes';
import { SearchService } from './search';
import { GlobalSearchAdminController, GlobalSearchController, GlobalSearchService } from './global-search';
import { SearchTokenAdminController, SearchTokenService } from './search-tokens';
import { PushController } from './push';
import { PeopleController, PeopleFilesController, PeopleFilesService, PeopleService } from './people';
import { PublicFormSettingsController, PublicFormsAdminController, PublicFormsPublicController, PublicFormsService, PublicFormSubmissionsController } from './public-forms';
import { ProfileFieldAdminController, ProfileFieldMemberController, ProfileFieldService } from './profile-fields';
import { MailRecordController, MailSharingController, MailSharingService } from './mail-sharing';
import { SearchIndexer } from './search-indexer';
import { AttachmentExtractionService } from './attachment-extraction';
import { RecordQueryService } from './record-query';
import { WorkflowRuntimeController, WorkflowRuntimeService } from './workflow-runtime';
import { WorkflowDefinitionController, WorkflowDefinitionService } from './workflow-definitions';
import { AutomationController, AutomationService } from './automation';
import { TestrunController, TestrunService } from './testrun';
import { RecordService, RecordsController } from './records';
import { AggregationService } from './aggregation';
import { ChartsController, ChartsService } from './charts';
import { SampleController, SamplePolicy, clientIp } from './sample';
import { IpPolicyService } from './ip-policy';
import { PortalController, PortalService, PortalsService, WidgetDataService } from './portal';
import { PortalAudienceService } from './portal-audience';
import { PlatformPerformanceController, TenantPerformanceController } from './performance';
import { SpacesController, SpacesService } from './spaces';
import { SpaceFileCleanupController, SpaceFilesController, SpaceFilesService } from './space-files';
import { GuestInvitationController, GuestsService, SpaceGuestsController } from './guests';
import { LocalLoginInvitationController, ScimController, ScimService } from './scim';
import { CustomizationController, CustomizationResourceController, CustomizationService } from './customization';
import { CustomizationGovernanceAppController, CustomizationGovernanceService, CustomizationGovernanceTenantController } from './customization-governance';
import { Controller, Get, Module, ServiceUnavailableException } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

import { completeOpenApi } from './openapi';
import { APP_VERSION } from './version';
import { checkDatabase, tenantAuditEvents, withTenantTransaction } from '@suzubase/db';

function requiredSessionSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret?.trim()) throw new Error('SESSION_SECRET must be configured with a non-empty value before the API can start');
  return secret;
}

const sessionSecret = requiredSessionSecret();

@Controller()
class HealthController {

  @Get('health')
  async health() {
    try {
      await checkDatabase();
      // D8 (P-07): the running build's version rides along so a user
      // (or a supporter) can always answer "which version is this?".
      return { status: 'ok', database: 'connected', version: APP_VERSION };
    } catch {
      throw new ServiceUnavailableException('Database unavailable');
    }
  }
}

@Module({
  imports: [JwtModule.register({
    secret: sessionSecret,
    signOptions: { algorithm: 'HS256', expiresIn: '1h', issuer: 'suzubase', audience: 'suzubase-session' },
    verifyOptions: { algorithms: ['HS256'], issuer: 'suzubase', audience: 'suzubase-session' },
  })],
  controllers: [TenantBrandingController, PublicBrandingController, OAuthController, HealthController, SessionController, SessionProfileController, SamlController, SamlAdminController, SecureAccessAdminController, PerimeterController, BasicGateAdminController, SampleController, PortalController, SpacesController, SpaceFilesController, SpaceFileCleanupController, AppSchemaController, DesignerEntryController, RecordsController, ChartsController, WorkflowDefinitionController, WorkflowOverviewController, AutomationController, WorkflowRuntimeController, TenantAdminController, DirectoryController, DirectoryCompatController, ScimController, LocalLoginInvitationController, FileController, NotificationController, NotificationPreferencesController, SystemNotificationController, PushController, PeopleController, PeopleFilesController, CommentController, CsvController, AppCreationController, SpaceTemplatesController, ApiTokenController, RuntimeIndexController, ExportController, ImportController, MigrationController, TokenReissueController, GlobalSearchController, GlobalSearchAdminController, SearchTokenAdminController, AppGroupController, BulkDeleteController, AppWebhookController, SpaceGuestsController, GuestInvitationController, AppPurgeController, CustomizationController, CustomizationResourceController, TestrunController, AppStatisticsController, SpaceStatisticsController, GovernanceController, SiemController, SiemPullController, AiAdminController, AiGatewayController, AiProposalController, AiFeaturesController, FeatureGateController, ConnectorController, TenantPerformanceController, PlatformPerformanceController, ExternalConnectionsController, ExternalAppsController, ExternalRecordsController, PublicFormSettingsController, PublicFormsAdminController, PublicFormSubmissionsController, PublicFormsPublicController, ProfileFieldAdminController, ProfileFieldMemberController, MailSharingController, MailRecordController, CustomizationGovernanceTenantController, CustomizationGovernanceAppController],
  providers: [{ provide: APP_FILTER, useClass: ApiErrorShapeFilter }, BrandingService, AuthorizationService, SessionGuard, IpPolicyService, SecureAccessService, SecureAccessAdminService, PerimeterService, BasicGateAdminService, SamlAdminService, SamplePolicy, PortalService, PortalsService, WidgetDataService, SpacesService, SpaceFilesService, AppSchemaService, RecordService, RecordQueryService, AggregationService, ChartsService, WorkflowDefinitionService, WorkflowOverviewService, AutomationService, WorkflowRuntimeService, TenantAdminService, DirectoryCsvService, ScimService, FileService, SearchService, GlobalSearchService, SearchTokenService, SearchIndexer, AttachmentExtractionService, OAuthService, NotificationService, NotificationPlanner, CommentService, CsvService, AppCreationService, SpaceTemplatesService, ApiTokenService, RuntimeIndexService, ExportService, ImportService, ImportExecutionService, ImportFinalizer, ImportOrchestrator, MigrationGuard, AppGroupService, BulkDeleteService, AppWebhookService, GuestsService, AppPurgeService, CustomizationService, TestrunService, StatisticsService, GovernanceService, SiemService, SiemPullService, AiAdminService, AiGatewayService, AiProposalService, AiFeaturesService, FeatureGateService, ConnectorService, PortalAudienceService, ExternalDataService, ExternalAppsService, PeopleService, PeopleFilesService, PublicFormsService, ProfileFieldService, MailSharingService, CustomizationGovernanceService],

})
class AppModule {}

/**
 * R6-6A strict inbound rate limiting (governance over the R1-11 baseline):
 * sliding 60-second windows in three dimensions -- client IP (total gate),
 * normalized principal, and endpoint tier (read / write / export). Session
 * principals are normalized by verified JWT claims (tenant + user), so
 * re-login cannot multiply a budget; API tokens (sb1_) key on the token
 * hash, stable per token. 429s carry a unified body + Retry-After. Hits
 * with a resolvable tenant are written to the tenant audit trail
 * (security.rate_limited, self-throttled to one row per tenant per
 * minute); unresolvable hits go to the structured system throttle log.
 * Health and docs are exempt. Every tier is env-overridable; 0 disables.
 */
function verifySessionJwt(token: string, secret: string | undefined): { tenantId: string; userId: string } | undefined {
  if (!secret) return undefined;
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const [head, body, signature] = parts;
    const expected = createHmac('sha256', secret).update(`${head}.${body}`).digest();
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (payload.iss !== 'suzubase' || payload.aud !== 'suzubase-session') return undefined;
    if (typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now()) return undefined;
    if (typeof payload.tenantId !== 'string' || typeof payload.sub !== 'string') return undefined;
    return { tenantId: payload.tenantId, userId: payload.sub };
  } catch {
    return undefined;
  }
}

function installRateLimit(adapter: FastifyAdapter) {
  // GPT P1-04: invalid configuration (NaN, negative, non-numeric) falls back
  // to the safe default instead of silently disabling or breaking the layer.
  const parseLimit = (raw: string | undefined, fallback: number): number => {
    if (raw === undefined) return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
  };
  const ipLimit = parseLimit(process.env.RATE_LIMIT_IP_PER_MINUTE, 10000);
  const readLimit = parseLimit(process.env.RATE_LIMIT_READ_PER_MINUTE ?? process.env.RATE_LIMIT_PRINCIPAL_PER_MINUTE, 3000);
  const writeLimit = parseLimit(process.env.RATE_LIMIT_WRITE_PER_MINUTE, 1000);
  const exportLimit = parseLimit(process.env.RATE_LIMIT_EXPORT_PER_MINUTE, 60);
  if (!(ipLimit > 0) && !(readLimit > 0) && !(writeLimit > 0) && !(exportLimit > 0)) return;
  // Hard bound on tracked identities: beyond the cap the oldest windows are
  // evicted (their counters restart), so memory stays bounded no matter how
  // many distinct IPs or credentials a flood presents.
  const maxKeys = 20000;
  const windows = new Map<string, number[]>();
  const hit = (key: string, limit: number, now: number): number | undefined => {
    if (!(limit > 0)) return undefined;
    let entries = windows.get(key);
    if (entries === undefined) {
      if (windows.size >= maxKeys) {
        for (const oldest of windows.keys()) { windows.delete(oldest); if (windows.size < maxKeys) break; }
      }
      entries = [];
      windows.set(key, entries);
    }
    const fresh = entries.filter((at) => now - at < 60_000);
    if (fresh.length >= limit) {
      // Rejected requests do not extend the window and are not recorded.
      windows.set(key, fresh);
      return Math.max(1, Math.ceil((fresh[0] + 60_000 - now) / 1000));
    }
    fresh.push(now);
    windows.set(key, fresh);
    return undefined;
  };
  const principalOf = (request: { headers: Record<string, unknown> }):
    { key: string; tenantId?: string; userId?: string } | undefined => {
    const header = String(request.headers.authorization ?? '');
    if (!header.startsWith('Bearer ')) return undefined;
    const credential = header.slice('Bearer '.length).trim();
    if (credential.startsWith('sb1_')) {
      return { key: `token:${createHash('sha256').update(credential).digest('hex')}` };
    }
    const claims = verifySessionJwt(credential, sessionSecret);
    if (claims) return { key: `user:${claims.tenantId}:${claims.userId}`, tenantId: claims.tenantId, userId: claims.userId };
    return { key: `bearer:${createHash('sha256').update(credential).digest('hex')}` };
  };
  const tierOf = (method: string, url: string): { tier: 'read' | 'write' | 'export' | 'ip'; limit: number } => {
    if (url.includes('/export')) return { tier: 'export', limit: exportLimit };
    return method === 'GET' || method === 'HEAD'
      ? { tier: 'read', limit: readLimit }
      : { tier: 'write', limit: writeLimit };
  };
  const auditThrottle = new Map<string, number>();
  const recordHit = (principal: { tenantId?: string; userId?: string } | undefined,
    tier: string, limit: number, url: string, method: string) => {
    if (principal?.tenantId && principal?.userId) {
      const tenantId = principal.tenantId;
      const userId = principal.userId;
      const last = auditThrottle.get(tenantId) ?? 0;
      const now = Date.now();
      if (now - last < 60_000) return;
      auditThrottle.set(tenantId, now);
      void withTenantTransaction({ tenantId, userId }, async (tx) => {
        await tx.insert(tenantAuditEvents).values({
          tenantId, actorId: userId, action: 'security.rate_limited',
          targetType: 'rate_limit', targetId: null,
          detail: { tier, method, path: url, limit },
        });
      }).catch(() => console.warn('rate-limit audit write failed', { tenantId }));
    } else {
      console.warn('rate_limited', { tier, method, path: url, limit });
    }
  };
  adapter.getInstance().addHook('onRequest', (request, reply, done) => {
    const url = request.url.split('?')[0];
    if (url === '/health' || url.startsWith('/docs')) return done();
    const now = Date.now();
    // GPT R6C P2-01: resolve the principal before the IP gate so an
    // IP-tier hit is still attributed to the tenant audit trail when the
    // credential resolves to one; the 429 behaviour is unchanged.
    const principal = principalOf(request);
    const ipRetry = hit(`ip:${clientIp(request)}`, ipLimit, now);
    if (ipRetry !== undefined) {
      recordHit(principal, 'ip', ipLimit, url, request.method);
      reply.header('Retry-After', String(ipRetry));
      return reply.status(429).send({ statusCode: 429, message: 'Too many requests' });
    }
    if (principal) {
      const { tier, limit } = tierOf(request.method, url);
      const retryAfter = hit(`principal:${principal.key}:${tier}`, limit, now);
      if (retryAfter !== undefined) {
        recordHit(principal, tier, limit, url, request.method);
        reply.header('Retry-After', String(retryAfter));
        return reply.status(429).send({ statusCode: 429, message: 'Too many requests' });
      }
    }
    if (windows.size > 10000) { // opportunistic cleanup of idle keys
      for (const [key, entries] of windows) if (!entries.length || now - entries[entries.length - 1] >= 60_000) windows.delete(key);
    }
    return done();
  });
}

async function main() {
  const adapter = new FastifyAdapter();
  // B2-D X-W8: metering hooks are installed BEFORE the rate limiter
  // so a request the limiter short-circuits with 429 still has its
  // attribution captured for the onResponse outcome classification.
  installRequestMetering(adapter.getInstance(), sessionSecret);
  installRateLimit(adapter);
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, adapter);
  // Route-scoped body limits (Wave C gap fix): a single global parser limit
  // of maxAttachmentBytes made every import package above 8 MB die in the
  // parser before the (tenant-admin-only) upload handler could run. The
  // streaming parser below enforces maxImportPackageBytes ONLY for
  // POST /imports/upload and keeps maxAttachmentBytes for all other
  // octet-stream routes (single attachment uploads); the attachment service
  // additionally enforces each application's own configured limit.
  // B2-B seg3 (X-S6): SCIM clients send application/scim+json (RFC 7644
  // §3.1); parse it exactly like JSON.
  const fastify = adapter.getInstance();
  fastify.addContentTypeParser('application/scim+json', { parseAs: 'string', bodyLimit: 1_048_576 },
    fastify.getDefaultJsonParser('error', 'error'));
  // B2-C X-S4: tenant branding uploads send their natural image type;
  // parse as a raw buffer (the service sniffs the real format itself and
  // rejects anything that is not PNG / JPEG / WebP).
  for (const imageType of ['image/png', 'image/jpeg', 'image/webp']) {
    adapter.getInstance().addContentTypeParser(imageType,
      { parseAs: 'buffer', bodyLimit: 5 * 1024 * 1024 },
      (_request: unknown, body: Buffer, done: (error: Error | null, body?: Buffer) => void) => done(null, body));
  }
  adapter.getInstance().addContentTypeParser('application/octet-stream',
    (request, payload, done) => {
      const limit = request.url.startsWith('/imports/upload')
        ? maxImportPackageBytes : maxAttachmentBytes;
      const chunks: Buffer[] = [];
      let size = 0;
      let finished = false;
      payload.on('data', (chunk: Buffer) => {
        if (finished) return;
        size += chunk.length;
        if (size > limit) {
          finished = true;
          // C6 (U-11): a too-large upload must say the limit and the
          // size it received, never a bare "Payload too large".
          const error = new Error('Request body is too large') as Error & {
            statusCode: number; limitBytes: number; receivedBytes: number;
          };
          error.statusCode = 413;
          error.limitBytes = limit;
          error.receivedBytes = size;
          done(error);
          return;
        }
        chunks.push(chunk);
      });
      payload.on('end', () => {
        if (!finished) { finished = true; done(null, Buffer.concat(chunks)); }
      });
      payload.on('error', (error: Error) => {
        if (!finished) { finished = true; done(error); }
      });
    });
  const config = new DocumentBuilder().setTitle('SuzuBase').setVersion('2.0.0')
    .addBearerAuth({ type: 'http', scheme: 'bearer', description: 'Send a session JWT, an app token (sb1_) on supported app routes, or a directory management token (sbd1_) on /directory routes declaring its scope. Token administration requires a session.' }).build();
  SwaggerModule.setup('docs', app, () => completeOpenApi(SwaggerModule.createDocument(app, config)));
  await app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0');
  installGracefulShutdown(app);
}

// N4 HYG-F1: graceful shutdown. SIGTERM/SIGINT close the HTTP server
// (in-flight requests finish, so their metering outcomes are recorded),
// then the pending request meters are flushed, then the process exits
// 0. A hard deadline guarantees termination: if any step wedges, the
// process exits 1 instead of hanging past the supervisor's grace
// window. Before this fix the API survived SIGTERM indefinitely
// because request-metering's flush-only listener suppressed the
// default termination.
const SHUTDOWN_DEADLINE_MS = 10_000;

function installGracefulShutdown(app: NestFastifyApplication): void {
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const deadline = setTimeout(() => {
      console.error(`Graceful shutdown exceeded ${SHUTDOWN_DEADLINE_MS}ms after ${signal}; forcing exit`);
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS);
    deadline.unref();
    void (async () => {
      try { await app.close(); } catch (error) {
        console.error('HTTP server close failed during shutdown', error);
      }
      try { await flushRequestMeters(); } catch (error) {
        console.error('Request metering flush failed during shutdown', error);
      }
      clearTimeout(deadline);
      process.exit(0);
    })();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

void main();
