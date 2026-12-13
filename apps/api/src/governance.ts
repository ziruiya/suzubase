// B2-D X-W2: application governance analysis.
//
// A dedicated internal principal -- app_governance_analyzer
// (principal_type=system_service, single-tenant) -- reads governance
// METADATA only: application configuration, ACL configuration, field
// definitions, dependency references, aggregate record counts and the
// X-W8 statistics store. It never reads record contents, attachment
// bodies, passwords, tokens or connector secrets, and it never writes
// application data. Collection and result-reading are separate
// authorities: results are visible only to governance readers (tenant
// administrators, the governance.read mapping of docs/app-governance.md);
// an application manager who is not a tenant administrator cannot see
// governance results -- not even for applications they manage.
//
// Analysis runs daily (worker schedule) or on manual trigger, under a
// per-tenant concurrency lock (the governance_runs partial unique
// index), with a whole-run time budget. Every run stores a full
// per-application snapshot (metrics + scores + versions); violations
// follow a lifecycle (detected -> persisted -> acknowledged /
// exempted -> resolved -> reopened) instead of re-alerting on every
// run. A failed run never overwrites the last successful result.
import { createHash } from 'node:crypto';
import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, Injectable,
  NotFoundException, Param, Post, Put, Query, UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import {
  and, apiTokens, appCustomizationResources, appVersions, appWebhookConfigs,
  apps, automationWebhookEndpoints, eq, fields, files, governanceAppSnapshots,
  governanceCodeApprovals, governanceRuleExemptions, governanceRules, governanceRuns,
  governanceViolations, governanceViolationEvents, inArray, isNull, records, spaces, sql,
  tenantMembers, users, withTenantTransaction, workflowActions, workflowDefinitions,
  workflowStates, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import type { AclConfiguration } from '@suzubase/shared-types';
import { AppSchemaService } from './app-schema';
import { FeatureGateService } from './feature-gates';
import { AuthorizationService } from './authorization';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { StatisticsService } from './statistics';
import { parseInput } from './validation';

export const GOVERNANCE_PRINCIPAL = 'app_governance_analyzer';
export const ANALYZER_VERSION = '1.0.0';
export const SCORING_VERSION = '1.0.0';
const SYSTEM_USER_ID = '00000000-0000-0000-0000-0000000000a1';
const RUN_BUDGET_MS = 10 * 60_000;

// All timestamptz columns in this schema use drizzle's string mode:
// values read back are ISO strings, and writes must pass ISO strings.
const iso = (value: string | Date | null | undefined): string | null =>
  value == null ? null : value instanceof Date ? value.toISOString() : value;

// ---------------------------------------------------------------- DSL
// A rule definition is a conjunction/disjunction of metric conditions.
// A condition whose metric is unavailable evaluates to UNKNOWN unless
// the condition declares nullMeans; a rule with any UNKNOWN leg and no
// decisive leg is UNKNOWN for that application and never produces a
// violation (an unmeasurable application is not "compliant" either --
// the snapshot records the unknown count).
export interface RuleCondition {
  metric: string;
  op: 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'ne' | 'in';
  value: number | boolean | string | (number | string)[];
  nullMeans?: 'hit' | 'miss' | 'unknown';
}
export interface RuleDefinition { all?: RuleCondition[]; any?: RuleCondition[] }
export type RuleOutcome = 'hit' | 'miss' | 'unknown';

export const METRIC_KEYS = [
  'fieldCount', 'workflowStateCount', 'workflowActionCount', 'recordCount', 'storageBytes',
  'daysSinceLastRecordWrite', 'aclEntryCount', 'appAdminCount', 'adminOrgCount', 'adminGroupCount',
  'everyoneCreate', 'everyoneEdit', 'everyoneDelete', 'apiTokenCount', 'webhookCount',
  'hasCustomCode', 'customizationResourceCount', 'lookupCount', 'relatedCount',
  'crossAppReferenceCount', 'inboundReferenceCount', 'dailyRequestCount',
  'staleUserReferenceCount', 'orphanIntegrationCount', 'brokenReferenceCount',
  'unapprovedCustomCode',
] as const;

function evaluateCondition(condition: RuleCondition, metrics: Record<string, unknown>): RuleOutcome {
  const raw = metrics[condition.metric];
  if (raw === null || raw === undefined) return condition.nullMeans ?? 'unknown';
  const value = condition.value;
  let result: boolean;
  switch (condition.op) {
    case 'gt': result = typeof raw === 'number' && typeof value === 'number' && raw > value; break;
    case 'gte': result = typeof raw === 'number' && typeof value === 'number' && raw >= value; break;
    case 'lt': result = typeof raw === 'number' && typeof value === 'number' && raw < value; break;
    case 'lte': result = typeof raw === 'number' && typeof value === 'number' && raw <= value; break;
    case 'eq': result = raw === value; break;
    case 'ne': result = raw !== value; break;
    case 'in': result = Array.isArray(value) && value.includes(raw as never); break;
    default: return 'unknown';
  }
  return result ? 'hit' : 'miss';
}

export function evaluateRule(definition: RuleDefinition, metrics: Record<string, unknown>): RuleOutcome {
  const legs: RuleOutcome[] = [];
  if (definition.all?.length) {
    const outcomes = definition.all.map((condition) => evaluateCondition(condition, metrics));
    legs.push(outcomes.includes('miss') ? 'miss' : outcomes.includes('unknown') ? 'unknown' : 'hit');
  }
  if (definition.any?.length) {
    const outcomes = definition.any.map((condition) => evaluateCondition(condition, metrics));
    legs.push(outcomes.includes('hit') ? 'hit' : outcomes.includes('unknown') ? 'unknown' : 'miss');
  }
  if (!legs.length) return 'unknown';
  if (legs.includes('miss')) return 'miss';
  if (legs.includes('unknown')) return 'unknown';
  return 'hit';
}

const ruleDefinitionSchema = z.object({
  all: z.array(z.object({
    metric: z.enum(METRIC_KEYS), op: z.enum(['gt', 'gte', 'lt', 'lte', 'eq', 'ne', 'in']),
    value: z.union([z.number(), z.boolean(), z.string(), z.array(z.union([z.number(), z.string()]))]),
    nullMeans: z.enum(['hit', 'miss', 'unknown']).optional(),
  })).max(16).optional(),
  any: z.array(z.object({
    metric: z.enum(METRIC_KEYS), op: z.enum(['gt', 'gte', 'lt', 'lte', 'eq', 'ne', 'in']),
    value: z.union([z.number(), z.boolean(), z.string(), z.array(z.union([z.number(), z.string()]))]),
    nullMeans: z.enum(['hit', 'miss', 'unknown']).optional(),
  })).max(16).optional(),
}).refine((definition) => (definition.all?.length ?? 0) + (definition.any?.length ?? 0) >= 1, {
  message: 'A rule needs at least one condition',
});
const ruleScopeSchema = z.object({
  appIds: z.array(z.string().uuid()).max(500).optional(),
  spaceIds: z.array(z.string().uuid()).max(500).optional(),
}).default({});
const severitySchema = z.enum(['low', 'medium', 'high', 'critical']);

// ------------------------------------------------------------- presets
export interface GovernanceRule {
  code: string;
  name: string;
  enabled: boolean;
  severity: z.infer<typeof severitySchema>;
  definition: RuleDefinition;
  scope: { appIds?: string[]; spaceIds?: string[] };
  preset: boolean;
}

export const PRESET_RULES: GovernanceRule[] = [
  {
    code: 'insufficient-admins', name: 'Fewer than two application administrators', enabled: true,
    severity: 'high', preset: true, scope: {},
    definition: { all: [{ metric: 'appAdminCount', op: 'lt', value: 2 }] },
  },
  {
    code: 'everyone-broad-edit', name: 'Everyone can create, edit or delete records', enabled: true,
    severity: 'high', preset: true, scope: {},
    definition: {
      any: [
        { metric: 'everyoneCreate', op: 'eq', value: true },
        { metric: 'everyoneEdit', op: 'eq', value: true },
        { metric: 'everyoneDelete', op: 'eq', value: true },
      ],
    },
  },
  {
    code: 'stale-user-references', name: 'Configuration references deactivated or missing users', enabled: true,
    severity: 'medium', preset: true, scope: {},
    definition: { all: [{ metric: 'staleUserReferenceCount', op: 'gt', value: 0 }] },
  },
  {
    code: 'orphan-integrations', name: 'External integration points at a removed target or a deactivated issuer', enabled: true,
    severity: 'medium', preset: true, scope: {},
    definition: { all: [{ metric: 'orphanIntegrationCount', op: 'gt', value: 0 }] },
  },
  {
    code: 'broken-references', name: 'Lookup / related references point at a missing application or field', enabled: true,
    severity: 'high', preset: true, scope: {},
    definition: { all: [{ metric: 'brokenReferenceCount', op: 'gt', value: 0 }] },
  },
  {
    code: 'unapproved-custom-code', name: 'Custom code without a governance approval', enabled: true,
    severity: 'medium', preset: true, scope: {},
    definition: { all: [{ metric: 'unapprovedCustomCode', op: 'gt', value: 0 }] },
  },
  {
    // The metric is named strictly "record write inactivity"; there is
    // no "dormancy" verdict anywhere in this surface.
    code: 'record-write-inactive', name: 'No record writes for a long period (record write inactivity)', enabled: true,
    severity: 'low', preset: true, scope: {},
    definition: { all: [{ metric: 'daysSinceLastRecordWrite', op: 'gt', value: 90, nullMeans: 'hit' }] },
  },
];

// ------------------------------------------------------------- scoring
// The configurable governance score layer sits ON TOP of the raw fact
// metrics: snapshots always store both, plus the scoring version and
// the thresholds that produced the levels, so a score is never shown
// without the numbers and rules behind it.
export const SCORING_THRESHOLDS = {
  structureComplexity: { metric: 'fieldCount + workflowStateCount + workflowActionCount', levels: [5, 15, 30, 50] },
  dataScale: { metric: 'recordCount / storageBytes', recordLevels: [10, 1000, 10000, 100000], byteLevels: [1048576, 104857600, 1073741824, 10737418240] },
  permissionComplexity: { metric: 'aclEntryCount', levels: [3, 10, 25, 50] },
  externalIntegration: { metric: 'apiTokenCount + webhookCount', levels: [0, 1, 3, 8] },
  customizationDegree: { metric: 'customizationResourceCount', levels: [0, 1, 2, 5] },
  dependencyComplexity: { metric: 'crossAppReferenceCount + inboundReferenceCount', levels: [0, 1, 3, 6] },
  maintenanceActivity: { metric: 'daysSinceLastRecordWrite (lower is more active)', dayLevels: [7, 30, 90, 365] },
} as const;

function ladder(value: number, levels: readonly number[]): number {
  let score = 1;
  for (const level of levels) if (value > level) score += 1;
  return Math.min(5, score);
}

export function scoreMetrics(metrics: Record<string, unknown>) {
  const num = (key: string) => (typeof metrics[key] === 'number' ? (metrics[key] as number) : 0);
  const days = typeof metrics.daysSinceLastRecordWrite === 'number' ? (metrics.daysSinceLastRecordWrite as number) : null;
  return {
    scoringVersion: SCORING_VERSION,
    thresholds: SCORING_THRESHOLDS,
    dimensions: {
      structureComplexity: ladder(num('fieldCount') + num('workflowStateCount') + num('workflowActionCount'), SCORING_THRESHOLDS.structureComplexity.levels),
      dataScale: Math.max(
        ladder(num('recordCount'), SCORING_THRESHOLDS.dataScale.recordLevels),
        ladder(num('storageBytes'), SCORING_THRESHOLDS.dataScale.byteLevels),
      ),
      permissionComplexity: ladder(num('aclEntryCount'), SCORING_THRESHOLDS.permissionComplexity.levels),
      externalIntegration: ladder(num('apiTokenCount') + num('webhookCount'), SCORING_THRESHOLDS.externalIntegration.levels),
      customizationDegree: ladder(num('customizationResourceCount'), SCORING_THRESHOLDS.customizationDegree.levels),
      dependencyComplexity: ladder(num('crossAppReferenceCount') + num('inboundReferenceCount'), SCORING_THRESHOLDS.dependencyComplexity.levels),
      // Maintenance activity inverts the ladder: a recent write is a
      // high-activity application (5), a stale one scores low (1).
      maintenanceActivity: days === null ? 1 : 6 - ladder(days, SCORING_THRESHOLDS.maintenanceActivity.dayLevels),
    },
  };
}

// ------------------------------------------------- metrics collection
// Everything below reads configuration and aggregate counts only. The
// single deliberate exception is records: only count(*) and
// max(updated_at) are ever selected -- never record data.
export interface CollectedApp {
  app: typeof apps.$inferSelect;
  metrics: Record<string, unknown>;
}

async function collectTenantMetrics(
  tx: TenantTransaction,
  context: TenantContext,
  schemas: AppSchemaService,
  statistics: StatisticsService,
): Promise<CollectedApp[]> {
  const tenantApps = await tx.select().from(apps).where(and(
    eq(apps.tenantId, context.tenantId), isNull(apps.deletedAt),
  )).orderBy(apps.name, apps.id);
  const appIds = new Set(tenantApps.map((app) => app.id));
  const memberRows = await tx.select({
    userId: tenantMembers.userId, status: tenantMembers.status, disabledAt: tenantMembers.disabledAt,
  }).from(tenantMembers).where(eq(tenantMembers.tenantId, context.tenantId));
  const activeUsers = new Set(memberRows.filter((row) => row.status === 'active' && !row.disabledAt).map((row) => row.userId));
  const knownUsers = new Set(memberRows.map((row) => row.userId));
  const approvals = new Set((await tx.select({ appId: governanceCodeApprovals.appId })
    .from(governanceCodeApprovals).where(eq(governanceCodeApprovals.tenantId, context.tenantId)))
    .map((row) => row.appId));
  const { window, meta } = await statistics.meteringMeta(tx, context, new Date());
  const dailyCounts = await statistics.dailyRequestCounts(tx, context, window);
  const meteringKnown = meta.meteringStatus !== 'unknown';

  // Field definitions per application (published version) and the
  // inbound reference map, computed once for the whole tenant.
  const definitionsByApp = new Map<string, Awaited<ReturnType<AppSchemaService['getFields']>>>();
  const fieldIdsByApp = new Map<string, Set<string>>();
  const inbound = new Map<string, number>();
  const brokenByApp = new Map<string, number>();
  for (const app of tenantApps) {
    const version = app.publishedSchemaVersion ?? app.draftSchemaVersion ?? 0;
    const definitions = await schemas.getFields(tx, context, app.id, version);
    definitionsByApp.set(app.id, definitions);
    fieldIdsByApp.set(app.id, new Set(definitions.map((field) => field.fieldId)));
  }
  for (const app of tenantApps) {
    let broken = 0;
    const ownFieldIds = fieldIdsByApp.get(app.id) ?? new Set<string>();
    for (const field of definitionsByApp.get(app.id) ?? []) {
      if (field.lookup) {
        const reference = field.lookup;
        inbound.set(reference.appId, (inbound.get(reference.appId) ?? 0) + 1);
        if (!appIds.has(reference.appId)) broken += 1;
        else {
          const targetFields = fieldIdsByApp.get(reference.appId) ?? new Set<string>();
          const referencedIds = [reference.keyFieldId, ...reference.copies.map((copy) => copy.sourceFieldId)];
          if (referencedIds.some((id) => !targetFields.has(id))) broken += 1;
        }
      }
      if (field.related) {
        const reference = field.related;
        inbound.set(reference.appId, (inbound.get(reference.appId) ?? 0) + 1);
        if (!appIds.has(reference.appId)) broken += 1;
        else {
          const targetFields = fieldIdsByApp.get(reference.appId) ?? new Set<string>();
          if (!targetFields.has(reference.matchFieldId) || !ownFieldIds.has(reference.localFieldId)) broken += 1;
        }
      }
    }
    brokenByApp.set(app.id, broken);
  }

  const collected: CollectedApp[] = [];
  for (const app of tenantApps) {
    const definitions = definitionsByApp.get(app.id) ?? [];
    const [versionRow] = app.publishedSchemaVersion === null ? [] : await tx.select({
      acl: appVersions.aclConfiguration, actions: appVersions.actions,
    }).from(appVersions).where(and(
      eq(appVersions.tenantId, context.tenantId), eq(appVersions.appId, app.id),
      eq(appVersions.version, app.publishedSchemaVersion),
    ));
    const acl: AclConfiguration = versionRow?.acl ?? { app: [], record: [], field: [] };
    const adminUsers = new Set<string>([app.createdBy]);
    const adminOrgs = new Set<string>();
    const adminGroups = new Set<string>();
    const everyone = { view: false, create: false, edit: false, delete: false, export: false };
    const staleUsers = new Set<string>();
    const noteSubject = (subject: { kind: string; id?: string }) => {
      if (subject.kind === 'user' && subject.id && !activeUsers.has(subject.id)) staleUsers.add(subject.id);
    };
    for (const entry of acl.app) {
      noteSubject(entry.subject as { kind: string; id?: string });
      if (entry.action === 'manage') {
        if (entry.subject.kind === 'user') adminUsers.add(entry.subject.id);
        if (entry.subject.kind === 'organization') adminOrgs.add(entry.subject.id);
        if (entry.subject.kind === 'group') adminGroups.add(entry.subject.id);
      }
      if (entry.subject.kind === 'everyone' && entry.action in everyone) {
        everyone[entry.action as keyof typeof everyone] = true;
      }
    }
    for (const entry of acl.record) {
      noteSubject(entry.subject as { kind: string; id?: string });
      if (entry.subject.kind === 'everyone' && entry.action in everyone) {
        everyone[entry.action as keyof typeof everyone] = true;
      }
    }
    for (const entry of acl.field) noteSubject(entry.subject as { kind: string; id?: string });

    const [recordStats] = await tx.select({
      count: sql<bigint>`count(*)::bigint`, lastWrite: sql<Date | null>`max(${records.updatedAt})`,
    }).from(records).where(and(
      eq(records.tenantId, context.tenantId), eq(records.appId, app.id), isNull(records.deletedAt),
    ));
    const [storageRow] = await tx.select({
      bytes: sql<bigint>`coalesce(sum(${files.bytes}), 0)::bigint`,
    }).from(files).where(and(
      eq(files.tenantId, context.tenantId), eq(files.appId, app.id), isNull(files.purgedAt),
    ));
    const [workflow] = await tx.select({ id: workflowDefinitions.id }).from(workflowDefinitions).where(and(
      eq(workflowDefinitions.tenantId, context.tenantId), eq(workflowDefinitions.appId, app.id),
      eq(workflowDefinitions.status, 'published'),
    )).orderBy(sql`${workflowDefinitions.version} DESC`).limit(1);
    let workflowStateCount = 0;
    let workflowActionCount = 0;
    if (workflow) {
      const [stateRow] = await tx.select({ count: sql<number>`count(*)::int` }).from(workflowStates).where(and(
        eq(workflowStates.tenantId, context.tenantId), eq(workflowStates.workflowId, workflow.id),
      ));
      const [actionRow] = await tx.select({ count: sql<number>`count(*)::int` }).from(workflowActions).where(and(
        eq(workflowActions.tenantId, context.tenantId), eq(workflowActions.workflowId, workflow.id),
      ));
      workflowStateCount = stateRow?.count ?? 0;
      workflowActionCount = actionRow?.count ?? 0;
    }
    const tokenRows = await tx.select({ issuedBy: apiTokens.issuedBy }).from(apiTokens).where(and(
      eq(apiTokens.tenantId, context.tenantId), eq(apiTokens.appId, app.id), isNull(apiTokens.revokedAt),
    ));
    const [webhookConfig] = await tx.select().from(appWebhookConfigs).where(and(
      eq(appWebhookConfigs.tenantId, context.tenantId), eq(appWebhookConfigs.appId, app.id),
    ));
    let orphanIntegrations = 0;
    if (webhookConfig?.enabled) {
      const [endpoint] = await tx.select({ id: automationWebhookEndpoints.id }).from(automationWebhookEndpoints)
        .where(and(
          eq(automationWebhookEndpoints.tenantId, context.tenantId),
          eq(automationWebhookEndpoints.appId, app.id),
          eq(automationWebhookEndpoints.id, webhookConfig.endpointId),
        ));
      if (!endpoint) orphanIntegrations += 1;
    }
    orphanIntegrations += tokenRows.filter((row) => !activeUsers.has(row.issuedBy)).length;
    const customRows = await tx.select({ id: appCustomizationResources.id }).from(appCustomizationResources)
      .where(and(
        eq(appCustomizationResources.tenantId, context.tenantId),
        eq(appCustomizationResources.appId, app.id), isNull(appCustomizationResources.deletedAt),
      ));
    const hasCustomCode = customRows.length > 0;
    const lastWrite = recordStats?.lastWrite ? new Date(recordStats.lastWrite) : null;
    const lookupCount = definitions.filter((field) => field.lookup).length;
    const relatedCount = definitions.filter((field) => field.related).length;
    const metrics: Record<string, unknown> = {
      fieldCount: definitions.length,
      workflowStateCount,
      workflowActionCount,
      recordCount: Number(recordStats?.count ?? 0n),
      storageBytes: Number(storageRow?.bytes ?? 0n),
      lastRecordWriteAt: lastWrite?.toISOString() ?? null,
      daysSinceLastRecordWrite: lastWrite ? Math.floor((Date.now() - lastWrite.getTime()) / 86_400_000) : null,
      aclEntryCount: acl.app.length + acl.record.length + acl.field.length,
      appAdminCount: adminUsers.size,
      adminOrgCount: adminOrgs.size,
      adminGroupCount: adminGroups.size,
      everyoneView: everyone.view,
      everyoneCreate: everyone.create,
      everyoneEdit: everyone.edit,
      everyoneDelete: everyone.delete,
      everyoneExport: everyone.export,
      apiTokenCount: tokenRows.length,
      webhookCount: webhookConfig?.enabled ? 1 : 0,
      hasCustomCode,
      customizationResourceCount: customRows.length,
      lookupCount,
      relatedCount,
      crossAppReferenceCount: lookupCount + relatedCount,
      inboundReferenceCount: inbound.get(app.id) ?? 0,
      dailyRequestCount: meteringKnown ? Number(dailyCounts.get(app.id) ?? 0n) : null,
      staleUserReferenceCount: staleUsers.size,
      orphanIntegrationCount: orphanIntegrations,
      brokenReferenceCount: brokenByApp.get(app.id) ?? 0,
      unapprovedCustomCode: hasCustomCode && !approvals.has(app.id) ? 1 : 0,
      publishedSchemaVersion: app.publishedSchemaVersion,
      knownUserCount: knownUsers.size,
    };
    collected.push({ app, metrics });
  }
  return collected;
}

// ------------------------------------------------------------ analyzer
export interface EffectiveRule extends GovernanceRule { overrideId?: string }

export async function effectiveRules(tx: TenantTransaction, context: TenantContext): Promise<EffectiveRule[]> {
  const rows = await tx.select().from(governanceRules).where(eq(governanceRules.tenantId, context.tenantId));
  const byCode = new Map(rows.map((row) => [row.code, row]));
  const rules: EffectiveRule[] = PRESET_RULES.map((preset) => {
    const override = byCode.get(preset.code);
    if (!override) return { ...preset };
    byCode.delete(preset.code);
    return {
      code: preset.code, name: override.name, enabled: override.enabled, severity: override.severity,
      definition: override.definition as RuleDefinition, scope: (override.scope ?? {}) as GovernanceRule['scope'],
      preset: true, overrideId: override.id,
    };
  });
  for (const row of byCode.values()) {
    rules.push({
      code: row.code, name: row.name, enabled: row.enabled, severity: row.severity,
      definition: row.definition as RuleDefinition, scope: (row.scope ?? {}) as GovernanceRule['scope'],
      preset: false, overrideId: row.id,
    });
  }
  return rules;
}

export function rulesVersionOf(rules: EffectiveRule[]): string {
  const material = rules.filter((rule) => rule.enabled).map((rule) => ({
    code: rule.code, severity: rule.severity, definition: rule.definition, scope: rule.scope,
  })).sort((a, b) => a.code.localeCompare(b.code));
  return createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 16);
}

function ruleApplies(rule: EffectiveRule, app: typeof apps.$inferSelect): boolean {
  if (rule.scope.appIds?.length && !rule.scope.appIds.includes(app.id)) return false;
  if (rule.scope.spaceIds?.length && !(app.spaceId && rule.scope.spaceIds.includes(app.spaceId))) return false;
  return true;
}

async function transitionViolation(
  tx: TenantTransaction,
  context: TenantContext,
  runId: string,
  rule: EffectiveRule,
  appId: string,
  outcome: RuleOutcome,
  now: Date,
): Promise<void> {
  const [existing] = await tx.select().from(governanceViolations).where(and(
    eq(governanceViolations.tenantId, context.tenantId),
    eq(governanceViolations.ruleCode, rule.code), eq(governanceViolations.appId, appId),
  ));
  const event = async (violationId: string, kind: string) => {
    await tx.insert(governanceViolationEvents).values({
      tenantId: context.tenantId, violationId, runId, event: kind, actorId: null,
    });
  };
  if (outcome === 'hit') {
    const [exemption] = await tx.select().from(governanceRuleExemptions).where(and(
      eq(governanceRuleExemptions.tenantId, context.tenantId),
      eq(governanceRuleExemptions.ruleCode, rule.code),
      sql`${governanceRuleExemptions.expiresAt} > ${now.toISOString()}::timestamptz`,
      sql`(${governanceRuleExemptions.appId} IS NULL OR ${governanceRuleExemptions.appId} = ${appId})`,
    )).limit(1);
    if (!existing) {
      const [created] = await tx.insert(governanceViolations).values({
        tenantId: context.tenantId, ruleCode: rule.code, appId,
        status: exemption ? 'exempted' : 'open', severity: rule.severity,
        firstSeenRunId: runId, lastSeenRunId: runId, firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(),
        exemptionId: exemption?.id ?? null, detail: { ruleName: rule.name },
      }).returning({ id: governanceViolations.id });
      await event(created.id, exemption ? 'exempted' : 'detected');
      return;
    }
    const target = exemption ? 'exempted' : existing.status === 'resolved' ? 'open'
      : existing.status === 'exempted' ? 'open' : existing.status;
    await tx.update(governanceViolations).set({
      lastSeenRunId: runId, lastSeenAt: now.toISOString(), severity: rule.severity,
      status: target, exemptionId: exemption?.id ?? existing.exemptionId,
      ...(target === 'open' && existing.status !== 'open'
        ? { firstSeenAt: now.toISOString(), resolvedAt: null, acknowledgedBy: null, acknowledgedAt: null } : {}),
      updatedAt: now.toISOString(),
    }).where(and(eq(governanceViolations.tenantId, context.tenantId), eq(governanceViolations.id, existing.id)));
    if (existing.status === 'resolved' || (existing.status === 'exempted' && !exemption)) {
      await event(existing.id, 'reopened');
    } else if (exemption && existing.status !== 'exempted') {
      await event(existing.id, 'exempted');
    } else if (!exemption && existing.status !== 'exempted') {
      await event(existing.id, 'persisted');
    }
    return;
  }
  if (outcome === 'miss' && existing && existing.status !== 'resolved') {
    await tx.update(governanceViolations).set({
      status: 'resolved', resolvedAt: now.toISOString(), lastSeenRunId: runId, updatedAt: now.toISOString(),
    }).where(and(eq(governanceViolations.tenantId, context.tenantId), eq(governanceViolations.id, existing.id)));
    await event(existing.id, 'resolved');
  }
  // UNKNOWN never creates, resolves or mutates a violation: the
  // application was not measured, which is neither a hit nor a pass.
}

export interface AnalysisOutcome {
  runId: string;
  status: 'succeeded' | 'partial' | 'failed';
  appsTotal: number;
  appsAnalyzed: number;
  failures: { appId: string; error: string }[];
}

// Runs one analysis for a tenant. The caller supplies the run row
// (already claimed: status 'running'); this function fills it in.
// Per-application work is isolated: one bad application makes the run
// 'partial', never loses the other applications' snapshots, and never
// touches the previous successful run's data.
export async function executeGovernanceRun(
  tenantId: string,
  runId: string,
  services: { schemas: AppSchemaService; statistics: StatisticsService },
): Promise<AnalysisOutcome> {
  const context: TenantContext = { tenantId, userId: SYSTEM_USER_ID };
  const startedAt = new Date();
  const failures: { appId: string; error: string }[] = [];
  let appsTotal = 0;
  let appsAnalyzed = 0;
  try {
    const rules = await withTenantTransaction(context, async (tx) => {
      const effective = await effectiveRules(tx, context);
      await tx.update(governanceRuns).set({
        startedAt: startedAt.toISOString(), rulesVersion: rulesVersionOf(effective),
      }).where(and(eq(governanceRuns.tenantId, tenantId), eq(governanceRuns.id, runId)));
      return effective;
    });
    const collected = await withTenantTransaction(context, (tx) => collectTenantMetrics(tx, context, services.schemas, services.statistics));
    appsTotal = collected.length;
    for (const { app, metrics } of collected) {
      if (Date.now() - startedAt.getTime() > RUN_BUDGET_MS) {
        failures.push({ appId: app.id, error: 'run budget exhausted before this application' });
        continue;
      }
      try {
        await withTenantTransaction(context, async (tx) => {
          await tx.insert(governanceAppSnapshots).values({
            tenantId, runId, appId: app.id, metrics, scores: scoreMetrics(metrics),
            appConfigVersion: app.publishedSchemaVersion,
          });
          let unknownRules = 0;
          for (const rule of rules) {
            if (!rule.enabled || !ruleApplies(rule, app)) continue;
            const outcome = evaluateRule(rule.definition, metrics);
            if (outcome === 'unknown') { unknownRules += 1; continue; }
            await transitionViolation(tx, context, runId, rule, app.id, outcome, new Date());
          }
          if (unknownRules) {
            await tx.update(governanceAppSnapshots).set({
              metrics: { ...metrics, unknownRuleCount: unknownRules },
            }).where(and(
              eq(governanceAppSnapshots.tenantId, tenantId),
              eq(governanceAppSnapshots.runId, runId), eq(governanceAppSnapshots.appId, app.id),
            ));
          }
        });
        appsAnalyzed += 1;
      } catch (error) {
        failures.push({ appId: app.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    const status = failures.length ? 'partial' : 'succeeded';
    await withTenantTransaction(context, async (tx) => {
      await tx.update(governanceRuns).set({
        status, finishedAt: new Date().toISOString(),
        coverage: { appsTotal, appsAnalyzed, failures },
      }).where(and(eq(governanceRuns.tenantId, tenantId), eq(governanceRuns.id, runId)));
    });
    return { runId, status, appsTotal, appsAnalyzed, failures };
  } catch (error) {
    await withTenantTransaction(context, async (tx) => {
      await tx.update(governanceRuns).set({
        status: 'failed', finishedAt: new Date().toISOString(),
        coverage: { appsTotal, appsAnalyzed, failures: [{ appId: '', error: error instanceof Error ? error.message : String(error) }] },
      }).where(and(eq(governanceRuns.tenantId, tenantId), eq(governanceRuns.id, runId)));
    }).catch(() => undefined);
    return { runId, status: 'failed', appsTotal, appsAnalyzed, failures };
  }
}

// Claims a run row (queued -> running). The partial unique index on
// (tenant_id) WHERE status='running' is the concurrency lock: a
// second claim while one run is active fails and the caller skips.
export async function claimGovernanceRun(
  tenantId: string,
  trigger: 'scheduled' | 'manual',
  createdBy: string | null,
  existingRunId?: string,
): Promise<string | null> {
  const context: TenantContext = { tenantId, userId: SYSTEM_USER_ID };
  try {
    return await withTenantTransaction(context, async (tx) => {
      if (existingRunId) {
        const [claimed] = await tx.update(governanceRuns).set({ status: 'running' }).where(and(
          eq(governanceRuns.tenantId, tenantId), eq(governanceRuns.id, existingRunId),
          eq(governanceRuns.status, 'queued'),
        )).returning({ id: governanceRuns.id });
        return claimed?.id ?? null;
      }
      const [created] = await tx.insert(governanceRuns).values({
        tenantId, trigger, status: 'running', analyzerVersion: ANALYZER_VERSION, createdBy,
      }).returning({ id: governanceRuns.id });
      return created.id;
    });
  } catch {
    return null; // another run holds the tenant lock
  }
}

export function governanceAnalyzerServices() {
  const authorization = new AuthorizationService();
  const schemas = new AppSchemaService(authorization, new FeatureGateService());
  const statistics = new StatisticsService(authorization, schemas);
  return { schemas, statistics };
}

// ------------------------------------------------- read / manage API
// Every endpoint below is gated on governance.read, which this product
// maps to tenant administrator membership (docs/app-governance.md):
// collection authority (the analyzer principal) and reading authority
// stay separate, and application managers without tenant
// administration cannot read governance results.
const uuid = z.string().uuid();
const jsonObject = z.looseObject({});

export const governanceHttp = {
  overviewReply: z.object({
    latestRun: jsonObject.nullable(),
    latestCompletedRun: jsonObject.nullable(),
    activeViolations: z.number().int(),
    violationsBySeverity: z.record(z.string(), z.number().int()),
    violationsByStatus: z.record(z.string(), z.number().int()),
    ruleCount: z.number().int(),
    analyzerVersion: z.string(),
    scoringVersion: z.string(),
  }),
  appsReply: z.object({
    run: jsonObject.nullable(),
    apps: z.array(jsonObject),
  }),
  appDetailReply: z.object({
    app: jsonObject,
    latestSnapshot: jsonObject.nullable(),
    trend: z.array(jsonObject),
    violations: z.array(jsonObject),
  }),
  violationsReply: z.object({ violations: z.array(jsonObject) }),
  violationReply: z.object({ violation: jsonObject }),
  rulesReply: z.object({ rules: z.array(jsonObject), rulesVersion: z.string() }),
  ruleUpsertInput: z.object({
    name: z.string().trim().min(1).max(200).optional(),
    enabled: z.boolean().optional(),
    severity: severitySchema.optional(),
    definition: ruleDefinitionSchema.optional(),
    scope: ruleScopeSchema.optional(),
  }),
  ruleCreateInput: z.object({
    code: z.string().regex(/^[a-z0-9][a-z0-9-]{2,63}$/),
    name: z.string().trim().min(1).max(200),
    enabled: z.boolean().default(true),
    severity: severitySchema,
    definition: ruleDefinitionSchema,
    scope: ruleScopeSchema,
  }),
  exemptionCreateInput: z.object({
    ruleCode: z.string().min(1).max(64),
    appId: uuid.nullable().default(null),
    expiresAt: z.string().datetime(),
    reason: z.string().trim().min(1).max(500),
  }),
  approvalCreateInput: z.object({ appId: uuid }),
  runCreatedReply: z.object({ runId: uuid, status: z.literal('queued') }),
  exemptionReply: z.object({ exemption: jsonObject }),
  approvalReply: z.object({ approval: jsonObject }),
  deletedReply: z.object({ deleted: z.literal(true) }),
};

async function requireGovernanceAdmin(tx: TenantTransaction, context: TenantContext): Promise<void> {
  const [member] = await tx.select({ isAdmin: tenantMembers.isAdmin }).from(tenantMembers).where(and(
    eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
  ));
  if (!member?.isAdmin) {
    throw new ForbiddenException('Governance results are limited to tenant administrators (governance.read)');
  }
}

function runView(run: typeof governanceRuns.$inferSelect) {
  return {
    id: run.id, trigger: run.trigger, status: run.status,
    startedAt: iso(run.startedAt), finishedAt: iso(run.finishedAt),
    createdAt: iso(run.createdAt), analyzerVersion: run.analyzerVersion,
    rulesVersion: run.rulesVersion, coverage: run.coverage ?? null,
    principal: GOVERNANCE_PRINCIPAL,
  };
}

function violationView(violation: typeof governanceViolations.$inferSelect) {
  return {
    id: violation.id, ruleCode: violation.ruleCode, appId: violation.appId,
    status: violation.status, severity: violation.severity,
    firstSeenAt: iso(violation.firstSeenAt), lastSeenAt: iso(violation.lastSeenAt),
    resolvedAt: iso(violation.resolvedAt),
    acknowledgedAt: iso(violation.acknowledgedAt),
    exemptionId: violation.exemptionId, detail: violation.detail,
  };
}

@Injectable()
export class GovernanceService {
  async overview(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await requireGovernanceAdmin(tx, context);
      const runs = await tx.select().from(governanceRuns).where(eq(governanceRuns.tenantId, context.tenantId))
        .orderBy(sql`${governanceRuns.createdAt} DESC`).limit(10);
      const latestRun = runs[0] ?? null;
      const latestCompleted = runs.find((run) => run.status === 'succeeded' || run.status === 'partial') ?? null;
      const violations = await tx.select({
        status: governanceViolations.status, severity: governanceViolations.severity,
        count: sql<number>`count(*)::int`,
      }).from(governanceViolations).where(eq(governanceViolations.tenantId, context.tenantId))
        .groupBy(governanceViolations.status, governanceViolations.severity);
      const bySeverity: Record<string, number> = {};
      const byStatus: Record<string, number> = {};
      let active = 0;
      for (const row of violations) {
        byStatus[row.status] = (byStatus[row.status] ?? 0) + row.count;
        if (row.status === 'open' || row.status === 'acknowledged') {
          bySeverity[row.severity] = (bySeverity[row.severity] ?? 0) + row.count;
          active += row.count;
        }
      }
      const rules = await effectiveRules(tx, context);
      return {
        latestRun: latestRun ? runView(latestRun) : null,
        latestCompletedRun: latestCompleted ? runView(latestCompleted) : null,
        activeViolations: active,
        violationsBySeverity: bySeverity,
        violationsByStatus: byStatus,
        ruleCount: rules.filter((rule) => rule.enabled).length,
        analyzerVersion: ANALYZER_VERSION,
        scoringVersion: SCORING_VERSION,
      };
    });
  }

  async apps(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await requireGovernanceAdmin(tx, context);
      const [run] = await tx.select().from(governanceRuns).where(and(
        eq(governanceRuns.tenantId, context.tenantId),
        sql`${governanceRuns.status} IN ('succeeded', 'partial')`,
      )).orderBy(sql`${governanceRuns.finishedAt} DESC`).limit(1);
      if (!run) return { run: null, apps: [] };
      const snapshots = await tx.select({
        snapshot: governanceAppSnapshots, appName: apps.name, spaceId: apps.spaceId,
      }).from(governanceAppSnapshots).innerJoin(apps, and(
        eq(apps.tenantId, governanceAppSnapshots.tenantId), eq(apps.id, governanceAppSnapshots.appId),
      )).where(and(
        eq(governanceAppSnapshots.tenantId, context.tenantId), eq(governanceAppSnapshots.runId, run.id),
      )).orderBy(apps.name, apps.id);
      const violationRows = await tx.select({
        appId: governanceViolations.appId, count: sql<number>`count(*)::int`,
      }).from(governanceViolations).where(and(
        eq(governanceViolations.tenantId, context.tenantId),
        sql`${governanceViolations.status} IN ('open', 'acknowledged')`,
      )).groupBy(governanceViolations.appId);
      const violationCounts = new Map(violationRows.map((row) => [row.appId, row.count]));
      return {
        run: runView(run),
        apps: snapshots.map(({ snapshot, appName, spaceId }) => ({
          appId: snapshot.appId, name: appName, spaceId,
          metrics: snapshot.metrics, scores: snapshot.scores,
          appConfigVersion: snapshot.appConfigVersion,
          activeViolations: violationCounts.get(snapshot.appId) ?? 0,
          analyzedAt: iso(snapshot.createdAt),
        })),
      };
    });
  }

  async appDetail(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await requireGovernanceAdmin(tx, context);
      const [app] = await tx.select().from(apps).where(and(
        eq(apps.tenantId, context.tenantId), eq(apps.id, appId),
      ));
      if (!app) throw new NotFoundException('Application not found');
      const snapshots = await tx.select().from(governanceAppSnapshots).where(and(
        eq(governanceAppSnapshots.tenantId, context.tenantId), eq(governanceAppSnapshots.appId, appId),
      )).orderBy(sql`${governanceAppSnapshots.createdAt} DESC`).limit(30);
      const violations = await tx.select().from(governanceViolations).where(and(
        eq(governanceViolations.tenantId, context.tenantId), eq(governanceViolations.appId, appId),
      )).orderBy(sql`${governanceViolations.lastSeenAt} DESC`);
      const [space] = app.spaceId ? await tx.select({ name: spaces.name }).from(spaces).where(and(
        eq(spaces.tenantId, context.tenantId), eq(spaces.id, app.spaceId),
      )) : [];
      return {
        app: { id: app.id, name: app.name, spaceId: app.spaceId, spaceName: space?.name ?? null },
        latestSnapshot: snapshots[0] ? {
          runId: snapshots[0].runId, metrics: snapshots[0].metrics, scores: snapshots[0].scores,
          appConfigVersion: snapshots[0].appConfigVersion, analyzedAt: iso(snapshots[0].createdAt),
        } : null,
        trend: snapshots.slice().reverse().map((snapshot) => ({
          runId: snapshot.runId, analyzedAt: iso(snapshot.createdAt),
          scores: (snapshot.scores as { dimensions?: unknown })?.dimensions ?? null,
          recordCount: (snapshot.metrics as { recordCount?: unknown })?.recordCount ?? null,
          fieldCount: (snapshot.metrics as { fieldCount?: unknown })?.fieldCount ?? null,
        })),
        violations: violations.map(violationView),
      };
    });
  }

  async violations(context: TenantContext, status?: string) {
    return withTenantTransaction(context, async (tx) => {
      await requireGovernanceAdmin(tx, context);
      const rows = await tx.select().from(governanceViolations).where(and(
        eq(governanceViolations.tenantId, context.tenantId),
        status ? eq(governanceViolations.status, status as typeof governanceViolations.$inferSelect.status) : undefined,
      )).orderBy(sql`${governanceViolations.lastSeenAt} DESC`).limit(500);
      return { violations: rows.map(violationView) };
    });
  }

  async acknowledgeViolation(context: TenantContext, violationId: string) {
    return withTenantTransaction(context, async (tx) => {
      await requireGovernanceAdmin(tx, context);
      const [violation] = await tx.select().from(governanceViolations).where(and(
        eq(governanceViolations.tenantId, context.tenantId), eq(governanceViolations.id, violationId),
      ));
      if (!violation) throw new NotFoundException('Violation not found');
      if (violation.status !== 'open') {
        throw new BadRequestException('Only an open violation can be acknowledged');
      }
      const now = new Date();
      const [updated] = await tx.update(governanceViolations).set({
        status: 'acknowledged', acknowledgedBy: context.userId, acknowledgedAt: now.toISOString(), updatedAt: now.toISOString(),
      }).where(and(
        eq(governanceViolations.tenantId, context.tenantId), eq(governanceViolations.id, violationId),
      )).returning();
      await tx.insert(governanceViolationEvents).values({
        tenantId: context.tenantId, violationId, runId: null, event: 'acknowledged', actorId: context.userId,
      });
      return { violation: violationView(updated) };
    });
  }

  private async rulesView(tx: TenantTransaction, context: TenantContext) {
    const rules = await effectiveRules(tx, context);
    return {
      rules: rules.map((rule) => ({
        code: rule.code, name: rule.name, enabled: rule.enabled, severity: rule.severity,
        definition: rule.definition, scope: rule.scope, preset: rule.preset,
        overridden: Boolean(rule.overrideId),
      })),
      rulesVersion: rulesVersionOf(rules),
    };
  }

  async rules(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await requireGovernanceAdmin(tx, context);
      return this.rulesView(tx, context);
    });
  }

  async upsertRule(context: TenantContext, code: string, input: z.infer<typeof governanceHttp.ruleUpsertInput>) {
    return withTenantTransaction(context, async (tx) => {
      await requireGovernanceAdmin(tx, context);
      const preset = PRESET_RULES.find((rule) => rule.code === code);
      const [existing] = await tx.select().from(governanceRules).where(and(
        eq(governanceRules.tenantId, context.tenantId), eq(governanceRules.code, code),
      ));
      if (!preset && !existing) throw new NotFoundException('Rule not found');
      const base = existing ?? (preset ? {
        name: preset.name, enabled: preset.enabled, severity: preset.severity,
        definition: preset.definition as Record<string, unknown>, scope: preset.scope as Record<string, unknown>,
      } : undefined)!;
      const values = {
        name: input.name ?? base.name,
        enabled: input.enabled ?? base.enabled,
        severity: input.severity ?? base.severity,
        definition: (input.definition ?? base.definition) as Record<string, unknown>,
        scope: (input.scope ?? base.scope) as Record<string, unknown>,
      };
      if (existing) {
        await tx.update(governanceRules).set({ ...values, version: existing.version + 1, updatedAt: new Date().toISOString() })
          .where(and(eq(governanceRules.tenantId, context.tenantId), eq(governanceRules.id, existing.id)));
      } else {
        await tx.insert(governanceRules).values({
          tenantId: context.tenantId, code, createdBy: context.userId, ...values,
        });
      }
      return this.rulesView(tx, context);
    });
  }

  async createRule(context: TenantContext, input: z.infer<typeof governanceHttp.ruleCreateInput>) {
    return withTenantTransaction(context, async (tx) => {
      await requireGovernanceAdmin(tx, context);
      if (PRESET_RULES.some((rule) => rule.code === input.code)) {
        throw new BadRequestException('Code collides with a preset rule; update the preset instead');
      }
      const [existing] = await tx.select({ id: governanceRules.id }).from(governanceRules).where(and(
        eq(governanceRules.tenantId, context.tenantId), eq(governanceRules.code, input.code),
      ));
      if (existing) throw new BadRequestException('A rule with this code already exists');
      await tx.insert(governanceRules).values({
        tenantId: context.tenantId, code: input.code, name: input.name, enabled: input.enabled,
        severity: input.severity, definition: input.definition as Record<string, unknown>,
        scope: input.scope as Record<string, unknown>, createdBy: context.userId,
      });
      return this.rulesView(tx, context);
    });
  }

  async deleteRule(context: TenantContext, code: string) {
    return withTenantTransaction(context, async (tx) => {
      await requireGovernanceAdmin(tx, context);
      await tx.delete(governanceRules).where(and(
        eq(governanceRules.tenantId, context.tenantId), eq(governanceRules.code, code),
      ));
      return this.rulesView(tx, context);
    });
  }

  async createExemption(context: TenantContext, input: z.infer<typeof governanceHttp.exemptionCreateInput>) {
    return withTenantTransaction(context, async (tx) => {
      await requireGovernanceAdmin(tx, context);
      const expiresAt = new Date(input.expiresAt);
      if (expiresAt.getTime() <= Date.now()) throw new BadRequestException('An exemption must expire in the future');
      const [created] = await tx.insert(governanceRuleExemptions).values({
        tenantId: context.tenantId, ruleCode: input.ruleCode, appId: input.appId,
        expiresAt: expiresAt.toISOString(), reason: input.reason, createdBy: context.userId,
      }).returning();
      return { exemption: { ...created, expiresAt: iso(created.expiresAt), createdAt: iso(created.createdAt) } };
    });
  }

  async deleteExemption(context: TenantContext, exemptionId: string) {
    return withTenantTransaction(context, async (tx) => {
      await requireGovernanceAdmin(tx, context);
      await tx.delete(governanceRuleExemptions).where(and(
        eq(governanceRuleExemptions.tenantId, context.tenantId), eq(governanceRuleExemptions.id, exemptionId),
      ));
      return { deleted: true };
    });
  }

  async createApproval(context: TenantContext, input: z.infer<typeof governanceHttp.approvalCreateInput>) {
    return withTenantTransaction(context, async (tx) => {
      await requireGovernanceAdmin(tx, context);
      const [app] = await tx.select({ id: apps.id }).from(apps).where(and(
        eq(apps.tenantId, context.tenantId), eq(apps.id, input.appId),
      ));
      if (!app) throw new NotFoundException('Application not found');
      const [created] = await tx.insert(governanceCodeApprovals).values({
        tenantId: context.tenantId, appId: input.appId, kind: 'custom-code', createdBy: context.userId,
      }).onConflictDoNothing().returning();
      const [row] = created ? [created] : await tx.select().from(governanceCodeApprovals).where(and(
        eq(governanceCodeApprovals.tenantId, context.tenantId),
        eq(governanceCodeApprovals.appId, input.appId), eq(governanceCodeApprovals.kind, 'custom-code'),
      ));
      return { approval: { ...row, createdAt: iso(row.createdAt) } };
    });
  }

  async deleteApproval(context: TenantContext, approvalId: string) {
    return withTenantTransaction(context, async (tx) => {
      await requireGovernanceAdmin(tx, context);
      await tx.delete(governanceCodeApprovals).where(and(
        eq(governanceCodeApprovals.tenantId, context.tenantId), eq(governanceCodeApprovals.id, approvalId),
      ));
      return { deleted: true };
    });
  }

  async triggerRun(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await requireGovernanceAdmin(tx, context);
      const [created] = await tx.insert(governanceRuns).values({
        tenantId: context.tenantId, trigger: 'manual', status: 'queued',
        analyzerVersion: ANALYZER_VERSION, createdBy: context.userId,
      }).returning({ id: governanceRuns.id });
      return { runId: created.id, status: 'queued' as const };
    });
  }
}

@Controller('api/v1/governance')
@UseGuards(SessionGuard)
export class GovernanceController {
  constructor(private readonly governance: GovernanceService) {}

  @Get('overview')
  overview(@AuthenticatedTenant() context: TenantContext) { return this.governance.overview(context); }

  @Get('apps')
  apps(@AuthenticatedTenant() context: TenantContext) { return this.governance.apps(context); }

  @Get('apps/:appId')
  appDetail(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.governance.appDetail(context, parseInput(uuid, appId));
  }

  @Get('violations')
  violations(@AuthenticatedTenant() context: TenantContext, @Query('status') status?: string) {
    return this.governance.violations(context, status);
  }

  @Post('violations/:violationId/acknowledge')
  @HttpCode(200)
  acknowledge(@AuthenticatedTenant() context: TenantContext, @Param('violationId') violationId: string) {
    return this.governance.acknowledgeViolation(context, parseInput(uuid, violationId));
  }

  @Get('rules')
  rules(@AuthenticatedTenant() context: TenantContext) { return this.governance.rules(context); }

  @Put('rules/:code')
  upsertRule(@AuthenticatedTenant() context: TenantContext, @Param('code') code: string, @Body() body: unknown) {
    return this.governance.upsertRule(context, code, parseInput(governanceHttp.ruleUpsertInput, body));
  }

  @Post('rules')
  createRule(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.governance.createRule(context, parseInput(governanceHttp.ruleCreateInput, body));
  }

  @Delete('rules/:code')
  deleteRule(@AuthenticatedTenant() context: TenantContext, @Param('code') code: string) {
    return this.governance.deleteRule(context, code);
  }

  @Post('exemptions')
  createExemption(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.governance.createExemption(context, parseInput(governanceHttp.exemptionCreateInput, body));
  }

  @Delete('exemptions/:exemptionId')
  deleteExemption(@AuthenticatedTenant() context: TenantContext, @Param('exemptionId') exemptionId: string) {
    return this.governance.deleteExemption(context, parseInput(uuid, exemptionId));
  }

  @Post('approvals')
  createApproval(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.governance.createApproval(context, parseInput(governanceHttp.approvalCreateInput, body));
  }

  @Delete('approvals/:approvalId')
  deleteApproval(@AuthenticatedTenant() context: TenantContext, @Param('approvalId') approvalId: string) {
    return this.governance.deleteApproval(context, parseInput(uuid, approvalId));
  }

  @Post('analysis-runs')
  triggerRun(@AuthenticatedTenant() context: TenantContext) { return this.governance.triggerRun(context); }
}
