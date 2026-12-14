import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Injectable, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { and, appCustomizationResourceVersions, appCustomizationResources, apps, eq, isNull, sql, TenantContext, withTenantTransaction } from '@suzubase/db';
import { z } from 'zod';
import { AuthorizationService } from './authorization';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { identifier, parseInput } from './validation';
import { writeTenantAudit } from './tenant-audit';
import { CustomizationGovernanceService } from './customization-governance';

const resourceInput = z.strictObject({
  name: z.string().trim().min(1).max(120).regex(/^[^\x00\p{Surrogate}]*$/u),
  kind: z.enum(['javascript', 'css']),
  content: z.string().max(2 * 1024 * 1024),
  sortOrder: z.int().min(0).max(100000).optional(),
  enabled: z.boolean().optional(),
});
const resourcePatch = z.strictObject({
  name: z.string().trim().min(1).max(120).regex(/^[^\x00\p{Surrogate}]*$/u).optional(),
  content: z.string().max(2 * 1024 * 1024).optional(),
  kind: z.enum(['javascript', 'css']).optional(),
  sortOrder: z.int().min(0).max(100000).optional(),
  enabled: z.boolean().optional(),
}).refine((value) => Object.keys(value).length > 0);
const reorderInput = z.strictObject({
  items: z.array(z.strictObject({ id: identifier, sortOrder: z.int().min(0).max(100000) }))
    .min(1).max(100),
});
const resourceVersionInput = z.strictObject({ version: z.int().min(1) });

function hashContent(content: string) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function secret(): string {
  const value = process.env.SESSION_SECRET;
  if (!value?.trim()) throw new Error('SESSION_SECRET must be configured');
  return value;
}

function signCapability(payload: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', secret()).update(body).digest('base64url');
  return `${body}.${signature}`;
}

function verifyCapability(token: string): Record<string, unknown> | undefined {
  const [body, signature] = token.split('.');
  if (!body || !signature) return undefined;
  const expected = createHmac('sha256', secret()).update(body).digest();
  const actual = Buffer.from(signature, 'base64url');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (typeof payload.expiresAt !== 'number' || payload.expiresAt <= Date.now()) return undefined;
    if (typeof payload.tenantId !== 'string' || typeof payload.userId !== 'string'
      || typeof payload.appId !== 'string' || typeof payload.sessionId !== 'string') return undefined;
    if (!/^[a-f0-9-]{36}$/i.test(payload.tenantId) || !/^[a-f0-9-]{36}$/i.test(payload.userId)
      || !/^[a-f0-9-]{36}$/i.test(payload.appId)) return undefined;
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(payload.sessionId)) return undefined;
    return payload;
  } catch {
    return undefined;
  }
}

function validateContent(kind: 'javascript' | 'css', content: string) {
  if (Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024) throw new BadRequestException('Resource exceeds 2 MB');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(content)) throw new BadRequestException('Resource contains control characters');
  if (kind === 'javascript') {
    if (/\beval\s*\(|\bnew\s+Function\s*\(|\bimport\s*\(|\bimport\s+[A-Za-z{*]|webpackIgnore|external_import/u.test(content)) {
      throw new BadRequestException('JavaScript must not use eval, Function, or dynamic module loading');
    }
  } else {
    if (/(@import\b|expression\s*\(|javascript\s*:|-moz-binding\b|behavior\s*:|url\s*\()/iu.test(content)) {
      throw new BadRequestException('CSS contains a prohibited import or executable construct');
    }
  }
}

@Injectable()
export class CustomizationService {
  constructor(
    private readonly authorization: AuthorizationService,
    private readonly governance: CustomizationGovernanceService,
  ) {}

  async list(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      const [app] = await tx.select({ id: apps.id }).from(apps).where(and(
        this.authorization.appManagementScope(context), eq(apps.id, appId),
      ));
      if (!app) throw new ForbiddenException('No permission');
      const rows = await tx.select().from(appCustomizationResources).where(and(
        eq(appCustomizationResources.tenantId, context.tenantId),
        eq(appCustomizationResources.appId, appId),
        isNull(appCustomizationResources.deletedAt),
      )).orderBy(appCustomizationResources.sortOrder, appCustomizationResources.createdAt);
      return rows.map(({ content: _content, ...row }) => ({ ...row, sha256: row.sha256 }));
    });
  }

  async upload(context: TenantContext, appId: string, body: z.infer<typeof resourceInput>) {
    validateContent(body.kind, body.content);
    return withTenantTransaction(context, async (tx) => {
      const [app] = await tx.select({ id: apps.id }).from(apps).where(and(
        this.authorization.appManagementScope(context), eq(apps.id, appId),
      ));
      if (!app) throw new ForbiddenException('No permission');
      await this.governance.assertDirectCustomizationAllowed(tx, context, appId, 'app.customization_resource.upload');
      const [previous] = await tx.select({ version: appCustomizationResources.version })
        .from(appCustomizationResources).where(and(
          eq(appCustomizationResources.tenantId, context.tenantId),
          eq(appCustomizationResources.appId, appId),
          isNull(appCustomizationResources.deletedAt),
        )).orderBy(sql`${appCustomizationResources.version} DESC`).limit(1);
      const sha256 = hashContent(body.content);
      const [row] = await tx.insert(appCustomizationResources).values({
        tenantId: context.tenantId,
        appId,
        name: body.name,
        kind: body.kind,
        mimeType: body.kind === 'javascript' ? 'text/javascript' : 'text/css',
        content: body.content,
        sha256,
        version: (previous?.version ?? 0) + 1,
        sortOrder: body.sortOrder ?? 0,
        enabled: body.enabled ?? true,
        createdBy: context.userId,
        updatedBy: context.userId,
      }).returning();
      await tx.insert(appCustomizationResourceVersions).values({
        tenantId: context.tenantId, appId, resourceId: row.id, version: row.version,
        kind: row.kind, mimeType: row.mimeType, content: row.content, sha256: row.sha256,
        createdBy: context.userId,
      });
      await writeTenantAudit(tx, context, 'app.customization_resource.upload', 'app-customization-resource', row.id,
        { appId, name: row.name, kind: row.kind, sha256, version: row.version });
      return { ...row, content: undefined };
    });
  }

  async patch(context: TenantContext, appId: string, id: string, body: z.infer<typeof resourcePatch>) {
    return withTenantTransaction(context, async (tx) => {
      const [app] = await tx.select({ id: apps.id }).from(apps).where(and(
        this.authorization.appManagementScope(context), eq(apps.id, appId),
      ));
      if (!app) throw new ForbiddenException('No permission');
      await this.governance.assertDirectCustomizationAllowed(tx, context, appId, 'app.customization_resource.update');
      const [current] = await tx.select().from(appCustomizationResources).where(and(
        eq(appCustomizationResources.tenantId, context.tenantId),
        eq(appCustomizationResources.appId, appId),
        eq(appCustomizationResources.id, id),
        isNull(appCustomizationResources.deletedAt),
      )).for('update');
      if (!current) throw new ForbiddenException('No permission');
      const kind = body.kind ?? current.kind as 'javascript' | 'css';
      const content = body.content ?? current.content;
      validateContent(kind, content);
      const sha256 = hashContent(content);
      const changedContent = body.content !== undefined || body.kind !== undefined;
      const [row] = await tx.update(appCustomizationResources).set({
        ...(body.name !== undefined && { name: body.name }),
        ...(body.kind !== undefined && { kind: body.kind, mimeType: body.kind === 'javascript' ? 'text/javascript' : 'text/css' }),
        ...(body.sortOrder !== undefined && { sortOrder: body.sortOrder }),
        ...(body.enabled !== undefined && { enabled: body.enabled }),
        ...(changedContent && { content, sha256, version: current.version + 1 }),
        updatedBy: context.userId,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(appCustomizationResources.tenantId, context.tenantId),
        eq(appCustomizationResources.appId, appId),
        eq(appCustomizationResources.id, id),
      )).returning();
      if (changedContent) {
        await tx.insert(appCustomizationResourceVersions).values({
          tenantId: context.tenantId, appId, resourceId: row.id, version: row.version,
          kind: row.kind, mimeType: row.mimeType, content: row.content, sha256: row.sha256,
          createdBy: context.userId,
        });
      }
      await writeTenantAudit(tx, context, 'app.customization_resource.update', 'app-customization-resource', id,
        { appId, version: row.version, sha256, enabled: row.enabled });
      return { ...row, content: undefined };
    });
  }

  async versions(context: TenantContext, appId: string, id: string) {
    return withTenantTransaction(context, async (tx) => {
      const [app] = await tx.select({ id: apps.id }).from(apps).where(and(
        this.authorization.appManagementScope(context), eq(apps.id, appId),
      ));
      if (!app) throw new ForbiddenException('No permission');
      const [resource] = await tx.select({ id: appCustomizationResources.id }).from(appCustomizationResources).where(and(
        eq(appCustomizationResources.tenantId, context.tenantId),
        eq(appCustomizationResources.appId, appId),
        eq(appCustomizationResources.id, id),
        isNull(appCustomizationResources.deletedAt),
      ));
      if (!resource) throw new ForbiddenException('No permission');
      return tx.select({
        version: appCustomizationResourceVersions.version,
        kind: appCustomizationResourceVersions.kind,
        sha256: appCustomizationResourceVersions.sha256,
        createdBy: appCustomizationResourceVersions.createdBy,
        createdAt: appCustomizationResourceVersions.createdAt,
      }).from(appCustomizationResourceVersions).where(and(
        eq(appCustomizationResourceVersions.tenantId, context.tenantId),
        eq(appCustomizationResourceVersions.appId, appId),
        eq(appCustomizationResourceVersions.resourceId, id),
      )).orderBy(sql`${appCustomizationResourceVersions.version} DESC`);
    });
  }

  async rollback(context: TenantContext, appId: string, id: string, targetVersion: number) {
    return withTenantTransaction(context, async (tx) => {
      const [app] = await tx.select({ id: apps.id }).from(apps).where(and(
        this.authorization.appManagementScope(context), eq(apps.id, appId),
      ));
      if (!app) throw new ForbiddenException('No permission');
      const [current] = await tx.select().from(appCustomizationResources).where(and(
        eq(appCustomizationResources.tenantId, context.tenantId),
        eq(appCustomizationResources.appId, appId),
        eq(appCustomizationResources.id, id),
        isNull(appCustomizationResources.deletedAt),
      )).for('update');
      if (!current) throw new ForbiddenException('No permission');
      const [snapshot] = await tx.select().from(appCustomizationResourceVersions).where(and(
        eq(appCustomizationResourceVersions.tenantId, context.tenantId),
        eq(appCustomizationResourceVersions.appId, appId),
        eq(appCustomizationResourceVersions.resourceId, id),
        eq(appCustomizationResourceVersions.version, targetVersion),
      ));
      if (!snapshot) throw new BadRequestException('Customization version not found');
      if (hashContent(snapshot.content) !== snapshot.sha256) {
        throw new BadRequestException('Customization version hash verification failed');
      }
      validateContent(snapshot.kind as 'javascript' | 'css', snapshot.content);
      const version = current.version + 1;
      const [row] = await tx.update(appCustomizationResources).set({
        kind: snapshot.kind,
        mimeType: snapshot.mimeType,
        content: snapshot.content,
        sha256: snapshot.sha256,
        version,
        updatedBy: context.userId,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(appCustomizationResources.tenantId, context.tenantId),
        eq(appCustomizationResources.appId, appId),
        eq(appCustomizationResources.id, id),
      )).returning();
      await tx.insert(appCustomizationResourceVersions).values({
        tenantId: context.tenantId, appId, resourceId: id, version,
        kind: row.kind, mimeType: row.mimeType, content: row.content, sha256: row.sha256,
        createdBy: context.userId,
      });
      await writeTenantAudit(tx, context, 'app.customization_resource.rollback', 'app-customization-resource', id,
        { appId, restoredVersion: snapshot.version, version, sha256: row.sha256 });
      return { ...row, content: undefined, restoredVersion: snapshot.version };
    });
  }

  async reorder(context: TenantContext, appId: string, body: z.infer<typeof reorderInput>) {
    return withTenantTransaction(context, async (tx) => {
      const [app] = await tx.select({ id: apps.id }).from(apps).where(and(
        this.authorization.appManagementScope(context), eq(apps.id, appId),
      ));
      if (!app) throw new ForbiddenException('No permission');
      await this.governance.assertDirectCustomizationAllowed(tx, context, appId, 'app.customization_resource.reorder');
      for (const item of body.items) {
        await tx.update(appCustomizationResources).set({ sortOrder: item.sortOrder, updatedBy: context.userId })
          .where(and(eq(appCustomizationResources.tenantId, context.tenantId),
            eq(appCustomizationResources.appId, appId), eq(appCustomizationResources.id, item.id),
            isNull(appCustomizationResources.deletedAt)));
      }
      await writeTenantAudit(tx, context, 'app.customization_resource.reorder', 'app', appId,
        { items: body.items });
      return { ok: true };
    });
  }

  async remove(context: TenantContext, appId: string, id: string) {
    return withTenantTransaction(context, async (tx) => {
      const [app] = await tx.select({ id: apps.id }).from(apps).where(and(
        this.authorization.appManagementScope(context), eq(apps.id, appId),
      ));
      if (!app) throw new ForbiddenException('No permission');
      await this.governance.assertDirectCustomizationAllowed(tx, context, appId, 'app.customization_resource.delete');
      const [row] = await tx.update(appCustomizationResources).set({ deletedAt: sql`clock_timestamp()`, updatedBy: context.userId })
        .where(and(eq(appCustomizationResources.tenantId, context.tenantId),
          eq(appCustomizationResources.appId, appId), eq(appCustomizationResources.id, id),
          isNull(appCustomizationResources.deletedAt))).returning();
      if (!row) throw new ForbiddenException('No permission');
      await writeTenantAudit(tx, context, 'app.customization_resource.delete', 'app-customization-resource', id,
        { appId, sha256: row.sha256, version: row.version });
      return { ok: true };
    });
  }

  async emergencyDisable(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      const [app] = await tx.select({ id: apps.id }).from(apps).where(and(
        this.authorization.appManagementScope(context), eq(apps.id, appId),
      ));
      if (!app) throw new ForbiddenException('No permission');
      const rows = await tx.update(appCustomizationResources).set({
        enabled: false,
        updatedBy: context.userId,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(appCustomizationResources.tenantId, context.tenantId),
        eq(appCustomizationResources.appId, appId),
        eq(appCustomizationResources.enabled, true),
        isNull(appCustomizationResources.deletedAt),
      )).returning({ id: appCustomizationResources.id });
      await writeTenantAudit(tx, context, 'app.customization_resource.emergency_disable', 'app', appId,
        { appId, disabledResourceCount: rows.length });
      return { disabled: rows.length };
    });
  }

  async bootstrap(context: TenantContext, appId: string, sessionId: string) {
    return withTenantTransaction(context, async (tx) => {
      const [app] = await tx.select({ id: apps.id }).from(apps).where(
        this.authorization.appScope(context, appId, 'view'),
      );
      if (!app) throw new ForbiddenException('No permission');
      const rows = await tx.select({
        id: appCustomizationResources.id, kind: appCustomizationResources.kind, mimeType: appCustomizationResources.mimeType,
        sha256: appCustomizationResources.sha256, version: appCustomizationResources.version,
        content: appCustomizationResources.content,
      }).from(appCustomizationResources).where(and(
        eq(appCustomizationResources.tenantId, context.tenantId),
        eq(appCustomizationResources.appId, appId),
        eq(appCustomizationResources.enabled, true),
        isNull(appCustomizationResources.deletedAt),
      )).orderBy(appCustomizationResources.sortOrder, appCustomizationResources.createdAt);
      const capability = signCapability({
        tenantId: context.tenantId, userId: context.userId, appId, sessionId,
        expiresAt: Date.now() + 5 * 60 * 1000,
      });
      return {
        protocol: 'suzubase.customization.v1',
        appId,
        sessionId,
        capability,
        resources: rows.map((row) => ({
          ...row,
          url: `/api/customization/resource/${encodeURIComponent(appId)}/${encodeURIComponent(row.id)}?token=${encodeURIComponent(capability)}`,
        })),
      };
    });
  }

  async serve(reply: { header(name: string, value: string): unknown }, appId: string, id: string, token: string) {
    const payload = verifyCapability(token);
    if (!payload || payload.appId !== appId) throw new ForbiddenException('Invalid customization capability');
    const context = { tenantId: String(payload.tenantId), userId: String(payload.userId) };
    await withTenantTransaction(context, async (tx) => {
      const [app] = await tx.select({ id: apps.id }).from(apps).where(
        this.authorization.appScope(context, appId, 'view'),
      );
      if (!app) throw new ForbiddenException('No permission');
    });
    return withTenantTransaction(context, async (tx) => {
      const [row] = await tx.select().from(appCustomizationResources).where(and(
        eq(appCustomizationResources.tenantId, context.tenantId),
        eq(appCustomizationResources.appId, appId),
        eq(appCustomizationResources.id, id),
        eq(appCustomizationResources.enabled, true),
        isNull(appCustomizationResources.deletedAt),
      ));
      if (!row) throw new ForbiddenException('Resource unavailable');
      reply.header('Cache-Control', 'private, no-store');
      reply.header('Content-Type', row.mimeType);
      reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'self'; sandbox allow-scripts");
      return row.content;
    });
  }
}

@ApiTags('customization')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('apps')
export class CustomizationController {
  constructor(private readonly service: CustomizationService) {}

  @Get(':appId/customization/resources')
  list(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.service.list(context, parseInput(identifier, appId));
  }

  @Post(':appId/customization/resources')
  upload(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.service.upload(context, parseInput(identifier, appId), parseInput(resourceInput, body));
  }

  @Patch(':appId/customization/resources/:resourceId')
  patch(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('resourceId') resourceId: string, @Body() body: unknown) {
    return this.service.patch(context, parseInput(identifier, appId), parseInput(identifier, resourceId), parseInput(resourcePatch, body));
  }

  @Post(':appId/customization/resources/reorder')
  reorder(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.service.reorder(context, parseInput(identifier, appId), parseInput(reorderInput, body));
  }

  @Delete(':appId/customization/resources/:resourceId')
  remove(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('resourceId') resourceId: string) {
    return this.service.remove(context, parseInput(identifier, appId), parseInput(identifier, resourceId));
  }

  @Get(':appId/customization/resources/:resourceId/versions')
  versions(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('resourceId') resourceId: string) {
    return this.service.versions(context, parseInput(identifier, appId), parseInput(identifier, resourceId));
  }

  @Post(':appId/customization/resources/:resourceId/rollback')
  rollback(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('resourceId') resourceId: string, @Body() body: unknown) {
    return this.service.rollback(context, parseInput(identifier, appId), parseInput(identifier, resourceId),
      parseInput(resourceVersionInput, body).version);
  }

  @Post(':appId/customization/emergency-disable')
  emergencyDisable(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.service.emergencyDisable(context, parseInput(identifier, appId));
  }

  @Get(':appId/customization/bootstrap')
  bootstrap(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Query('session') session: unknown) {
    const sessionId = parseInput(z.string().regex(/^[A-Za-z0-9_-]{16,128}$/), session);
    return this.service.bootstrap(context, parseInput(identifier, appId), sessionId);
  }
}

@Controller('customization')
export class CustomizationResourceController {
  constructor(private readonly service: CustomizationService) {}

  @Get('resource/:appId/:resourceId')
  resource(@Res() reply: { header(name: string, value: string): unknown }, @Param('appId') appId: string, @Param('resourceId') resourceId: string, @Query('token') token: unknown) {
    return this.service.serve(reply, parseInput(identifier, appId), parseInput(identifier, resourceId), parseInput(z.string().max(4096), token));
  }
}
