import { createHash } from 'node:crypto';
import { Script } from 'node:vm';
import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Injectable,
  NotFoundException, Param, Post, Put, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, appCustomizationResourceVersions, appCustomizationResources, apps, appVersions,
  customizationCapabilityManifests, customizationChangeRequests, customizationDecisions,
  customizationDeployments, customizationGovernanceAppExemptions, customizationRequestItems,
  customizationTemplateVersions, customizationTemplates, customizationTestReceipts, eq, isNull,
  sql, tenantCustomizationGovernanceSettings, tenantMembers,
  type CapabilityManifest, type CustomizationRequestStatus, type IsolationAttestation,
  type TenantContext, type TenantTransaction, withTenantTransaction,
} from '@suzubase/db';
import { z } from 'zod';
import { AppSchemaService } from './app-schema';
import { AuthorizationService } from './authorization';
import { FeatureGateService } from './feature-gates';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { writeStandaloneTenantAudit, writeTenantAudit } from './tenant-audit';
import { identifier, parseInput } from './validation';

// X-W10 governance chain: the "apply -> review -> test -> approve ->
// deploy" governance state machine over customization changes
// (brief GOVERNANCE-CHAIN-BRIEF-20261214). All state names, the
// nine-element approval binding and the flow below are this product's
// own definitions (docs/customization-governance.md); they do not
// claim parity with any upstream product behaviour.
//
// Landing rulings where the brief left the concrete anchor to the
// construction pass:
// - base_app_version: the existing app has no single counter covering
//   customization resources + view configuration + ACL, so the
//   baseline is a deterministic digest-fold (first 8 bytes of a
//   sha256 over the canonical impacting-configuration payload, the
//   same canonical-sha256 binding family as the testrun configDigest)
//   stored as bigint. Equality is the only operation ever performed.
// - customization version identity: app_customization_resource_versions
//   has no surrogate id; the binding stores the natural key
//   "resourceId:version" as text (brief 3.4 slot), or the
//   candidate_set_digest for multi-item (BUNDLED) approvals.
// - config_digest on a test receipt: sha256 over the canonical payload
//   { published app configuration layers (same inputs as the testrun
//   draft binding), candidateSetDigest } -- recomputed identically at
//   approval and deployment time, so a stale receipt cannot validate.
// - Drift (T11 invalidation / T14 baseline rollback) is evaluated when
//   a request is loaded for a governance action or its detail view:
//   the impacting-configuration digest either still matches or the
//   transition fires inside that call. No background scanner exists.

export const CUSTOMIZATION_GOVERNANCE_GATE = 'xw10-customization-governance';

export const GOVERNANCE_AUDIT = {
  requestCreated: 'customization_governance.request_created',
  requestSubmitted: 'customization_governance.request_submitted',
  requestWithdrawn: 'customization_governance.request_withdrawn',
  reviewDecided: 'customization_governance.review_decided',
  approvalDecided: 'customization_governance.approval_decided',
  approvalInvalidated: 'customization_governance.approval_invalidated',
  testReceiptIssued: 'customization_governance.test_receipt_issued',
  deploymentExecuted: 'customization_governance.deployment_executed',
  deploymentFailed: 'customization_governance.deployment_failed',
  policyChanged: 'customization_governance.policy_changed',
  templateCreated: 'customization_governance.template_created',
  templateVersionCreated: 'customization_governance.template_version_created',
  templateRetired: 'customization_governance.template_retired',
  // Additional action beyond the brief 3.9 registry: the T14 baseline
  // rollback has no dedicated name in the registry, so it is recorded
  // under its own name instead of being folded into another action.
  baselineChanged: 'customization_governance.baseline_changed',
} as const;

const REQUEST_TYPES = ['JS_CSS', 'CUSTOM_VIEW', 'CAPABILITY', 'BUNDLED'] as const;
const FINAL_STATUSES: CustomizationRequestStatus[] = ['REJECTED', 'DEPLOYED', 'WITHDRAWN'];

export function emptyManifest(): CapabilityManifest {
  return {
    record_read: { granted: false, note: '' },
    record_write: { granted: false, note: '' },
    network_egress: { granted: false, note: '', domains: [] },
    external_notify: { granted: false, note: '' },
    dom_custom: { granted: false, note: '' },
  };
}

const manifestCategory = z.strictObject({ granted: z.boolean(), note: z.string().max(500) });
const manifestInput = z.strictObject({
  record_read: manifestCategory,
  record_write: manifestCategory,
  network_egress: z.strictObject({
    granted: z.boolean(), note: z.string().max(500),
    domains: z.array(z.string().trim().min(1).max(253)).max(50),
  }),
  external_notify: manifestCategory,
  dom_custom: manifestCategory,
});

/** Canonical JSON: object keys sorted recursively, arrays ordered. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((entry) => canonical(entry)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function manifestDigest(manifest: CapabilityManifest): string {
  return sha256(canonical(manifest));
}

export const EMPTY_MANIFEST_DIGEST = manifestDigest(emptyManifest());

/** A view definition carries executable content when it is a custom
 * view or carries custom HTML / JS payloads. Ordinary list/calendar
 * view configuration (columns, order, filters) is NOT a governance
 * object (brief 1.2-5 / 9-8). */
export function viewIsExecutable(view: Record<string, unknown>): boolean {
  if (view.type === 'custom') return true;
  for (const key of ['customHtml', 'customJs', 'html', 'js']) {
    const value = view[key];
    if (typeof value === 'string' && value.trim().length > 0) return true;
  }
  return false;
}

export interface NormalizedViewCandidate {
  views: Record<string, unknown>[];
  defaultId: string | null;
  executable: boolean;
}

export function normalizeViewCandidate(input: unknown): NormalizedViewCandidate {
  const parsed = z.object({
    views: z.array(z.record(z.string(), z.unknown())).min(1).max(50),
    defaultId: z.string().nullable().optional(),
  }).parse(input);
  const views = parsed.views.map((view) => JSON.parse(canonical(view)) as Record<string, unknown>);
  return { views, defaultId: parsed.defaultId ?? null, executable: views.some(viewIsExecutable) };
}

export function viewCandidateDigest(candidate: NormalizedViewCandidate): string {
  return sha256(canonical({ views: candidate.views, defaultId: candidate.defaultId }));
}

const settingsInput = z.strictObject({
  governanceEnabled: z.boolean().optional(),
  mode: z.enum(['STANDARD', 'SMALL_TENANT']).optional(),
  mandatory: z.boolean().optional(),
  reviewerPool: z.array(identifier).max(200).optional(),
  approverPool: z.array(identifier).max(200).optional(),
}).refine((value) => Object.keys(value).length > 0);

const exemptionInput = z.strictObject({
  appId: identifier,
  reason: z.string().trim().min(1).max(1000),
});

const templateInput = z.strictObject({
  name: z.string().trim().min(1).max(200),
  purpose: z.string().trim().min(1).max(4000),
  scopeNote: z.string().trim().min(1).max(4000),
});

const templateVersionInput = z.strictObject({
  capabilityManifest: manifestInput,
  itemsSnapshot: z.array(z.record(z.string(), z.unknown())).min(1).max(100),
});

const itemInput = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('CUSTOMIZATION_VERSION'),
    resourceId: identifier,
    version: z.int().min(1),
  }),
  z.strictObject({
    kind: z.literal('CUSTOM_VIEW_CANDIDATE'),
    viewCandidate: z.unknown(),
  }),
  z.strictObject({ kind: z.literal('CAPABILITY_MANIFEST') }),
]);

const createRequestInput = z.strictObject({
  requestType: z.enum(REQUEST_TYPES),
  title: z.string().trim().min(1).max(200),
  purpose: z.string().trim().min(1).max(4000),
  templateVersionId: identifier.optional(),
  manifest: manifestInput.optional(),
  items: z.array(itemInput).max(100).optional(),
});

const itemsInput = z.strictObject({
  items: z.array(itemInput).max(100),
  manifest: manifestInput.optional(),
});

const reviewInput = z.strictObject({
  decision: z.enum(['PASS', 'REQUEST_CHANGES', 'REJECT']),
  comment: z.string().trim().max(2000).optional(),
});

const approvalInput = z.strictObject({
  decision: z.enum(['APPROVE', 'REQUEST_CHANGES', 'REJECT']),
  comment: z.string().trim().max(2000).optional(),
});

const attestationInput = z.strictObject({
  noProductionRecords: z.boolean(),
  noProductionSecrets: z.boolean(),
  notificationsBlocked: z.boolean(),
  webhooksBlockedOrTestTargets: z.boolean(),
  permissionsIsolatedOnly: z.boolean(),
  deploymentIsSeparateAction: z.boolean(),
});

const testRunInput = z.strictObject({
  attestation: attestationInput,
  detail: z.string().trim().max(4000).optional(),
});

/** OpenAPI contract inputs for this surface (consumed by openapi.ts;
 * every route of both controllers below must stay registered there —
 * a missing entry makes /docs-json fail closed). */
export const customizationGovernanceHttp = {
  settingsInput, exemptionInput, templateInput, templateVersionInput,
  createRequestInput, itemsInput, manifestInput, reviewInput, approvalInput,
  testRunInput,
};

type ItemRow = typeof customizationRequestItems.$inferSelect;
type RequestRow = typeof customizationChangeRequests.$inferSelect;

function itemRef(item: ItemRow): string {
  if (item.itemKind === 'CUSTOMIZATION_VERSION') return `${item.customizationVersionId}:${item.customizationVersionNo}`;
  if (item.itemKind === 'CAPABILITY_MANIFEST') return item.capabilityManifestId ?? 'manifest';
  return 'view';
}

export function candidateSetDigest(items: ItemRow[]): string {
  const ordered = [...items].sort((a, b) => a.position - b.position);
  return sha256(canonical(ordered.map((item) => ({
    position: item.position, kind: item.itemKind, ref: itemRef(item), digest: item.artifactDigest,
  }))));
}

function validateCandidateContent(kind: 'javascript' | 'css', content: string): string | undefined {
  // Same prohibitions as the direct customization surface
  // (customization.ts validateContent), re-stated for the isolated
  // test path so candidate code is held to the identical bar.
  if (Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024) return 'Resource exceeds 2 MB';
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(content)) return 'Resource contains control characters';
  if (kind === 'javascript') {
    if (/\beval\s*\(|\bnew\s+Function\s*\(|\bimport\s*\(|\bimport\s+[A-Za-z{*]|webpackIgnore|external_import/u.test(content)) {
      return 'JavaScript must not use eval, Function, or dynamic module loading';
    }
    try {
      new Script(content, { filename: 'candidate.js' });
    } catch (error) {
      return `JavaScript syntax error: ${error instanceof Error ? error.message : String(error)}`;
    }
  } else {
    if (/(@import\b|expression\s*\(|javascript\s*:|-moz-binding\b|behavior\s*:|url\s*\()/iu.test(content)) {
      return 'CSS contains a prohibited import or executable construct';
    }
    const opens = (content.match(/\{/g) ?? []).length;
    const closes = (content.match(/\}/g) ?? []).length;
    if (opens !== closes) return 'CSS braces are unbalanced';
  }
  return undefined;
}

@Injectable()
export class CustomizationGovernanceService {
  constructor(
    private readonly authorization: AuthorizationService,
    private readonly gates: FeatureGateService,
    private readonly schema: AppSchemaService,
  ) {}

  // ---------- shared helpers ----------

  private async member(tx: TenantTransaction, context: TenantContext) {
    const [row] = await tx.select().from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
    ));
    return row;
  }

  private async requireTenantAdmin(tx: TenantTransaction, context: TenantContext) {
    const row = await this.member(tx, context);
    if (!row?.isAdmin || row.disabledAt) throw new ForbiddenException('No permission');
    return row;
  }

  /** The surface answers as nonexistent while the gate is not usable
   * for this caller (factory state deferred; preview = admins only). */
  private async requireGate(tx: TenantTransaction, context: TenantContext) {
    if (!await this.gates.isUsable(tx, context, CUSTOMIZATION_GOVERNANCE_GATE)) {
      throw new NotFoundException('Not found');
    }
  }

  private async settingsRow(tx: TenantTransaction, tenantId: string) {
    const [row] = await tx.select().from(tenantCustomizationGovernanceSettings)
      .where(eq(tenantCustomizationGovernanceSettings.tenantId, tenantId));
    return row;
  }

  /** All governance surfaces except the settings surface itself also
   * require the tenant switch (brief 9-16: gate AND tenant switch). */
  private async requireEnabled(tx: TenantTransaction, context: TenantContext) {
    await this.requireGate(tx, context);
    const settings = await this.settingsRow(tx, context.tenantId);
    if (!settings || !settings.governanceEnabled) throw new NotFoundException('Not found');
    return settings;
  }

  private async isGovernanceRole(tx: TenantTransaction, context: TenantContext): Promise<boolean> {
    const row = await this.member(tx, context);
    if (!row || row.disabledAt) return false;
    if (row.isAdmin) return true;
    const settings = await this.settingsRow(tx, context.tenantId);
    if (!settings) return false;
    return settings.reviewerPool.includes(context.userId) || settings.approverPool.includes(context.userId);
  }

  private async requireAppAdmin(tx: TenantTransaction, context: TenantContext, appId: string) {
    const [app] = await tx.select().from(apps).where(and(
      this.authorization.appManagementScope(context), eq(apps.id, appId),
    ));
    if (!app) throw new ForbiddenException('No permission');
    return app;
  }

  private async appExists(tx: TenantTransaction, context: TenantContext, appId: string) {
    const [app] = await tx.select().from(apps).where(and(
      eq(apps.tenantId, context.tenantId), eq(apps.id, appId), isNull(apps.deletedAt),
    ));
    if (!app) throw new NotFoundException('Application not found');
    return app;
  }

  /** Baseline identifier over the configuration layers that impact
   * customization code: live customization resources (content digest,
   * order, enabled, deletion), the published view configuration and
   * the published ACL configuration (brief 7-3 impact surface). */
  async computeBaseAppVersion(tx: TenantTransaction, context: TenantContext, appId: string): Promise<bigint> {
    const app = await this.appExists(tx, context, appId);
    const snapshot = await this.schema.getVersion(tx, context, appId, app.publishedSchemaVersion);
    const resources = await tx.select({
      id: appCustomizationResources.id, kind: appCustomizationResources.kind,
      sha256: appCustomizationResources.sha256, version: appCustomizationResources.version,
      sortOrder: appCustomizationResources.sortOrder, enabled: appCustomizationResources.enabled,
      deletedAt: appCustomizationResources.deletedAt,
    }).from(appCustomizationResources).where(and(
      eq(appCustomizationResources.tenantId, context.tenantId),
      eq(appCustomizationResources.appId, appId),
    )).orderBy(appCustomizationResources.id);
    const digest = sha256(canonical({
      publishedSchemaVersion: app.publishedSchemaVersion,
      views: snapshot.viewConfiguration,
      acl: snapshot.aclConfiguration,
      resources: resources.map((row) => ({ ...row, deletedAt: row.deletedAt ? 'deleted' : null })),
    }));
    return BigInt(`0x${digest.slice(0, 16)}`) & 0x7fffffffffffffffn;
  }

  /** The testrun configDigest binding, extended to the candidate set:
   * published configuration layers plus the candidate digest. */
  private async computeConfigDigest(
    tx: TenantTransaction, context: TenantContext, appId: string, candidateDigest: string,
  ): Promise<string> {
    const app = await this.appExists(tx, context, appId);
    const snapshot = await this.schema.getVersion(tx, context, appId, app.publishedSchemaVersion);
    return sha256(canonical({
      version: app.publishedSchemaVersion,
      views: snapshot.viewConfiguration,
      acl: snapshot.aclConfiguration,
      layout: snapshot.formLayout,
      notifications: snapshot.notificationRules,
      categories: snapshot.categoryConfiguration,
      actions: snapshot.actions,
      charts: snapshot.chartConfiguration,
      candidateSetDigest: candidateDigest,
    }));
  }

  private async itemsOf(tx: TenantTransaction, context: TenantContext, requestId: string): Promise<ItemRow[]> {
    return tx.select().from(customizationRequestItems).where(and(
      eq(customizationRequestItems.tenantId, context.tenantId),
      eq(customizationRequestItems.requestId, requestId),
    )).orderBy(customizationRequestItems.position);
  }

  private async manifestOf(tx: TenantTransaction, context: TenantContext, requestId: string) {
    const [row] = await tx.select().from(customizationCapabilityManifests).where(and(
      eq(customizationCapabilityManifests.tenantId, context.tenantId),
      eq(customizationCapabilityManifests.requestId, requestId),
    )).orderBy(sql`${customizationCapabilityManifests.createdAt} DESC`).limit(1);
    return row;
  }

  private async loadRequest(tx: TenantTransaction, context: TenantContext, requestId: string, lock = false) {
    const query = tx.select().from(customizationChangeRequests).where(and(
      eq(customizationChangeRequests.tenantId, context.tenantId),
      eq(customizationChangeRequests.id, requestId),
    ));
    const [row] = lock ? await query.for('update') : await query;
    if (!row) throw new NotFoundException('Change request not found');
    return row;
  }

  /** Path hygiene for the app-scoped controller: the request named
   * in the path must belong to the application named in the path. */
  async assertRequestApp(context: TenantContext, appId: string, requestId: string) {
    return withTenantTransaction(context, async (tx) => {
      const request = await this.loadRequest(tx, context, requestId);
      if (request.appId !== appId) throw new NotFoundException('Change request not found');
      return { id: request.id, appId: request.appId };
    });
  }

  private async canView(tx: TenantTransaction, context: TenantContext, request: RequestRow): Promise<boolean> {
    if (request.applicantId === context.userId) return true;
    if (await this.isGovernanceRole(tx, context)) return true;
    const [app] = await tx.select({ id: apps.id }).from(apps).where(and(
      this.authorization.appManagementScope(context), eq(apps.id, request.appId),
    ));
    return Boolean(app);
  }

  private async requireView(tx: TenantTransaction, context: TenantContext, request: RequestRow) {
    if (!await this.canView(tx, context, request)) throw new ForbiddenException('No permission');
  }

  private async requireApplicant(tx: TenantTransaction, context: TenantContext, request: RequestRow) {
    if (request.applicantId !== context.userId) {
      throw new ForbiddenException('Only the applicant may perform this action');
    }
    await this.requireAppAdmin(tx, context, request.appId);
  }

  /** T14 / T11 drift evaluation (see the landing ruling in the file
   * header). Returns the (possibly transitioned) request row. */
  private async applyDrift(tx: TenantTransaction, context: TenantContext, request: RequestRow): Promise<RequestRow> {
    if (request.status !== 'REVIEW_PASSED' && request.status !== 'TEST_PASSED' && request.status !== 'APPROVED') {
      return request;
    }
    const baseline = await this.computeBaseAppVersion(tx, context, request.appId);
    if (request.status === 'APPROVED') {
      const [approval] = await tx.select().from(customizationDecisions).where(and(
        eq(customizationDecisions.tenantId, context.tenantId),
        eq(customizationDecisions.requestId, request.id),
        eq(customizationDecisions.kind, 'APPROVAL'),
        eq(customizationDecisions.decision, 'APPROVE'),
        eq(customizationDecisions.round, request.currentDecisionRound),
      ));
      const items = await this.itemsOf(tx, context, request.id);
      const digest = candidateSetDigest(items);
      const invalid = !approval
        || approval.baseAppVersion !== baseline
        || approval.candidateSetDigest !== digest;
      if (!invalid) return request;
      const [row] = await tx.update(customizationChangeRequests).set({
        status: 'APPROVAL_INVALIDATED', updatedAt: sql`clock_timestamp()`,
        attentionReason: 'Approval invalidated: the approved candidate, manifest or application baseline changed after approval.',
      }).where(and(
        eq(customizationChangeRequests.tenantId, context.tenantId),
        eq(customizationChangeRequests.id, request.id),
      )).returning();
      await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.approvalInvalidated,
        'customization-change-request', request.id, {
          appId: request.appId, approvalDecisionId: approval?.id ?? null,
          approvedBaseline: approval ? approval.baseAppVersion.toString() : null,
          currentBaseline: baseline.toString(),
        });
      return row;
    }
    if (baseline === request.baseAppVersion) return request;
    // T14 opens a fresh decision round: the previous round's PASS
    // decision stays as history, and the re-review / re-test bind to
    // the new round (decision uniqueness is per round and kind).
    const [row] = await tx.update(customizationChangeRequests).set({
      status: 'IN_REVIEW', updatedAt: sql`clock_timestamp()`,
      currentDecisionRound: sql`${customizationChangeRequests.currentDecisionRound} + 1`,
      // Re-base: the re-review judges the candidate against the
      // current baseline; without this the drift check would fire
      // again on every later stage and the request could never
      // proceed.
      baseAppVersion: baseline,
      attentionReason: 'Baseline changed after review passed: the application configuration impacting customization changed, so review and testing must be re-run.',
    }).where(and(
      eq(customizationChangeRequests.tenantId, context.tenantId),
      eq(customizationChangeRequests.id, request.id),
    )).returning();
    await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.baselineChanged,
      'customization-change-request', request.id, {
        appId: request.appId, from: request.status,
        submittedBaseline: request.baseAppVersion.toString(), currentBaseline: baseline.toString(),
      });
    return row;
  }

  // ---------- status / settings / exemptions ----------

  async status(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      const settings = await this.settingsRow(tx, context.tenantId);
      return {
        gate: CUSTOMIZATION_GOVERNANCE_GATE,
        governanceEnabled: settings?.governanceEnabled ?? false,
        mode: settings?.mode ?? 'STANDARD',
        mandatory: settings?.mandatory ?? false,
      };
    });
  }

  async getSettings(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      if (!await this.isGovernanceRole(tx, context)) throw new ForbiddenException('No permission');
      const settings = await this.settingsRow(tx, context.tenantId);
      return settings ?? {
        tenantId: context.tenantId, governanceEnabled: false, mode: 'STANDARD' as const,
        mandatory: false, reviewerPool: [] as string[], approverPool: [] as string[],
        updatedBy: null, createdAt: null, updatedAt: null,
      };
    });
  }

  /** Brief 7-6: enabling mandatory requires an independent
   * authorizing body. Advisory enablement has no such requirement
   * (undecided point 4 recommended value). */
  private async mandatoryPrecheck(tx: TenantTransaction, context: TenantContext, candidate: {
    reviewerPool: string[]; approverPool: string[]; mode: 'STANDARD' | 'SMALL_TENANT';
  }) {
    const members = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, context.tenantId), isNull(tenantMembers.disabledAt),
    ));
    const active = new Set(members.map((row) => row.userId));
    const reviewers = candidate.reviewerPool.filter((id) => active.has(id));
    const approvers = candidate.approverPool.filter((id) => active.has(id));
    const checks = {
      atLeastTwoActiveMembers: active.size >= 2,
      reviewerPoolNonEmpty: reviewers.length >= 1,
      approverPoolNonEmpty: approvers.length >= 1,
      independentApprovalPath: candidate.mode === 'SMALL_TENANT'
        ? reviewers.length >= 1 && approvers.length >= 1 && active.size >= 2
        : reviewers.some((r) => approvers.some((a) => a !== r)),
    };
    return { checks, ok: Object.values(checks).every(Boolean) };
  }

  async updateSettings(context: TenantContext, body: z.infer<typeof settingsInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      await this.requireTenantAdmin(tx, context);
      const existing = await this.settingsRow(tx, context.tenantId);
      const next = {
        governanceEnabled: body.governanceEnabled ?? existing?.governanceEnabled ?? false,
        mode: body.mode ?? existing?.mode ?? 'STANDARD' as const,
        mandatory: body.mandatory ?? existing?.mandatory ?? false,
        reviewerPool: body.reviewerPool ?? existing?.reviewerPool ?? [],
        approverPool: body.approverPool ?? existing?.approverPool ?? [],
      };
      let precheck: Awaited<ReturnType<CustomizationGovernanceService['mandatoryPrecheck']>> | undefined;
      if (next.mandatory) {
        precheck = await this.mandatoryPrecheck(tx, context, next);
        if (!precheck.ok) {
          throw new BadRequestException({
            message: 'Mandatory governance cannot be enabled: independent authorization requirements are not met',
            precheck: precheck.checks,
          });
        }
      }
      const before = existing ? {
        governanceEnabled: existing.governanceEnabled, mode: existing.mode, mandatory: existing.mandatory,
        reviewerPool: existing.reviewerPool, approverPool: existing.approverPool,
      } : null;
      const [row] = await tx.insert(tenantCustomizationGovernanceSettings).values({
        tenantId: context.tenantId, ...next, updatedBy: context.userId,
      }).onConflictDoUpdate({
        target: [tenantCustomizationGovernanceSettings.tenantId],
        set: { ...next, updatedBy: context.userId, updatedAt: sql`clock_timestamp()` },
      }).returning();
      await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.policyChanged,
        'tenant-customization-governance-settings', context.tenantId, { before, after: next });
      return { ...row, mandatoryPrecheck: precheck?.checks };
    });
  }

  async listExemptions(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      if (!await this.isGovernanceRole(tx, context)) throw new ForbiddenException('No permission');
      return tx.select().from(customizationGovernanceAppExemptions).where(
        eq(customizationGovernanceAppExemptions.tenantId, context.tenantId),
      ).orderBy(customizationGovernanceAppExemptions.createdAt);
    });
  }

  async grantExemption(context: TenantContext, body: z.infer<typeof exemptionInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      await this.requireTenantAdmin(tx, context);
      await this.appExists(tx, context, body.appId);
      const [row] = await tx.insert(customizationGovernanceAppExemptions).values({
        tenantId: context.tenantId, appId: body.appId, reason: body.reason, exemptedBy: context.userId,
      }).onConflictDoUpdate({
        target: [customizationGovernanceAppExemptions.tenantId, customizationGovernanceAppExemptions.appId],
        set: {
          reason: body.reason, exemptedBy: context.userId,
          revokedBy: null, revokedAt: null, createdAt: sql`clock_timestamp()`,
        },
      }).returning();
      await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.policyChanged,
        'customization-governance-app-exemption', body.appId,
        { kind: 'app_exemption_granted', appId: body.appId, reason: body.reason });
      return row;
    });
  }

  async revokeExemption(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      await this.requireTenantAdmin(tx, context);
      const [row] = await tx.update(customizationGovernanceAppExemptions).set({
        revokedBy: context.userId, revokedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(customizationGovernanceAppExemptions.tenantId, context.tenantId),
        eq(customizationGovernanceAppExemptions.appId, appId),
        isNull(customizationGovernanceAppExemptions.revokedAt),
      )).returning();
      if (!row) throw new NotFoundException('Active exemption not found');
      await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.policyChanged,
        'customization-governance-app-exemption', appId, { kind: 'app_exemption_revoked', appId });
      return row;
    });
  }

  private async activeExemption(tx: TenantTransaction, context: TenantContext, appId: string) {
    const [row] = await tx.select().from(customizationGovernanceAppExemptions).where(and(
      eq(customizationGovernanceAppExemptions.tenantId, context.tenantId),
      eq(customizationGovernanceAppExemptions.appId, appId),
      isNull(customizationGovernanceAppExemptions.revokedAt),
    ));
    return row;
  }

  /** Mandatory-mode interception of the direct customization surface
   * (brief 8.2). Called from CustomizationService for upload / patch /
   * delete / reorder only; rollback and emergency_disable are never
   * intercepted. Inert unless gate open + tenant enabled + mandatory
   * + app not exempt, so governance-off tenants see zero change. */
  async assertDirectCustomizationAllowed(
    tx: TenantTransaction, context: TenantContext, appId: string, action: string,
  ): Promise<void> {
    const gateState = await this.gates.effectiveState(tx, context.tenantId, CUSTOMIZATION_GOVERNANCE_GATE);
    if (gateState === 'deferred') return;
    const settings = await this.settingsRow(tx, context.tenantId);
    if (!settings?.governanceEnabled || !settings.mandatory) return;
    if (await this.activeExemption(tx, context, appId)) return;
    await writeStandaloneTenantAudit(context, action, {
      targetType: 'app', targetId: appId, denied: true,
      detail: { appId, reason: 'customization_governance_mandatory' },
    });
    throw new ForbiddenException(
      'Customization governance is mandatory for this tenant: direct changes are refused, submit a customization change request instead',
    );
  }

  // ---------- templates ----------

  private async requireTemplateReader(tx: TenantTransaction, context: TenantContext) {
    if (await this.isGovernanceRole(tx, context)) return;
    // Applicants (app admins) must be able to browse templates to
    // select one; general members may not (brief 6).
    const [anyApp] = await tx.select({ id: apps.id }).from(apps)
      .where(this.authorization.appManagementScope(context)).limit(1);
    if (!anyApp) throw new ForbiddenException('No permission');
  }

  async listTemplates(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireEnabled(tx, context);
      await this.requireTemplateReader(tx, context);
      const templates = await tx.select().from(customizationTemplates)
        .where(eq(customizationTemplates.tenantId, context.tenantId))
        .orderBy(customizationTemplates.createdAt);
      const versions = await tx.select().from(customizationTemplateVersions)
        .where(eq(customizationTemplateVersions.tenantId, context.tenantId))
        .orderBy(customizationTemplateVersions.version);
      return templates.map((template) => ({
        ...template,
        versions: versions.filter((version) => version.templateId === template.id),
      }));
    });
  }

  async createTemplate(context: TenantContext, body: z.infer<typeof templateInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireEnabled(tx, context);
      await this.requireTenantAdmin(tx, context);
      const [row] = await tx.insert(customizationTemplates).values({
        tenantId: context.tenantId, name: body.name, purpose: body.purpose,
        scopeNote: body.scopeNote, maintainedBy: context.userId,
      }).returning();
      await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.templateCreated,
        'customization-template', row.id, { name: row.name });
      return row;
    });
  }

  async addTemplateVersion(context: TenantContext, templateId: string, body: z.infer<typeof templateVersionInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireEnabled(tx, context);
      await this.requireTenantAdmin(tx, context);
      const [template] = await tx.select().from(customizationTemplates).where(and(
        eq(customizationTemplates.tenantId, context.tenantId),
        eq(customizationTemplates.id, templateId),
      )).for('update');
      if (!template) throw new NotFoundException('Template not found');
      const [latest] = await tx.select({ version: customizationTemplateVersions.version })
        .from(customizationTemplateVersions).where(and(
          eq(customizationTemplateVersions.tenantId, context.tenantId),
          eq(customizationTemplateVersions.templateId, templateId),
        )).orderBy(sql`${customizationTemplateVersions.version} DESC`).limit(1);
      const manifest = body.capabilityManifest as CapabilityManifest;
      const contentDigest = sha256(canonical({ manifest, items: body.itemsSnapshot }));
      const [row] = await tx.insert(customizationTemplateVersions).values({
        tenantId: context.tenantId, templateId, version: (latest?.version ?? 0) + 1,
        contentDigest, capabilityManifest: manifest,
        itemsSnapshot: body.itemsSnapshot as Record<string, unknown>[], createdBy: context.userId,
      }).returning();
      await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.templateVersionCreated,
        'customization-template', templateId, { templateVersionId: row.id, version: row.version, contentDigest });
      return row;
    });
  }

  async retireTemplate(context: TenantContext, templateId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireEnabled(tx, context);
      await this.requireTenantAdmin(tx, context);
      const [row] = await tx.update(customizationTemplates).set({
        status: 'RETIRED', updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(customizationTemplates.tenantId, context.tenantId),
        eq(customizationTemplates.id, templateId),
        eq(customizationTemplates.status, 'ACTIVE'),
      )).returning();
      if (!row) throw new NotFoundException('Active template not found');
      await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.templateRetired,
        'customization-template', templateId, { name: row.name });
      return row;
    });
  }

  // ---------- request composition ----------

  private async resolveItem(
    tx: TenantTransaction, context: TenantContext, request: RequestRow,
    input: z.infer<typeof itemInput>, position: number,
  ): Promise<{
    itemKind: ItemRow['itemKind']; customizationVersionId: string | null;
    customizationVersionNo: number | null; viewCandidateRef: Record<string, unknown> | null;
    capabilityManifestId: string | null; artifactDigest: string;
  }> {
    if (input.kind === 'CUSTOMIZATION_VERSION') {
      const [version] = await tx.select().from(appCustomizationResourceVersions).where(and(
        eq(appCustomizationResourceVersions.tenantId, context.tenantId),
        eq(appCustomizationResourceVersions.appId, request.appId),
        eq(appCustomizationResourceVersions.resourceId, input.resourceId),
        eq(appCustomizationResourceVersions.version, input.version),
      ));
      if (!version) throw new BadRequestException(`Customization version not found at position ${position}`);
      if (sha256(version.content) !== version.sha256) {
        throw new BadRequestException('Customization version hash verification failed');
      }
      return {
        itemKind: 'CUSTOMIZATION_VERSION', customizationVersionId: input.resourceId,
        customizationVersionNo: input.version, viewCandidateRef: null,
        capabilityManifestId: null, artifactDigest: version.sha256,
      };
    }
    if (input.kind === 'CUSTOM_VIEW_CANDIDATE') {
      let candidate: NormalizedViewCandidate;
      try {
        candidate = normalizeViewCandidate(input.viewCandidate);
      } catch {
        throw new BadRequestException(`Malformed custom view candidate at position ${position}`);
      }
      return {
        itemKind: 'CUSTOM_VIEW_CANDIDATE', customizationVersionId: null,
        customizationVersionNo: null,
        viewCandidateRef: {
          views: candidate.views, defaultId: candidate.defaultId, executable: candidate.executable,
        },
        capabilityManifestId: null, artifactDigest: viewCandidateDigest(candidate),
      };
    }
    const manifest = await this.manifestOf(tx, context, request.id);
    return {
      itemKind: 'CAPABILITY_MANIFEST', customizationVersionId: null,
      customizationVersionNo: null, viewCandidateRef: null,
      capabilityManifestId: manifest?.id ?? null,
      artifactDigest: manifest?.manifestDigest ?? EMPTY_MANIFEST_DIGEST,
    };
  }

  private async replaceItems(
    tx: TenantTransaction, context: TenantContext, request: RequestRow,
    inputs: z.infer<typeof itemInput>[],
  ): Promise<ItemRow[]> {
    await tx.delete(customizationRequestItems).where(and(
      eq(customizationRequestItems.tenantId, context.tenantId),
      eq(customizationRequestItems.requestId, request.id),
    ));
    const rows: ItemRow[] = [];
    for (const [position, input] of inputs.entries()) {
      const resolved = await this.resolveItem(tx, context, request, input, position);
      const [row] = await tx.insert(customizationRequestItems).values({
        tenantId: context.tenantId, requestId: request.id, position, ...resolved,
      }).returning();
      rows.push(row);
    }
    return rows;
  }

  private async setManifest(
    tx: TenantTransaction, context: TenantContext, request: RequestRow, manifest: CapabilityManifest,
  ) {
    const digest = manifestDigest(manifest);
    const [row] = await tx.insert(customizationCapabilityManifests).values({
      tenantId: context.tenantId, requestId: request.id, manifest,
      manifestDigest: digest, declaredBy: context.userId,
    }).returning();
    // A manifest item already in the composition tracks the current
    // declaration: refresh its digest binding.
    await tx.update(customizationRequestItems).set({
      capabilityManifestId: row.id, artifactDigest: digest,
    }).where(and(
      eq(customizationRequestItems.tenantId, context.tenantId),
      eq(customizationRequestItems.requestId, request.id),
      eq(customizationRequestItems.itemKind, 'CAPABILITY_MANIFEST'),
    ));
    return row;
  }

  private assertTypeConsistency(request: RequestRow, items: ItemRow[]) {
    if (items.length === 0) {
      throw new BadRequestException('A change request needs at least one candidate item');
    }
    const kinds = new Set(items.map((item) => item.itemKind));
    if (request.requestType === 'JS_CSS') {
      if (kinds.size !== 1 || !kinds.has('CUSTOMIZATION_VERSION')) {
        throw new BadRequestException('A JS_CSS request may only contain customization version items');
      }
    } else if (request.requestType === 'CUSTOM_VIEW') {
      if (kinds.size !== 1 || !kinds.has('CUSTOM_VIEW_CANDIDATE')) {
        throw new BadRequestException('A CUSTOM_VIEW request may only contain custom view candidate items');
      }
      for (const item of items) {
        const candidate = normalizeViewCandidate(item.viewCandidateRef);
        if (!candidate.executable) {
          throw new BadRequestException(
            'Ordinary view configuration is not a governance object; only views carrying executable content enter the governance flow',
          );
        }
      }
    } else if (request.requestType === 'CAPABILITY') {
      if (kinds.size !== 1 || !kinds.has('CAPABILITY_MANIFEST')) {
        throw new BadRequestException('A CAPABILITY request may only contain a capability manifest item');
      }
    }
  }

  // ---------- requests: create / read ----------

  async createRequest(context: TenantContext, appId: string, body: z.infer<typeof createRequestInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireEnabled(tx, context);
      await this.requireAppAdmin(tx, context, appId);
      const baseline = await this.computeBaseAppVersion(tx, context, appId);
      let templateVersion: typeof customizationTemplateVersions.$inferSelect | undefined;
      if (body.templateVersionId) {
        [templateVersion] = await tx.select().from(customizationTemplateVersions).where(and(
          eq(customizationTemplateVersions.tenantId, context.tenantId),
          eq(customizationTemplateVersions.id, body.templateVersionId),
        ));
        if (!templateVersion) throw new BadRequestException('Template version not found');
        const [template] = await tx.select().from(customizationTemplates).where(and(
          eq(customizationTemplates.tenantId, context.tenantId),
          eq(customizationTemplates.id, templateVersion.templateId),
        ));
        if (!template || template.status !== 'ACTIVE') {
          throw new BadRequestException('Template is retired and cannot seed new requests');
        }
      }
      const [request] = await tx.insert(customizationChangeRequests).values({
        tenantId: context.tenantId, appId, requestType: body.requestType,
        title: body.title, purpose: body.purpose, applicantId: context.userId,
        templateVersionId: body.templateVersionId ?? null, baseAppVersion: baseline,
      }).returning();
      if (templateVersion) {
        await this.setManifest(tx, context, request, templateVersion.capabilityManifest);
        const snapshotItems = templateVersion.itemsSnapshot as unknown as z.infer<typeof itemInput>[];
        await this.replaceItems(tx, context, request, snapshotItems);
      } else {
        if (body.manifest) await this.setManifest(tx, context, request, body.manifest as CapabilityManifest);
        if (body.items) await this.replaceItems(tx, context, request, body.items);
      }
      await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.requestCreated,
        'customization-change-request', request.id, {
          appId, requestType: body.requestType, templateVersionId: body.templateVersionId ?? null,
        });
      return this.requestDetail(tx, context, request);
    });
  }

  private async requestDetail(tx: TenantTransaction, context: TenantContext, request: RequestRow) {
    const items = await this.itemsOf(tx, context, request.id);
    const manifest = await this.manifestOf(tx, context, request.id);
    const decisions = await tx.select().from(customizationDecisions).where(and(
      eq(customizationDecisions.tenantId, context.tenantId),
      eq(customizationDecisions.requestId, request.id),
    )).orderBy(customizationDecisions.createdAt);
    const receipts = await tx.select().from(customizationTestReceipts).where(and(
      eq(customizationTestReceipts.tenantId, context.tenantId),
      eq(customizationTestReceipts.requestId, request.id),
    )).orderBy(customizationTestReceipts.createdAt);
    const deployments = await tx.select().from(customizationDeployments).where(and(
      eq(customizationDeployments.tenantId, context.tenantId),
      eq(customizationDeployments.requestId, request.id),
    )).orderBy(customizationDeployments.createdAt);
    const approval = decisions.find((decision) =>
      decision.kind === 'APPROVAL' && decision.decision === 'APPROVE'
      && decision.round === request.currentDecisionRound);
    return {
      ...request,
      baseAppVersion: request.baseAppVersion.toString(),
      items,
      candidateSetDigest: candidateSetDigest(items),
      manifest: manifest
        ? { id: manifest.id, manifest: manifest.manifest, manifestDigest: manifest.manifestDigest }
        : null,
      decisions: decisions.map((decision) => ({ ...decision, baseAppVersion: decision.baseAppVersion.toString() })),
      testReceipts: receipts,
      deployments,
      approvalBinding: approval ? {
        tenantId: approval.tenantId, appId: request.appId,
        customizationVersionRef: approval.bindingCustomizationVersionRef,
        artifactDigest: approval.bindingArtifactDigest,
        capabilityManifestDigest: approval.bindingCapabilityManifestDigest,
        baseAppVersion: approval.baseAppVersion.toString(),
        reviewDecisionId: approval.bindingReviewDecisionId,
        approvalDecisionId: approval.id,
        testReceiptId: approval.bindingTestReceiptId,
      } : null,
    };
  }

  async listRequests(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireEnabled(tx, context);
      await this.appExists(tx, context, appId);
      const role = await this.isGovernanceRole(tx, context);
      if (!role) await this.requireAppAdmin(tx, context, appId);
      const rows = await tx.select().from(customizationChangeRequests).where(and(
        eq(customizationChangeRequests.tenantId, context.tenantId),
        eq(customizationChangeRequests.appId, appId),
      )).orderBy(sql`${customizationChangeRequests.createdAt} DESC`);
      return rows.map((row) => ({ ...row, baseAppVersion: row.baseAppVersion.toString() }));
    });
  }

  async listTenantRequests(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireEnabled(tx, context);
      if (!await this.isGovernanceRole(tx, context)) throw new ForbiddenException('No permission');
      const rows = await tx.select().from(customizationChangeRequests).where(
        eq(customizationChangeRequests.tenantId, context.tenantId),
      ).orderBy(sql`${customizationChangeRequests.createdAt} DESC`);
      return rows.map((row) => ({ ...row, baseAppVersion: row.baseAppVersion.toString() }));
    });
  }

  async getRequest(context: TenantContext, requestId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireEnabled(tx, context);
      let request = await this.loadRequest(tx, context, requestId);
      await this.requireView(tx, context, request);
      request = await this.applyDrift(tx, context, request);
      return this.requestDetail(tx, context, request);
    });
  }

  async updateItems(context: TenantContext, requestId: string, body: z.infer<typeof itemsInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireEnabled(tx, context);
      const request = await this.loadRequest(tx, context, requestId, true);
      await this.requireApplicant(tx, context, request);
      if (request.status !== 'DRAFT' && request.status !== 'CHANGES_REQUESTED') {
        throw new ConflictException('Candidate items are frozen outside DRAFT / CHANGES_REQUESTED');
      }
      if (body.manifest) await this.setManifest(tx, context, request, body.manifest as CapabilityManifest);
      await this.replaceItems(tx, context, request, body.items);
      const [row] = await tx.update(customizationChangeRequests).set({
        updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(customizationChangeRequests.tenantId, context.tenantId),
        eq(customizationChangeRequests.id, request.id),
      )).returning();
      return this.requestDetail(tx, context, row);
    });
  }

  async updateManifest(context: TenantContext, requestId: string, manifest: CapabilityManifest) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireEnabled(tx, context);
      const request = await this.loadRequest(tx, context, requestId, true);
      await this.requireApplicant(tx, context, request);
      if (request.status !== 'DRAFT' && request.status !== 'CHANGES_REQUESTED') {
        throw new ConflictException('The capability declaration is frozen outside DRAFT / CHANGES_REQUESTED');
      }
      await this.setManifest(tx, context, request, manifest);
      return this.requestDetail(tx, context, request);
    });
  }

  // ---------- transitions ----------

  private async deniedAttempt(context: TenantContext, action: string, request: RequestRow, reason: string) {
    await writeStandaloneTenantAudit(context, action, {
      targetType: 'customization-change-request', targetId: request.id, denied: true,
      detail: { appId: request.appId, reason },
    });
  }

  async submit(context: TenantContext, requestId: string) {
    try {
      return await withTenantTransaction(context, async (tx) => {
      await this.requireEnabled(tx, context);
      const request = await this.loadRequest(tx, context, requestId, true);
      await this.requireApplicant(tx, context, request);
      if (request.status !== 'DRAFT' && request.status !== 'CHANGES_REQUESTED'
        && request.status !== 'APPROVAL_INVALIDATED') {
        throw new ConflictException(`Cannot submit from status ${request.status}`);
      }
      const items = await this.itemsOf(tx, context, request.id);
      this.assertTypeConsistency(request, items);
      // Re-verify every candidate version digest at submit time: the
      // frozen candidate is exactly the immutable versions named.
      for (const item of items) {
        if (item.itemKind !== 'CUSTOMIZATION_VERSION') continue;
        const [version] = await tx.select().from(appCustomizationResourceVersions).where(and(
          eq(appCustomizationResourceVersions.tenantId, context.tenantId),
          eq(appCustomizationResourceVersions.appId, request.appId),
          eq(appCustomizationResourceVersions.resourceId, item.customizationVersionId!),
          eq(appCustomizationResourceVersions.version, item.customizationVersionNo!),
        ));
        if (!version || sha256(version.content) !== item.artifactDigest) {
          throw new BadRequestException('Candidate version digest verification failed');
        }
      }
      if (request.templateVersionId) {
        const [templateVersion] = await tx.select({ id: customizationTemplateVersions.id })
          .from(customizationTemplateVersions).where(and(
            eq(customizationTemplateVersions.tenantId, context.tenantId),
            eq(customizationTemplateVersions.id, request.templateVersionId),
          ));
        if (!templateVersion) throw new BadRequestException('Bound template version no longer exists');
      }
      const round = request.status === 'DRAFT' ? request.currentDecisionRound : request.currentDecisionRound + 1;
      const baseline = await this.computeBaseAppVersion(tx, context, request.appId);
      const [row] = await tx.update(customizationChangeRequests).set({
        status: 'IN_REVIEW', currentDecisionRound: round, baseAppVersion: baseline,
        attentionReason: null, submittedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(customizationChangeRequests.tenantId, context.tenantId),
        eq(customizationChangeRequests.id, request.id),
      )).returning();
      await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.requestSubmitted,
        'customization-change-request', request.id, {
          appId: request.appId, round, candidateSetDigest: candidateSetDigest(items),
        });
      return this.requestDetail(tx, context, row);
      });
    } catch (error) {
      // The partial unique index (one open request per application)
      // surfaces as pg 23505; the aborted transaction cannot be
      // queried further, so the occupying request is looked up in a
      // fresh transaction (brief 7-9).
      const code = (error as { code?: string }).code
        ?? (error as { cause?: { code?: string } }).cause?.code;
      if (code !== '23505') throw error;
      const occupying = await withTenantTransaction(context, async (tx) => {
        const request = await this.loadRequest(tx, context, requestId);
        const [row] = await tx.select({ id: customizationChangeRequests.id })
          .from(customizationChangeRequests).where(and(
            eq(customizationChangeRequests.tenantId, context.tenantId),
            eq(customizationChangeRequests.appId, request.appId),
            inArrayOpenStatus(),
          ));
        return row;
      }).catch(() => undefined);
      throw new ConflictException(
        `Another open change request already exists for this application${occupying ? `: ${occupying.id}` : ''}`,
      );
    }
  }

  async withdraw(context: TenantContext, requestId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireEnabled(tx, context);
      const request = await this.loadRequest(tx, context, requestId, true);
      await this.requireApplicant(tx, context, request);
      if (FINAL_STATUSES.includes(request.status)) {
        throw new ConflictException(`Cannot withdraw a request in status ${request.status}`);
      }
      const [row] = await tx.update(customizationChangeRequests).set({
        status: 'WITHDRAWN', updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(customizationChangeRequests.tenantId, context.tenantId),
        eq(customizationChangeRequests.id, request.id),
      )).returning();
      await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.requestWithdrawn,
        'customization-change-request', request.id, { appId: request.appId, from: request.status });
      return this.requestDetail(tx, context, row);
    });
  }

  async review(context: TenantContext, requestId: string, body: z.infer<typeof reviewInput>) {
    return withTenantTransaction(context, async (tx) => {
      const settings = await this.requireEnabled(tx, context);
      const request = await this.loadRequest(tx, context, requestId, true);
      if (request.status !== 'IN_REVIEW') {
        throw new ConflictException(`Cannot review a request in status ${request.status}`);
      }
      if (context.userId === request.applicantId) {
        await this.deniedAttempt(context, GOVERNANCE_AUDIT.reviewDecided, request, 'applicant_cannot_review_own_request');
        throw new ForbiddenException('The applicant cannot review their own change request');
      }
      if (!settings.reviewerPool.includes(context.userId)) {
        await this.deniedAttempt(context, GOVERNANCE_AUDIT.reviewDecided, request, 'not_in_reviewer_pool');
        throw new ForbiddenException('Only assigned reviewers may decide reviews');
      }
      if ((body.decision === 'REQUEST_CHANGES' || body.decision === 'REJECT') && !body.comment) {
        throw new BadRequestException('A comment is required when requesting changes or rejecting');
      }
      const items = await this.itemsOf(tx, context, request.id);
      const baseline = await this.computeBaseAppVersion(tx, context, request.appId);
      const [decision] = await tx.insert(customizationDecisions).values({
        tenantId: context.tenantId, requestId: request.id, round: request.currentDecisionRound,
        kind: 'REVIEW', decision: body.decision, deciderId: context.userId,
        comment: body.comment ?? null, candidateSetDigest: candidateSetDigest(items),
        baseAppVersion: baseline,
      }).returning();
      const next: CustomizationRequestStatus = body.decision === 'PASS'
        ? 'REVIEW_PASSED' : body.decision === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'REJECTED';
      const [row] = await tx.update(customizationChangeRequests).set({
        status: next, updatedAt: sql`clock_timestamp()`,
        // A PASS binds the decision to the current baseline; freeze
        // that same baseline on the request so the test / approval
        // stages drift-check against what was actually reviewed.
        ...(body.decision === 'PASS' ? { baseAppVersion: baseline } : {}),
      }).where(and(
        eq(customizationChangeRequests.tenantId, context.tenantId),
        eq(customizationChangeRequests.id, request.id),
      )).returning();
      await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.reviewDecided,
        'customization-change-request', request.id, {
          appId: request.appId, decisionId: decision.id, decision: body.decision,
          round: request.currentDecisionRound,
        });
      return this.requestDetail(tx, context, row);
    });
  }

  async runTest(context: TenantContext, requestId: string, body: z.infer<typeof testRunInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireEnabled(tx, context);
      let request = await this.loadRequest(tx, context, requestId, true);
      await this.requireApplicant(tx, context, request);
      request = await this.applyDrift(tx, context, request);
      if (request.status !== 'REVIEW_PASSED') {
        throw new ConflictException(`Cannot run the governance test in status ${request.status}`);
      }
      const attestation = body.attestation;
      const missing = Object.entries(attestation).filter(([, value]) => value !== true).map(([key]) => key);
      if (missing.length > 0) {
        // Brief 3.5: a receipt must not be issued when any isolation
        // item is false.
        throw new BadRequestException({
          message: 'Isolation attestation is incomplete; no test receipt can be issued',
          missing,
        });
      }
      const items = await this.itemsOf(tx, context, request.id);
      const failures: string[] = [];
      for (const item of items) {
        if (item.itemKind === 'CUSTOMIZATION_VERSION') {
          const [version] = await tx.select().from(appCustomizationResourceVersions).where(and(
            eq(appCustomizationResourceVersions.tenantId, context.tenantId),
            eq(appCustomizationResourceVersions.appId, request.appId),
            eq(appCustomizationResourceVersions.resourceId, item.customizationVersionId!),
            eq(appCustomizationResourceVersions.version, item.customizationVersionNo!),
          ));
          if (!version) { failures.push(`version item at position ${item.position} no longer exists`); continue; }
          if (sha256(version.content) !== item.artifactDigest) {
            failures.push(`version item at position ${item.position} digest mismatch`);
            continue;
          }
          const problem = validateCandidateContent(version.kind as 'javascript' | 'css', version.content);
          if (problem) failures.push(`version item at position ${item.position}: ${problem}`);
        } else if (item.itemKind === 'CUSTOM_VIEW_CANDIDATE') {
          try {
            const candidate = normalizeViewCandidate(item.viewCandidateRef);
            if (viewCandidateDigest(candidate) !== item.artifactDigest) {
              failures.push(`view item at position ${item.position} digest mismatch`);
            }
          } catch {
            failures.push(`view item at position ${item.position} is malformed`);
          }
        } else {
          const manifest = await this.manifestOf(tx, context, request.id);
          const digest = manifest?.manifestDigest ?? EMPTY_MANIFEST_DIGEST;
          if (digest !== item.artifactDigest) {
            failures.push(`manifest item at position ${item.position} digest mismatch`);
          }
        }
      }
      const candidateDigest = candidateSetDigest(items);
      const configDigest = await this.computeConfigDigest(tx, context, request.appId, candidateDigest);
      const result = failures.length === 0 ? 'PASSED' : 'FAILED';
      const [receipt] = await tx.insert(customizationTestReceipts).values({
        tenantId: context.tenantId, requestId: request.id, round: request.currentDecisionRound,
        candidateSetDigest: candidateDigest, configDigest,
        isolationAttestation: {
          ...attestation, contentMatchesCandidate: true, attestedBy: context.userId,
        } satisfies IsolationAttestation,
        result, executedBy: context.userId,
        detail: body.detail ?? (failures.length ? failures.join('; ') : null),
      }).returning();
      let row = request;
      if (result === 'PASSED') {
        [row] = await tx.update(customizationChangeRequests).set({
          status: 'TEST_PASSED', updatedAt: sql`clock_timestamp()`,
        }).where(and(
          eq(customizationChangeRequests.tenantId, context.tenantId),
          eq(customizationChangeRequests.id, request.id),
        )).returning();
      }
      await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.testReceiptIssued,
        'customization-change-request', request.id, {
          appId: request.appId, receiptId: receipt.id, result,
          round: request.currentDecisionRound, candidateSetDigest: candidateDigest,
        });
      return { ...(await this.requestDetail(tx, context, row)), receipt };
    });
  }

  private async validReceipt(
    tx: TenantTransaction, context: TenantContext, request: RequestRow,
  ) {
    const items = await this.itemsOf(tx, context, request.id);
    const candidateDigest = candidateSetDigest(items);
    const [receipt] = await tx.select().from(customizationTestReceipts).where(and(
      eq(customizationTestReceipts.tenantId, context.tenantId),
      eq(customizationTestReceipts.requestId, request.id),
      eq(customizationTestReceipts.round, request.currentDecisionRound),
      eq(customizationTestReceipts.result, 'PASSED'),
    )).orderBy(sql`${customizationTestReceipts.createdAt} DESC`).limit(1);
    if (!receipt) return { receipt: undefined, candidateDigest, valid: false, reason: 'no_passing_receipt' as const };
    if (receipt.candidateSetDigest !== candidateDigest) {
      return { receipt, candidateDigest, valid: false, reason: 'candidate_changed_since_test' as const };
    }
    const configDigest = await this.computeConfigDigest(tx, context, request.appId, candidateDigest);
    if (receipt.configDigest !== configDigest) {
      return { receipt, candidateDigest, valid: false, reason: 'config_changed_since_test' as const };
    }
    const attestation = receipt.isolationAttestation;
    const attestationOk = attestation.noProductionRecords && attestation.noProductionSecrets
      && attestation.notificationsBlocked && attestation.webhooksBlockedOrTestTargets
      && attestation.permissionsIsolatedOnly && attestation.contentMatchesCandidate
      && attestation.deploymentIsSeparateAction;
    if (!attestationOk) return { receipt, candidateDigest, valid: false, reason: 'attestation_incomplete' as const };
    return { receipt, candidateDigest, valid: true, reason: 'ok' as const };
  }

  async approve(context: TenantContext, requestId: string, body: z.infer<typeof approvalInput>) {
    return withTenantTransaction(context, async (tx) => {
      const settings = await this.requireEnabled(tx, context);
      let request = await this.loadRequest(tx, context, requestId, true);
      request = await this.applyDrift(tx, context, request);
      if (request.status !== 'TEST_PASSED') {
        throw new ConflictException(`Cannot approve a request in status ${request.status}`);
      }
      if (context.userId === request.applicantId) {
        await this.deniedAttempt(context, GOVERNANCE_AUDIT.approvalDecided, request, 'applicant_cannot_approve_own_request');
        throw new ForbiddenException('The applicant cannot approve their own change request');
      }
      if (!settings.approverPool.includes(context.userId)) {
        await this.deniedAttempt(context, GOVERNANCE_AUDIT.approvalDecided, request, 'not_in_approver_pool');
        throw new ForbiddenException('Only assigned approvers may decide approvals');
      }
      const [review] = await tx.select().from(customizationDecisions).where(and(
        eq(customizationDecisions.tenantId, context.tenantId),
        eq(customizationDecisions.requestId, request.id),
        eq(customizationDecisions.round, request.currentDecisionRound),
        eq(customizationDecisions.kind, 'REVIEW'),
        eq(customizationDecisions.decision, 'PASS'),
      ));
      if (!review) throw new ConflictException('No passing review decision exists for this round');
      if (settings.mode === 'STANDARD' && context.userId === review.deciderId) {
        await this.deniedAttempt(context, GOVERNANCE_AUDIT.approvalDecided, request, 'reviewer_cannot_approve_in_standard_mode');
        throw new ForbiddenException('In STANDARD mode the approver must differ from the reviewer');
      }
      if ((body.decision === 'REQUEST_CHANGES' || body.decision === 'REJECT') && !body.comment) {
        throw new BadRequestException('A comment is required when requesting changes or rejecting');
      }
      const { receipt, candidateDigest, valid, reason } = await this.validReceipt(tx, context, request);
      if (body.decision === 'APPROVE' && (!receipt || !valid)) {
        throw new ConflictException(`No valid test receipt for the current candidate (${reason})`);
      }
      const items = await this.itemsOf(tx, context, request.id);
      const baseline = await this.computeBaseAppVersion(tx, context, request.appId);
      const manifestItem = items.find((item) => item.itemKind === 'CAPABILITY_MANIFEST');
      const binding = body.decision === 'APPROVE' ? {
        bindingCustomizationVersionRef: items.length === 1 && items[0].itemKind === 'CUSTOMIZATION_VERSION'
          ? `${items[0].customizationVersionId}:${items[0].customizationVersionNo}`
          : candidateDigest,
        bindingArtifactDigest: items.length === 1 ? items[0].artifactDigest : candidateDigest,
        bindingCapabilityManifestDigest: manifestItem?.artifactDigest ?? EMPTY_MANIFEST_DIGEST,
        bindingReviewDecisionId: review.id,
        bindingTestReceiptId: receipt!.id,
      } : {
        bindingCustomizationVersionRef: null, bindingArtifactDigest: null,
        bindingCapabilityManifestDigest: null, bindingReviewDecisionId: null,
        bindingTestReceiptId: null,
      };
      const [decision] = await tx.insert(customizationDecisions).values({
        tenantId: context.tenantId, requestId: request.id, round: request.currentDecisionRound,
        kind: 'APPROVAL', decision: body.decision, deciderId: context.userId,
        comment: body.comment ?? null, candidateSetDigest: candidateDigest,
        baseAppVersion: baseline, ...binding,
      }).returning();
      const next: CustomizationRequestStatus = body.decision === 'APPROVE'
        ? 'APPROVED' : body.decision === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'REJECTED';
      const [row] = await tx.update(customizationChangeRequests).set({
        status: next, updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(customizationChangeRequests.tenantId, context.tenantId),
        eq(customizationChangeRequests.id, request.id),
      )).returning();
      await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.approvalDecided,
        'customization-change-request', request.id, {
          appId: request.appId, decisionId: decision.id, decision: body.decision,
          round: request.currentDecisionRound,
        });
      return this.requestDetail(tx, context, row);
    });
  }

  // ---------- deployment ----------

  async deploy(context: TenantContext, requestId: string) {
    let approvalId: string | undefined;
    try {
      return await withTenantTransaction(context, async (tx) => {
        await this.requireEnabled(tx, context);
        let request = await this.loadRequest(tx, context, requestId, true);
        await this.requireApplicant(tx, context, request);
        request = await this.applyDrift(tx, context, request);
        if (request.status !== 'APPROVED') {
          throw new ConflictException(`Cannot deploy a request in status ${request.status}`);
        }
        const [approval] = await tx.select().from(customizationDecisions).where(and(
          eq(customizationDecisions.tenantId, context.tenantId),
          eq(customizationDecisions.requestId, request.id),
          eq(customizationDecisions.kind, 'APPROVAL'),
          eq(customizationDecisions.decision, 'APPROVE'),
          eq(customizationDecisions.round, request.currentDecisionRound),
        ));
        if (!approval) throw new ConflictException('No approval decision exists for this round');
        approvalId = approval.id;
        const items = await this.itemsOf(tx, context, request.id);
        const candidateDigest = candidateSetDigest(items);
        const baseline = await this.computeBaseAppVersion(tx, context, request.appId);
        const expectedArtifact = items.length === 1 ? items[0].artifactDigest : candidateDigest;
        const manifestItem = items.find((item) => item.itemKind === 'CAPABILITY_MANIFEST');
        const expectedManifest = manifestItem?.artifactDigest ?? EMPTY_MANIFEST_DIGEST;
        const [receipt] = approval.bindingTestReceiptId
          ? await tx.select().from(customizationTestReceipts).where(and(
            eq(customizationTestReceipts.tenantId, context.tenantId),
            eq(customizationTestReceipts.id, approval.bindingTestReceiptId),
          ))
          : [];
        const configDigest = receipt
          ? await this.computeConfigDigest(tx, context, request.appId, candidateDigest)
          : null;
        const revalidation = {
          approvalValid: true,
          candidateMatches: approval.candidateSetDigest === candidateDigest,
          artifactMatches: approval.bindingArtifactDigest === expectedArtifact,
          manifestMatches: approval.bindingCapabilityManifestDigest === expectedManifest,
          baselineMatches: approval.baseAppVersion === baseline,
          receiptValid: Boolean(receipt) && receipt!.candidateSetDigest === candidateDigest,
          configMatches: Boolean(receipt) && receipt!.configDigest === configDigest,
        };
        if (!Object.values(revalidation).every(Boolean)) {
          // Brief 7-5: revalidation failure is recorded in the audit
          // trail (no deployment row); when the cause is an
          // invalidation event the approval is invalidated (T11).
          // The call returns the invalidated request together with
          // the per-item revalidation report instead of throwing:
          // throwing here would roll the T11 transition back.
          await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.deploymentFailed,
            'customization-change-request', request.id, {
              appId: request.appId, approvalDecisionId: approval.id, revalidation,
              stage: 'revalidation',
            });
          const [row] = await tx.update(customizationChangeRequests).set({
            status: 'APPROVAL_INVALIDATED', updatedAt: sql`clock_timestamp()`,
            attentionReason: 'Deployment revalidation failed: the approved binding no longer matches the current candidate or baseline.',
          }).where(and(
            eq(customizationChangeRequests.tenantId, context.tenantId),
            eq(customizationChangeRequests.id, request.id),
          )).returning();
          await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.approvalInvalidated,
            'customization-change-request', request.id, {
              appId: request.appId, approvalDecisionId: approval.id, via: 'deploy_revalidation',
            });
          return { ...(await this.requestDetail(tx, context, row)), revalidation };
        }
        // Apply the approved candidate atomically (brief 7-12): any
        // throw rolls the whole transaction back, leaving the request
        // APPROVED and the live surface untouched.
        for (const item of items) {
          if (item.itemKind === 'CUSTOMIZATION_VERSION') {
            const [version] = await tx.select().from(appCustomizationResourceVersions).where(and(
              eq(appCustomizationResourceVersions.tenantId, context.tenantId),
              eq(appCustomizationResourceVersions.appId, request.appId),
              eq(appCustomizationResourceVersions.resourceId, item.customizationVersionId!),
              eq(appCustomizationResourceVersions.version, item.customizationVersionNo!),
            ));
            if (!version || sha256(version.content) !== item.artifactDigest) {
              throw new Error(`Candidate version at position ${item.position} failed digest verification during deployment`);
            }
            const [live] = await tx.select().from(appCustomizationResources).where(and(
              eq(appCustomizationResources.tenantId, context.tenantId),
              eq(appCustomizationResources.appId, request.appId),
              eq(appCustomizationResources.id, item.customizationVersionId!),
              isNull(appCustomizationResources.deletedAt),
            )).for('update');
            if (!live) {
              throw new Error(`Live customization resource at position ${item.position} no longer exists`);
            }
            const nextVersion = live.version + 1;
            await tx.update(appCustomizationResources).set({
              kind: version.kind, mimeType: version.mimeType, content: version.content,
              sha256: version.sha256, version: nextVersion, sortOrder: item.position,
              enabled: true, updatedBy: context.userId, updatedAt: sql`clock_timestamp()`,
            }).where(and(
              eq(appCustomizationResources.tenantId, context.tenantId),
              eq(appCustomizationResources.appId, request.appId),
              eq(appCustomizationResources.id, live.id),
            ));
            await tx.insert(appCustomizationResourceVersions).values({
              tenantId: context.tenantId, appId: request.appId, resourceId: live.id,
              version: nextVersion, kind: version.kind, mimeType: version.mimeType,
              content: version.content, sha256: version.sha256, createdBy: context.userId,
            });
          } else if (item.itemKind === 'CUSTOM_VIEW_CANDIDATE') {
            const candidate = normalizeViewCandidate(item.viewCandidateRef);
            const app = await this.appExists(tx, context, request.appId);
            const snapshot = await this.schema.getVersion(tx, context, request.appId, app.publishedSchemaVersion);
            const current = snapshot.viewConfiguration as unknown as {
              views: Record<string, unknown>[]; defaultId: string | null;
            };
            const merged = new Map(current.views.map((view) => [String(view.id), view]));
            for (const view of candidate.views) merged.set(String(view.id), view);
            const viewConfiguration = {
              views: [...merged.values()],
              defaultId: candidate.defaultId ?? current.defaultId,
            };
            await tx.update(appVersions).set({
              viewConfiguration: viewConfiguration as unknown as typeof snapshot.viewConfiguration,
            }).where(and(
              eq(appVersions.tenantId, context.tenantId),
              eq(appVersions.appId, request.appId),
              eq(appVersions.version, app.publishedSchemaVersion),
            ));
          }
          // CAPABILITY_MANIFEST items are declarations: deployment
          // records them in the binding snapshot; there is no live
          // surface to mutate.
        }
        const bindingSnapshot = {
          tenantId: context.tenantId, appId: request.appId,
          customizationVersionRef: approval.bindingCustomizationVersionRef,
          artifactDigest: approval.bindingArtifactDigest,
          capabilityManifestDigest: approval.bindingCapabilityManifestDigest,
          baseAppVersion: approval.baseAppVersion.toString(),
          reviewDecisionId: approval.bindingReviewDecisionId,
          approvalDecisionId: approval.id,
          testReceiptId: approval.bindingTestReceiptId,
          candidateSetDigest: candidateDigest,
        };
        const [deployment] = await tx.insert(customizationDeployments).values({
          tenantId: context.tenantId, requestId: request.id, approvalDecisionId: approval.id,
          bindingSnapshot, revalidationResult: revalidation,
          deployedBy: context.userId, outcome: 'SUCCEEDED',
        }).returning();
        const [row] = await tx.update(customizationChangeRequests).set({
          status: 'DEPLOYED', attentionReason: null, updatedAt: sql`clock_timestamp()`,
        }).where(and(
          eq(customizationChangeRequests.tenantId, context.tenantId),
          eq(customizationChangeRequests.id, request.id),
        )).returning();
        await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.deploymentExecuted,
          'customization-change-request', request.id, {
            appId: request.appId, deploymentId: deployment.id, approvalDecisionId: approval.id,
          });
        return { ...(await this.requestDetail(tx, context, row)), deployment };
      });
    } catch (error) {
      if (error instanceof ConflictException || error instanceof ForbiddenException
        || error instanceof NotFoundException || error instanceof BadRequestException) {
        throw error;
      }
      // Execution failure after revalidation passed: the apply
      // transaction rolled back; record the FAILED deployment in a
      // fresh transaction (brief 3.6 / 7-12).
      const reason = error instanceof Error ? error.message : String(error);
      if (approvalId) {
        await withTenantTransaction(context, async (tx) => {
          const request = await this.loadRequest(tx, context, requestId);
          await tx.insert(customizationDeployments).values({
            tenantId: context.tenantId, requestId, approvalDecisionId: approvalId!,
            bindingSnapshot: { stage: 'execution' }, revalidationResult: { stage: 'execution' },
            deployedBy: context.userId, outcome: 'FAILED', failureReason: reason,
          });
          await writeTenantAudit(tx, context, GOVERNANCE_AUDIT.deploymentFailed,
            'customization-change-request', requestId, {
              appId: request.appId, approvalDecisionId: approvalId, stage: 'execution', reason,
            });
        }).catch(() => undefined);
      }
      throw new ConflictException(`Deployment failed and was rolled back: ${reason}`);
    }
  }
}

function inArrayOpenStatus() {
  return sql`${customizationChangeRequests.status} IN ('IN_REVIEW','CHANGES_REQUESTED','REVIEW_PASSED','TEST_PASSED','APPROVED')`;
}

// ---------- controllers ----------

@ApiTags('customization-governance')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant/customization-governance')
export class CustomizationGovernanceTenantController {
  constructor(private readonly service: CustomizationGovernanceService) {}

  @Get('status')
  status(@AuthenticatedTenant() context: TenantContext) {
    return this.service.status(context);
  }

  @Get('settings')
  getSettings(@AuthenticatedTenant() context: TenantContext) {
    return this.service.getSettings(context);
  }

  @Put('settings')
  updateSettings(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.service.updateSettings(context, parseInput(settingsInput, body));
  }

  @Get('exemptions')
  listExemptions(@AuthenticatedTenant() context: TenantContext) {
    return this.service.listExemptions(context);
  }

  @Post('exemptions')
  grantExemption(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.service.grantExemption(context, parseInput(exemptionInput, body));
  }

  @Delete('exemptions/:appId')
  revokeExemption(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.service.revokeExemption(context, parseInput(identifier, appId));
  }

  @Get('requests')
  listTenantRequests(@AuthenticatedTenant() context: TenantContext) {
    return this.service.listTenantRequests(context);
  }

  @Get('templates')
  listTemplates(@AuthenticatedTenant() context: TenantContext) {
    return this.service.listTemplates(context);
  }

  @Post('templates')
  createTemplate(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.service.createTemplate(context, parseInput(templateInput, body));
  }

  @Post('templates/:templateId/versions')
  addTemplateVersion(
    @AuthenticatedTenant() context: TenantContext,
    @Param('templateId') templateId: string, @Body() body: unknown,
  ) {
    return this.service.addTemplateVersion(
      context, parseInput(identifier, templateId), parseInput(templateVersionInput, body),
    );
  }

  @Post('templates/:templateId/retire')
  retireTemplate(@AuthenticatedTenant() context: TenantContext, @Param('templateId') templateId: string) {
    return this.service.retireTemplate(context, parseInput(identifier, templateId));
  }
}

@ApiTags('customization-governance')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('apps')
export class CustomizationGovernanceAppController {
  constructor(private readonly service: CustomizationGovernanceService) {}

  @Post(':appId/customization/governance/requests')
  create(
    @AuthenticatedTenant() context: TenantContext,
    @Param('appId') appId: string, @Body() body: unknown,
  ) {
    return this.service.createRequest(
      context, parseInput(identifier, appId), parseInput(createRequestInput, body),
    );
  }

  @Get(':appId/customization/governance/requests')
  list(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.service.listRequests(context, parseInput(identifier, appId));
  }

  @Get(':appId/customization/governance/requests/:requestId')
  async get(
    @AuthenticatedTenant() context: TenantContext,
    @Param('appId') appId: string, @Param('requestId') requestId: string,
  ) {
    await this.service.assertRequestApp(context, parseInput(identifier, appId), parseInput(identifier, requestId));
    parseInput(identifier, appId);
    return this.service.getRequest(context, parseInput(identifier, requestId));
  }

  @Put(':appId/customization/governance/requests/:requestId/items')
  async updateItems(
    @AuthenticatedTenant() context: TenantContext,
    @Param('appId') appId: string, @Param('requestId') requestId: string, @Body() body: unknown,
  ) {
    await this.service.assertRequestApp(context, parseInput(identifier, appId), parseInput(identifier, requestId));
    parseInput(identifier, appId);
    return this.service.updateItems(context, parseInput(identifier, requestId), parseInput(itemsInput, body));
  }

  @Put(':appId/customization/governance/requests/:requestId/manifest')
  async updateManifest(
    @AuthenticatedTenant() context: TenantContext,
    @Param('appId') appId: string, @Param('requestId') requestId: string, @Body() body: unknown,
  ) {
    await this.service.assertRequestApp(context, parseInput(identifier, appId), parseInput(identifier, requestId));
    parseInput(identifier, appId);
    return this.service.updateManifest(
      context, parseInput(identifier, requestId), parseInput(manifestInput, body) as CapabilityManifest,
    );
  }

  @Post(':appId/customization/governance/requests/:requestId/submit')
  async submit(
    @AuthenticatedTenant() context: TenantContext,
    @Param('appId') appId: string, @Param('requestId') requestId: string,
  ) {
    await this.service.assertRequestApp(context, parseInput(identifier, appId), parseInput(identifier, requestId));
    parseInput(identifier, appId);
    return this.service.submit(context, parseInput(identifier, requestId));
  }

  @Post(':appId/customization/governance/requests/:requestId/withdraw')
  async withdraw(
    @AuthenticatedTenant() context: TenantContext,
    @Param('appId') appId: string, @Param('requestId') requestId: string,
  ) {
    await this.service.assertRequestApp(context, parseInput(identifier, appId), parseInput(identifier, requestId));
    parseInput(identifier, appId);
    return this.service.withdraw(context, parseInput(identifier, requestId));
  }

  @Post(':appId/customization/governance/requests/:requestId/review')
  async review(
    @AuthenticatedTenant() context: TenantContext,
    @Param('appId') appId: string, @Param('requestId') requestId: string, @Body() body: unknown,
  ) {
    await this.service.assertRequestApp(context, parseInput(identifier, appId), parseInput(identifier, requestId));
    parseInput(identifier, appId);
    return this.service.review(context, parseInput(identifier, requestId), parseInput(reviewInput, body));
  }

  @Post(':appId/customization/governance/requests/:requestId/test-runs')
  async runTest(
    @AuthenticatedTenant() context: TenantContext,
    @Param('appId') appId: string, @Param('requestId') requestId: string, @Body() body: unknown,
  ) {
    await this.service.assertRequestApp(context, parseInput(identifier, appId), parseInput(identifier, requestId));
    parseInput(identifier, appId);
    return this.service.runTest(context, parseInput(identifier, requestId), parseInput(testRunInput, body));
  }

  @Post(':appId/customization/governance/requests/:requestId/approval')
  async approve(
    @AuthenticatedTenant() context: TenantContext,
    @Param('appId') appId: string, @Param('requestId') requestId: string, @Body() body: unknown,
  ) {
    await this.service.assertRequestApp(context, parseInput(identifier, appId), parseInput(identifier, requestId));
    parseInput(identifier, appId);
    return this.service.approve(context, parseInput(identifier, requestId), parseInput(approvalInput, body));
  }

  @Post(':appId/customization/governance/requests/:requestId/deploy')
  async deploy(
    @AuthenticatedTenant() context: TenantContext,
    @Param('appId') appId: string, @Param('requestId') requestId: string,
  ) {
    await this.service.assertRequestApp(context, parseInput(identifier, appId), parseInput(identifier, requestId));
    parseInput(identifier, appId);
    return this.service.deploy(context, parseInput(identifier, requestId));
  }
}
