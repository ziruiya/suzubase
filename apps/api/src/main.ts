import 'reflect-metadata';
import { createHash, randomBytes } from 'node:crypto';
import { JwtModule } from '@nestjs/jwt';
import { SessionController, SessionProfileController, SessionGuard } from './identity';
import { TenantAdminController, TenantAdminService } from './tenant-admin';
import { AppGroupController, AppGroupService, AppWebhookController, AppWebhookService, BulkDeleteController, BulkDeleteService } from './admin-collab';
import { AuthorizationService } from './authorization';
import { AppSchemaController, AppSchemaService } from './app-schema';
import { FileController, FileService, maxAttachmentBytes } from './files';
import { ApiTokenController, ApiTokenService } from './api-tokens';
import { NotificationController, NotificationPreferencesController, NotificationService, SystemNotificationController } from './notifications';
import { NotificationPlanner } from './notification-planner';
import { CommentController, CommentService } from './comments';
import { CsvController, CsvService } from './csv';
import { ExportController, ExportService } from './export';
import { ImportController, ImportExecutionService, ImportFinalizer, ImportOrchestrator, ImportService, MigrationController, MigrationGuard, TokenReissueController, maxImportPackageBytes } from './import';
import { RuntimeIndexController, RuntimeIndexService } from './runtime-indexes';
import { SearchService } from './search';
import { GlobalSearchAdminController, GlobalSearchController, GlobalSearchService } from './global-search';
import { SearchIndexer } from './search-indexer';
import { AttachmentExtractionService } from './attachment-extraction';
import { RecordQueryService } from './record-query';
import { WorkflowRuntimeController, WorkflowRuntimeService } from './workflow-runtime';
import { WorkflowDefinitionController, WorkflowDefinitionService } from './workflow-definitions';
import { AutomationController, AutomationService } from './automation';
import { RecordService, RecordsController } from './records';
import { AggregationService } from './aggregation';
import { ChartsController, ChartsService } from './charts';
import { SampleController, SamplePolicy, clientIp } from './sample';
import { PortalController, PortalService, PortalsService, WidgetDataService } from './portal';
import { SpacesController, SpacesService } from './spaces';
import { Controller, Get, Module, ServiceUnavailableException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

import { completeOpenApi } from './openapi';
import { checkDatabase } from '@suzubase/db';

@Controller()
class HealthController {

  @Get('health')
  async health() {
    try {
      await checkDatabase();
      return { status: 'ok', database: 'connected' };
    } catch {
      throw new ServiceUnavailableException('Database unavailable');
    }
  }
}

@Module({
  imports: [JwtModule.register({
    secret: process.env.SESSION_SECRET ?? randomBytes(32).toString('hex'),
    signOptions: { algorithm: 'HS256', expiresIn: '1h', issuer: 'suzubase', audience: 'suzubase-session' },
    verifyOptions: { algorithms: ['HS256'], issuer: 'suzubase', audience: 'suzubase-session' },
  })],
  controllers: [HealthController, SessionController, SessionProfileController, SampleController, PortalController, SpacesController, AppSchemaController, RecordsController, ChartsController, WorkflowDefinitionController, AutomationController, WorkflowRuntimeController, TenantAdminController, FileController, NotificationController, NotificationPreferencesController, SystemNotificationController, CommentController, CsvController, ApiTokenController, RuntimeIndexController, ExportController, ImportController, MigrationController, TokenReissueController, GlobalSearchController, GlobalSearchAdminController, AppGroupController, BulkDeleteController, AppWebhookController],
  providers: [AuthorizationService, SessionGuard, SamplePolicy, PortalService, PortalsService, WidgetDataService, SpacesService, AppSchemaService, RecordService, RecordQueryService, AggregationService, ChartsService, WorkflowDefinitionService, AutomationService, WorkflowRuntimeService, TenantAdminService, FileService, SearchService, GlobalSearchService, SearchIndexer, AttachmentExtractionService, NotificationService, NotificationPlanner, CommentService, CsvService, ApiTokenService, RuntimeIndexService, ExportService, ImportService, ImportExecutionService, ImportFinalizer, ImportOrchestrator, MigrationGuard, AppGroupService, BulkDeleteService, AppWebhookService],

})
class AppModule {}

/**
 * R1-11 basic inbound rate limiting (full governance lands in R6): sliding
 * 60-second windows per client IP and per credential principal (the bearer
 * value is hashed, never stored). Health and docs are exempt. Defaults are
 * sized so dense legitimate use behind one NAT address (many users, unread
 * polling) is never throttled; thresholds are env-overridable, 0 disables.
 */
function installRateLimit(adapter: FastifyAdapter) {
  // GPT P1-04: invalid configuration (NaN, negative, non-numeric) falls back
  // to the safe default instead of silently disabling or breaking the layer.
  const parseLimit = (raw: string | undefined, fallback: number): number => {
    if (raw === undefined) return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
  };
  const ipLimit = parseLimit(process.env.RATE_LIMIT_IP_PER_MINUTE, 10000);
  const principalLimit = parseLimit(process.env.RATE_LIMIT_PRINCIPAL_PER_MINUTE, 3000);
  if (!(ipLimit > 0) && !(principalLimit > 0)) return;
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
  adapter.getInstance().addHook('onRequest', (request, reply, done) => {
    const url = request.url.split('?')[0];
    if (url === '/health' || url.startsWith('/docs')) return done();
    const now = Date.now();
    const retryAfter = hit(`ip:${clientIp(request)}`, ipLimit, now) ??
      hit(`principal:${createHash('sha256').update(String(request.headers.authorization ?? '')).digest('hex')}`,
        request.headers.authorization ? principalLimit : 0, now);
    if (retryAfter !== undefined) {
      reply.header('Retry-After', String(retryAfter));
      return reply.status(429).send({ statusCode: 429, message: 'Too many requests' });
    }
    if (windows.size > 10000) { // opportunistic cleanup of idle keys
      for (const [key, entries] of windows) if (!entries.length || now - entries[entries.length - 1] >= 60_000) windows.delete(key);
    }
    return done();
  });
}

async function main() {
  const adapter = new FastifyAdapter();
  installRateLimit(adapter);
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, adapter);
  // Route-scoped body limits (Wave C gap fix): a single global parser limit
  // of maxAttachmentBytes made every import package above 8 MB die in the
  // parser before the (tenant-admin-only) upload handler could run. The
  // streaming parser below enforces maxImportPackageBytes ONLY for
  // POST /imports/upload and keeps maxAttachmentBytes for all other
  // octet-stream routes (single attachment uploads); the attachment service
  // additionally enforces each application's own configured limit.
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
          const error = new Error('Request body is too large') as Error & { statusCode: number };
          error.statusCode = 413;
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
  const config = new DocumentBuilder().setTitle('SuzuBase').setVersion('1')
    .addBearerAuth({ type: 'http', scheme: 'bearer', description: 'Send a session JWT or an app token on supported app routes. Token administration requires a session.' }).build();
  SwaggerModule.setup('docs', app, () => completeOpenApi(SwaggerModule.createDocument(app, config)));
  await app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0');
}

void main();
