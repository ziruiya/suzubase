import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Injectable,
  NotFoundException, Param, Patch, Post, Get, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, apps, eq, isNull, spaceMembers, spaceTemplates, spaceTopics, spaces,
  tenantMembers, withTenantTransaction,
} from '@suzubase/db';
import type { TenantContext, TenantTransaction } from '@suzubase/db';
import { sql } from '@suzubase/db';
import { z } from 'zod';
import { AppSchemaService, type AppStructureSnapshot } from './app-schema';
import { WorkflowDefinitionService } from './workflow-definitions';
import { AuthorizationService } from './authorization';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { writeTenantAudit } from './tenant-audit';
import { parseInput } from './validation';

/**
 * R7-E (B7): space templates. A template is a self-contained snapshot of a
 * space's structure — space settings plus every app's published structure
 * (fields, views, layout, categories, actions, workflow). It never carries
 * records, members, guests, or principal bindings: workflow assignees bound
 * to concrete users/organizations/groups are stripped at build time, and
 * references pointing outside the template follow the disclosed policy in
 * AppSchemaService.buildAppsFromStructure.
 */

const MAX_SNAPSHOT_BYTES = 1024 * 1024;

const createInput = z.strictObject({
  spaceId: z.uuid(),
  name: z.string().trim().min(1).max(120),
});
const renameInput = z.strictObject({ name: z.string().trim().min(1).max(120) });
const createSpaceInput = z.strictObject({ name: z.string().trim().min(1).max(120) });
export const spaceTemplatesHttp = { createInput, renameInput, createSpaceInput };

interface SpaceTemplateSnapshot {
  version: 1;
  space: {
    name: string;
    visibility: 'public' | 'members-only';
    coverRef: string | null;
    portalMultiTopic: boolean;
    lockMembership: boolean;
    onlyAdminsCreateApps: boolean;
  };
  apps: AppStructureSnapshot[];
}

/**
 * M-07 (hotfix R1 rework; four-state form from the R3 rework, M-07-R2-A):
 * legacy template snapshot disclosure for one app structure.
 * `missingComponents` names what the stored JSON never recorded;
 * `invalidComponents` names what was recorded but is not interpretable
 * (snapshot keys: 'chartConfiguration' for charts, 'notificationRules'
 * for notifications, 'sourceVersion' for the source version). The two
 * lists are disjoint by construction: a component is in exactly one of
 * the four states -- valid non-empty, valid explicit empty, missing, or
 * present-but-invalid -- and only the first two pass without disclosure.
 * A component that is present with an explicit empty value is NOT listed
 * in either.
 */
export interface LegacyTemplateApp {
  sourceAppId: string;
  code: string;
  missingComponents: string[];
  invalidComponents: string[];
  sourceVersionUnknown: boolean;
}

export interface NormalizedTemplateSnapshot {
  snapshot: SpaceTemplateSnapshot;
  legacyApps: LegacyTemplateApp[];
}

/**
 * M-07: the ONLY read boundary for stored template snapshots. Templates
 * saved by 2.1.1 and earlier predate the hotfix snapshot fields
 * (sourceVersion / charts / notifications on AppStructureSnapshot), and a
 * TypeScript assertion does not backfill them into stored JSON -- reading
 * them raw made buildAppsFromStructure traverse undefined and throw a
 * TypeError on instantiation. This normalizer distinguishes, per app
 * structure, "present (including an explicit empty value)" from "absent
 * (never recorded)":
 *
 *  - absent charts/notifications are filled with the safe empty shape so
 *    the build completes, but are registered in `missingComponents` and
 *    the structure is stamped `templateProvenance` with classification
 *    'legacy-unverifiable' -- a missing component is unverifiable history,
 *    never evidence that the source app had an empty configuration;
 *  - PRESENT BUT INVALID charts/notifications (null, a non-object, a
 *    `charts` that is not an array, notifications that are not an array)
 *    are also filled with the safe empty shape so the build completes,
 *    but are registered in `invalidComponents` (M-07-R2-A): a malformed
 *    recorded value is not a historical statement that the configuration
 *    was empty, and it must never be silently reclassified as one;
 *  - sourceVersion is valid only as a positive integer (the platform's
 *    version numbering starts at 1). An absent sourceVersion registers
 *    in `missingComponents`; a present but invalid one (0, negative,
 *    fractional, non-numeric) registers in `invalidComponents`. Either
 *    way the value becomes null plus `sourceVersionUnknown` -- no
 *    version number is ever fabricated.
 *
 * There is no other snapshot upgrade/adapter layer in the codebase (grep
 * for normalizeTemplate/TemplateSnapshot at the M-07 rework date found
 * only this file), so this function is that layer.
 */
export function normalizeTemplateSnapshot(raw: unknown): NormalizedTemplateSnapshot {
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown> : {};
  const root = record(raw);
  const rawApps = Array.isArray(root.apps) ? root.apps : [];
  const legacyApps: LegacyTemplateApp[] = [];
  const apps = rawApps.map((entry) => {
    const app = record(entry);
    const has = (key: string) => Object.prototype.hasOwnProperty.call(app, key);
    const missingComponents: string[] = [];
    const invalidComponents: string[] = [];

    let charts = app.charts as AppStructureSnapshot['charts'];
    if (!has('charts')) {
      missingComponents.push('chartConfiguration');
      charts = { charts: [] };
    } else if (!charts || typeof charts !== 'object' || Array.isArray(charts)
      || !Array.isArray(charts.charts)) {
      // Present but invalid (M-07-R2-A): fill with the safe empty shape so
      // the build completes, but disclose it as an uninterpretable
      // recorded value -- never as an explicit empty configuration and
      // never as a missing one.
      invalidComponents.push('chartConfiguration');
      charts = { charts: [] };
    }

    let notifications = app.notifications as AppStructureSnapshot['notifications'];
    if (!has('notifications')) {
      missingComponents.push('notificationRules');
      notifications = [];
    } else if (!Array.isArray(notifications)) {
      invalidComponents.push('notificationRules');
      notifications = [];
    }

    const rawVersion = app.sourceVersion;
    const versionValid = typeof rawVersion === 'number'
      && Number.isInteger(rawVersion) && rawVersion >= 1;
    const sourceVersionUnknown = !versionValid;
    if (!has('sourceVersion')) {
      missingComponents.push('sourceVersion');
    } else if (!versionValid) {
      invalidComponents.push('sourceVersion');
    }

    const structure = {
      ...app,
      charts, notifications,
      sourceVersion: sourceVersionUnknown ? null : rawVersion,
    } as unknown as AppStructureSnapshot;
    if (missingComponents.length > 0 || invalidComponents.length > 0) {
      structure.templateProvenance = {
        classification: 'legacy-unverifiable',
        missingComponents,
        invalidComponents,
        sourceVersionUnknown,
      };
      legacyApps.push({
        sourceAppId: structure.sourceAppId, code: structure.code,
        missingComponents, invalidComponents, sourceVersionUnknown,
      });
    }
    return structure;
  });
  return { snapshot: { ...(root as unknown as SpaceTemplateSnapshot), apps }, legacyApps };
}

type TemplateRow = typeof spaceTemplates.$inferSelect;

function summarize(row: TemplateRow) {
  const { snapshot } = normalizeTemplateSnapshot(row.snapshot);
  return {
    id: row.id, name: row.name, sourceSpaceId: row.sourceSpaceId,
    createdBy: row.createdBy, createdAt: row.createdAt, updatedAt: row.updatedAt,
    appCount: snapshot.apps?.length ?? 0,
    apps: (snapshot.apps ?? []).map((app) => ({ sourceAppId: app.sourceAppId, code: app.code, name: app.name })),
    space: snapshot.space,
  };
}

@Injectable()
export class SpaceTemplatesService {
  constructor(
    private readonly authorization: AuthorizationService,
    private readonly schemas: AppSchemaService,
    private readonly workflows: WorkflowDefinitionService,
  ) {}

  private async template(tx: TenantTransaction, context: TenantContext, id: string): Promise<TemplateRow> {
    const [row] = await tx.select().from(spaceTemplates).where(and(
      eq(spaceTemplates.tenantId, context.tenantId), eq(spaceTemplates.id, id),
    ));
    if (!row) throw new NotFoundException('Space template not found');
    return row;
  }

  private async requireManageable(tx: TenantTransaction, context: TenantContext, row: TemplateRow) {
    if (row.createdBy === context.userId) return;
    const [member] = await tx.select({ isAdmin: tenantMembers.isAdmin }).from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
      isNull(tenantMembers.disabledAt),
    ));
    if (!member?.isAdmin) throw new ForbiddenException('Permission denied');
  }

  async create(context: TenantContext, input: z.infer<typeof createInput>) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.authorization.spaceAccess(tx, context, input.spaceId);
      if (!access.canManageMetadata || access.space.status !== 'active') {
        throw new NotFoundException('无权限');
      }
      const space = access.space;
      const appRows = await tx.select({ id: apps.id, name: apps.name }).from(apps).where(and(
        eq(apps.tenantId, context.tenantId), eq(apps.spaceId, space.id), isNull(apps.deletedAt),
      )).orderBy(apps.code, apps.id);
      const structures: AppStructureSnapshot[] = [];
      const skippedApps: { appId: string; name: string; reason: string }[] = [];
      for (const appRow of appRows) {
        const structure = await this.schemas.readPublishedStructure(tx, context, appRow.id);
        // Applications are born with an empty published version 1, so an
        // application whose fields were never published carries an empty
        // structure: skip and report it rather than templating a shell.
        if (!structure || structure.fields.length === 0) {
          skippedApps.push({
            appId: appRow.id, name: appRow.name,
            reason: structure
              ? 'Application has no published fields (never published)'
              : 'Application has no published version',
          });
        } else structures.push(structure);
      }
      const snapshot: SpaceTemplateSnapshot = {
        version: 1,
        space: {
          name: space.name,
          visibility: space.visibility,
          coverRef: space.coverRef?.startsWith('preset:') ? space.coverRef : null,
          portalMultiTopic: space.portalMultiTopic,
          lockMembership: space.lockMembership,
          onlyAdminsCreateApps: space.onlyAdminsCreateApps,
        },
        apps: structures,
      };
      if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > MAX_SNAPSHOT_BYTES) {
        throw new BadRequestException('The space structure is too large for a template');
      }
      const [row] = await tx.insert(spaceTemplates).values({
        tenantId: context.tenantId, name: input.name, snapshot: snapshot as never,
        sourceSpaceId: space.id, createdBy: context.userId,
      }).returning();
      await writeTenantAudit(tx, context, 'space-template.create', 'space-template', row.id, {
        name: input.name, sourceSpaceId: space.id, appCount: structures.length,
        skippedApps: skippedApps.map((entry) => entry.name),
      });
      return { template: summarize(row), skippedApps };
    });
  }

  async list(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      const rows = await tx.select().from(spaceTemplates)
        .where(eq(spaceTemplates.tenantId, context.tenantId))
        .orderBy(spaceTemplates.createdAt, spaceTemplates.id);
      return rows.map(summarize);
    });
  }

  async get(context: TenantContext, id: string) {
    return withTenantTransaction(context, async (tx) => summarize(await this.template(tx, context, id)));
  }

  async rename(context: TenantContext, id: string, input: z.infer<typeof renameInput>) {
    return withTenantTransaction(context, async (tx) => {
      const row = await this.template(tx, context, id);
      await this.requireManageable(tx, context, row);
      const [updated] = await tx.update(spaceTemplates)
        .set({ name: input.name, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(spaceTemplates.tenantId, context.tenantId), eq(spaceTemplates.id, id)))
        .returning();
      await writeTenantAudit(tx, context, 'space-template.rename', 'space-template', id, { name: input.name });
      return summarize(updated);
    });
  }

  async remove(context: TenantContext, id: string) {
    return withTenantTransaction(context, async (tx) => {
      const row = await this.template(tx, context, id);
      await this.requireManageable(tx, context, row);
      await tx.delete(spaceTemplates).where(and(
        eq(spaceTemplates.tenantId, context.tenantId), eq(spaceTemplates.id, id),
      ));
      await writeTenantAudit(tx, context, 'space-template.delete', 'space-template', id, { name: row.name });
      return { deleted: true };
    });
  }

  async createSpace(context: TenantContext, id: string, input: z.infer<typeof createSpaceInput>) {
    let structures: AppStructureSnapshot[] = [];
    const built = await withTenantTransaction(context, async (tx) => {
      if (!await this.authorization.canCreateApp(tx, context)) {
        throw new ForbiddenException('Permission denied');
      }
      const row = await this.template(tx, context, id);
      // M-07: stored snapshots pass through the normalizing read boundary;
      // legacy (pre-hotfix) templates build with missing components treated
      // as empty, and the gaps are disclosed in the outcome and the audit
      // event below -- never silently presented as explicit empty values.
      const { snapshot, legacyApps } = normalizeTemplateSnapshot(row.snapshot);
      const [space] = await tx.insert(spaces).values({
        tenantId: context.tenantId, name: input.name, visibility: snapshot.space.visibility,
        coverRef: snapshot.space.coverRef, portalMultiTopic: snapshot.space.portalMultiTopic,
        lockMembership: snapshot.space.lockMembership,
        onlyAdminsCreateApps: snapshot.space.onlyAdminsCreateApps,
        createdBy: context.userId,
      }).returning();
      await tx.insert(spaceMembers).values({
        tenantId: context.tenantId, spaceId: space.id, subjectKind: 'user',
        subjectId: context.userId, role: 'admin',
      });
      await tx.insert(spaceTopics).values({
        tenantId: context.tenantId, spaceId: space.id, title: 'General', isDefault: true,
        createdBy: context.userId,
      });
      structures = snapshot.apps;
      const outcome = await this.schemas.buildAppsFromStructure(tx, context, space.id, snapshot.apps);
      await writeTenantAudit(tx, context, 'space-template.instantiate', 'space-template', id, {
        spaceId: space.id, spaceName: input.name, appCount: outcome.apps.length,
        // M-07: when the source template predates the hotfix snapshot
        // fields, the instantiation audit names the legacy source and the
        // per-app components that were never recorded (classification
        // stays legacy-unverifiable; normalization does not upgrade it).
        ...(legacyApps.length > 0 && {
          templateSource: 'legacy-template-snapshot',
          classification: 'legacy-unverifiable',
          legacyApps,
        }),
      });
      const resetSettings: string[] = ['Guest access is not carried over to the new space'];
      if (!snapshot.space.coverRef) resetSettings.push('An uploaded cover image is not carried over');
      return { space: { id: space.id, name: space.name }, ...outcome, resetSettings };
    });
    // No schema publish step: applications are born with
    // publishedSchemaVersion 1 and the builder writes the full structure
    // into version 1, exactly like the platform's own app-copy path.
    // Workflows (E-CODE-01/R1): definitions are born draft by RLS design,
    // and the builder delivers every workflow application DISABLED, so the
    // persisted state is safe at every instant. Each built workflow now
    // goes through the legitimate publish flow; only after a successful
    // publish, and only when the source application had its workflow
    // enabled, is the built workflow enabled through the legitimate
    // enable flow. A publish failure simply leaves the application
    // disabled and is disclosed in workflowNotes.
    const workflowNotes: string[] = [];
    for (const structure of structures) {
      if (!structure.workflow) continue;
      const builtApp = built.apps.find((entry) => entry.sourceAppId === structure.sourceAppId);
      if (!builtApp) continue;
      try {
        await this.workflows.publish(context, builtApp.appId);
        if (structure.settings.workflowEnabled) {
          await this.workflows.enable(context, builtApp.appId, true);
        }
      } catch {
        workflowNotes.push(
          'Workflow for ' + builtApp.code + ' could not be published automatically and was left disabled; an administrator must review its assignees and publish it',
        );
      }
    }
    return { ...built, workflowNotes };
  }
}

@ApiTags('space-templates')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('space-templates')
export class SpaceTemplatesController {
  constructor(private readonly service: SpaceTemplatesService) {}

  @Post()
  create(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.service.create(context, parseInput(createInput, body));
  }

  @Get()
  list(@AuthenticatedTenant() context: TenantContext) {
    return this.service.list(context);
  }

  @Get(':id')
  get(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.service.get(context, id);
  }

  @Patch(':id')
  rename(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.service.rename(context, id, parseInput(renameInput, body));
  }

  @Delete(':id')
  remove(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.service.remove(context, id);
  }

  @Post(':id/create-space')
  createSpace(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.service.createSpace(context, id, parseInput(createSpaceInput, body));
  }
}
