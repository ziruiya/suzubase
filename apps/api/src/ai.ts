// BATCH3-A: AI foundation -- gateway, X-AI6 management plane and the
// shared incremental proposal framework (BATCH3-DECISIONS-20261212
// U3-01/U3-02/U3-06; master rulings K-1..K-5).
//
// Gateway (U3-01): provider-agnostic, dual channel. BYOK first (tenant
// keys in ai_provider_keys, gcm1 credential ciphertext, API returns
// keySet only) with the platform default channel as the configurable
// alternative; the platform channel only ever points at
// subscription-pool / free-tier endpoints from the environment and is
// TRIAL grade (free tiers may train on inputs -- the management plane
// says so where it is enabled). Degradation is per feature and honest:
// a failed call surfaces its category, never a fabricated result.
// Every call writes a metering row (ai_usage_events) and an audit
// event whose detail carries metadata only -- never prompt or reply
// bodies (U3-01 (3)).
//
// Management plane (X-AI6): tenant administrators only. Master switch
// (default OFF) + per-feature switch + per-feature user/group
// restriction for every feature + metering surface. No credit or
// purchase surface exists (U3-06).
//
// Proposal framework (U3-02): one proposal object for app-structure
// (C7) and process-config (X-AI4); items are add / modify / unchanged
// (shown, never landed); landing writes only DRAFTS through the
// existing lifecycles (AppSchemaService draft fields, workflow draft
// save) and never publishes.
import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, HttpException,
  Injectable, NotFoundException, Param, Post, Put, Query, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  aiFeatureSettings, aiProposals, aiProviderKeys, aiUsageDaily, aiUsageEvents, and, apps,
  eq, groupMembers, inArray, maintenanceTenants, sql, tenantAiSettings, tenantMembers,
  tenants, withTenantTransaction, type AiFeatureId, type AiProposalItem, type TenantContext,
  type TenantTransaction,
} from '@suzubase/db';
import { z } from 'zod';
import { AppSchemaService, appHttp } from './app-schema';
import { decryptWebhookSecret, encryptWebhookSecret } from './automation-webhook';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { writeTenantAudit } from './tenant-audit';
import { identifier, parseInput, postgresErrorCode } from './validation';
import { WorkflowDefinitionService, workflowHttp } from './workflow-definitions';
import {
  callAiProvider, checkAiEndpointUrl, platformConfiguredProviders, platformMonthlyCap,
  platformProviderConfig, type AiFailureCategory, type PlatformProviderName,
} from './ai-providers';

export const AI_FEATURES: { id: AiFeatureId; appBound: boolean }[] = [
  { id: 'app-creation', appBound: true },
  { id: 'record-search', appBound: true },
  { id: 'record-analysis', appBound: true },
  { id: 'thread-summary', appBound: false },
  { id: 'process-settings', appBound: true },
  { id: 'app-review', appBound: true },
  { id: 'app-finder', appBound: false },
];
const featureIds = AI_FEATURES.map(({ id }) => id) as [AiFeatureId, ...AiFeatureId[]];
const featureIdInput = z.enum(featureIds);

// U3-01 (1): factory model routing for the platform default channel.
// Long-context retrieval / summary -> Gemini Flash; structured
// proposals -> Groq gpt-oss-120b; OpenRouter :free is only the quota
// overflow fallback, never a default.
const PLATFORM_FEATURE_ROUTES: Record<AiFeatureId, { provider: PlatformProviderName; model: string }> = {
  'app-creation': { provider: 'groq', model: 'openai/gpt-oss-120b' },
  'record-search': { provider: 'gemini', model: 'gemini-2.5-flash' },
  'record-analysis': { provider: 'groq', model: 'openai/gpt-oss-120b' },
  'thread-summary': { provider: 'gemini', model: 'gemini-2.5-flash' },
  'process-settings': { provider: 'groq', model: 'openai/gpt-oss-120b' },
  'app-review': { provider: 'groq', model: 'openai/gpt-oss-120b' },
  'app-finder': { provider: 'gemini', model: 'gemini-2.5-flash' },
};
// Verified live 2026-12-12: openai/gpt-oss-120b:free does not exist
// on OpenRouter (404); meta/muse-ember-1.1:free answered with cost 0.
// Free-model availability churns, hence the environment override.
const OPENROUTER_FALLBACK_MODEL = process.env.SUZUBASE_AI_OPENROUTER_FALLBACK_MODEL ?? 'meta/muse-ember-1.1:free';

const label = z.string().trim().min(1).max(120).refine((value) => !/[\x00-\x1f\x7f\p{Surrogate}]/u.test(value));
const modelName = z.string().trim().min(1).max(200).refine((value) => !/[\x00-\x1f\x7f\p{Surrogate}]/u.test(value));

const settingsInput = z.strictObject({
  masterEnabled: z.boolean().optional(),
  channelPreference: z.enum(['byok-first', 'platform-first']).optional(),
  // null clears the tenant BYOK cap (back to record-only).
  byokMonthlyCap: z.number().int().min(1).max(1_000_000).nullable().optional(),
});
const featureInput = z.strictObject({
  enabled: z.boolean().optional(),
  restrictionMode: z.enum(['all', 'selected']).optional(),
  allowedUserIds: z.array(identifier).max(500).optional(),
  allowedGroupIds: z.array(identifier).max(200).optional(),
  appScopeMode: z.enum(['all', 'selected']).optional(),
  appScopeIds: z.array(identifier).max(500).optional(),
  keyId: identifier.nullable().optional(),
  modelOverride: modelName.nullable().optional(),
});
const cred = z.string().trim().min(1).max(500);
const keyCreateInput = z.strictObject({
  label,
  providerKind: z.enum(['openai-compatible', 'anthropic', 'gemini']),
  baseUrl: z.string().trim().max(500).nullable().optional(),
  apiKey: cred,
});
const usageQuery = z.strictObject({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
});
const invokeInput = z.strictObject({
  feature: featureIdInput,
  messages: z.array(z.strictObject({
    role: z.enum(['system', 'user', 'assistant']),
    content: z.string().min(1).max(100_000),
  })).min(1).max(64),
  targetAppIds: z.array(identifier).max(100).optional(),
  targetRecordCount: z.number().int().min(0).max(1_000_000).optional(),
  model: modelName.optional(),
});
const proposalItemInput = z.strictObject({
  id: z.string().trim().min(1).max(64),
  change: z.enum(['add', 'modify', 'unchanged']),
  title: z.string().trim().min(1).max(300),
  rationale: z.strictObject({
    text: z.string().trim().min(1).max(2000),
    refs: z.array(z.strictObject({
      label: z.string().trim().min(1).max(300),
      appId: identifier.optional(),
      recordId: identifier.optional(),
      fieldCode: z.string().trim().min(1).max(100).optional(),
      source: z.string().trim().min(1).max(300).optional(),
    })).max(20),
  }),
  sourceRef: z.string().trim().min(1).max(300).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});
const proposalCreateInput = z.strictObject({
  kind: z.enum(['app-structure', 'process-config']),
  feature: featureIdInput,
  targetAppId: identifier,
  title: z.string().trim().min(1).max(300),
  items: z.array(proposalItemInput).min(1).max(200),
});
const proposalDecideInput = z.strictObject({
  adoptItemIds: z.array(z.string().trim().min(1).max(64)).min(1).max(200),
});

const keyView = z.object({
  id: identifier, label: z.string(), providerKind: z.enum(['openai-compatible', 'anthropic', 'gemini']),
  baseUrl: z.string().nullable(), keySet: z.literal(true),
  createdAt: z.string(), updatedAt: z.string(),
});
const featureView = z.object({
  feature: featureIdInput, enabled: z.boolean(),
  restrictionMode: z.enum(['all', 'selected']),
  allowedUserIds: z.array(identifier), allowedGroupIds: z.array(identifier),
  appScopeMode: z.enum(['all', 'selected']), appScopeIds: z.array(identifier),
  keyId: identifier.nullable(), modelOverride: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
const settingsReply = z.object({
  masterEnabled: z.boolean(),
  channelPreference: z.enum(['byok-first', 'platform-first']),
  byokMonthlyCap: z.number().int().nullable(),
  platform: z.object({
    monthlyCap: z.number().int(), trial: z.literal(true),
    providers: z.array(z.object({ provider: z.enum(['groq', 'gemini', 'openrouter']), configured: z.boolean() })),
  }),
  features: z.array(featureView),
  keys: z.array(keyView),
});
const usageReply = z.object({
  from: z.string(), to: z.string(),
  totals: z.object({ calls: z.number(), failures: z.number(), inputTokens: z.number(), outputTokens: z.number() }),
  byFeature: z.array(z.object({ feature: z.string(), calls: z.number(), failures: z.number(), inputTokens: z.number(), outputTokens: z.number() })),
  byUser: z.array(z.object({ userId: identifier, calls: z.number(), failures: z.number(), inputTokens: z.number(), outputTokens: z.number() })),
  daily: z.array(z.object({ day: z.string(), calls: z.number(), failures: z.number(), inputTokens: z.number(), outputTokens: z.number() })),
});
const invokeReply = z.object({
  text: z.string(), channel: z.enum(['byok', 'platform']),
  provider: z.string(), model: z.string(),
  usage: z.object({ inputTokens: z.number().int().nullable(), outputTokens: z.number().int().nullable() }),
});
const proposalView = z.object({
  id: identifier, kind: z.enum(['app-structure', 'process-config']), feature: featureIdInput,
  targetAppId: identifier, title: z.string(),
  status: z.enum(['draft', 'partially_landed', 'landed', 'discarded']),
  items: z.array(z.object({
    id: z.string(), change: z.enum(['add', 'modify', 'unchanged']), title: z.string(),
    rationale: z.object({ text: z.string(), refs: z.array(z.object({
      label: z.string(), appId: identifier.optional(), recordId: identifier.optional(),
      fieldCode: z.string().optional(), source: z.string().optional(),
    })) }),
    sourceRef: z.string().optional(),
    landed: z.boolean().optional(), landedRef: z.string().optional(),
  }).passthrough()),
  createdBy: identifier, decidedBy: identifier.nullable(), decidedAt: z.string().nullable(),
  landingNote: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(),
});

export const aiHttp = {
  settingsInput, featureInput, keyCreateInput, usageQuery, invokeInput,
  proposalCreateInput, proposalDecideInput,
  settingsReply, usageReply, invokeReply,
  featureReply: z.object({ feature: featureView }),
  keyReply: z.object({ key: keyView }),
  deletedReply: z.object({ deleted: z.literal(true) }),
  proposalReply: z.object({ proposal: proposalView }),
  proposalsReply: z.object({ proposals: z.array(proposalView) }),
};

type SettingsRow = typeof tenantAiSettings.$inferSelect;
type FeatureRow = typeof aiFeatureSettings.$inferSelect;
type KeyRow = typeof aiProviderKeys.$inferSelect;
type ProposalRow = typeof aiProposals.$inferSelect;

function keyViewOf(row: KeyRow) {
  return {
    id: row.id, label: row.label, providerKind: row.providerKind, baseUrl: row.baseUrl,
    keySet: true as const, createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

function featureViewOf(feature: AiFeatureId, row: FeatureRow | undefined) {
  return {
    feature, enabled: row?.enabled ?? false,
    restrictionMode: row?.restrictionMode ?? 'all',
    allowedUserIds: row?.allowedUserIds ?? [], allowedGroupIds: row?.allowedGroupIds ?? [],
    appScopeMode: row?.appScopeMode ?? 'all', appScopeIds: row?.appScopeIds ?? [],
    keyId: row?.keyId ?? null, modelOverride: row?.modelOverride ?? null,
    updatedAt: row?.updatedAt ?? null,
  };
}

function proposalViewOf(row: ProposalRow) {
  return {
    id: row.id, kind: row.kind, feature: row.featureId, targetAppId: row.targetAppId,
    title: row.title, status: row.status, items: row.items,
    createdBy: row.createdBy, decidedBy: row.decidedBy, decidedAt: row.decidedAt,
    landingNote: row.landingNote, createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

export class AiUnavailable extends HttpException {
  constructor(category: AiFailureCategory, message: string) {
    super({ code: 'AI_UNAVAILABLE', category, message },
      category === 'restricted' ? 403 : 503);
    this.category = category;
  }
  readonly category: AiFailureCategory;
}

async function memberOf(tx: TenantTransaction, context: TenantContext) {
  const [member] = await tx.select().from(tenantMembers).where(and(
    eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
  ));
  return member;
}

// Shared feature gate (U3-01 (4)): master switch, per-feature switch
// and the per-feature user/group restriction. Guests and disabled
// members never reach an AI surface.
export async function assertAiFeatureAccess(
  tx: TenantTransaction, context: TenantContext, feature: AiFeatureId,
): Promise<{ settings: SettingsRow | undefined; feature: FeatureRow | undefined }> {
  const member = await memberOf(tx, context);
  if (!member || member.disabledAt || context.principalKind === 'guest' || context.principalKind === 'sample-guest') {
    throw new AiUnavailable('restricted', 'AI features are not available to this user');
  }
  const [settings] = await tx.select().from(tenantAiSettings)
    .where(eq(tenantAiSettings.tenantId, context.tenantId));
  if (!settings?.masterEnabled) {
    throw new AiUnavailable('disabled', 'AI is not enabled for this tenant');
  }
  const [row] = await tx.select().from(aiFeatureSettings).where(and(
    eq(aiFeatureSettings.tenantId, context.tenantId), eq(aiFeatureSettings.featureId, feature),
  ));
  if (!row?.enabled) {
    throw new AiUnavailable('disabled', `AI feature ${feature} is not enabled`);
  }
  if (row.restrictionMode === 'selected') {
    const allowed = row.allowedUserIds.includes(context.userId);
    let groupAllowed = false;
    if (!allowed && row.allowedGroupIds.length) {
      const memberships = await tx.select({ groupId: groupMembers.groupId }).from(groupMembers).where(and(
        eq(groupMembers.tenantId, context.tenantId), eq(groupMembers.userId, context.userId),
        inArray(groupMembers.groupId, row.allowedGroupIds),
      ));
      groupAllowed = memberships.length > 0;
    }
    if (!allowed && !groupAllowed) {
      throw new AiUnavailable('restricted', `AI feature ${feature} is restricted to selected users`);
    }
  }
  return { settings, feature: row };
}

interface ChannelCandidate {
  channel: 'byok' | 'platform';
  provider: string;
  providerKind: 'openai-compatible' | 'anthropic' | 'gemini';
  baseUrl: string | null;
  apiKey: string;
  model: string;
}

@Injectable()
export class AiGatewayService {
  async invoke(context: TenantContext, input: z.infer<typeof invokeInput>) {
    const prepared = await withTenantTransaction(context, async (tx) => {
      const { settings, feature } = await assertAiFeatureAccess(tx, context, input.feature);
      // App-scope enforcement (U3-01 management granularity): when a
      // feature is scoped to selected apps, every declared target app
      // must be inside the scope; undeclared targets cannot be
      // checked here and remain the calling feature's duty (3-B).
      if (feature?.appScopeMode === 'selected' && input.targetAppIds?.length) {
        const outside = input.targetAppIds.filter((appId) => !feature.appScopeIds.includes(appId));
        if (outside.length) {
          throw new AiUnavailable('restricted',
            `AI feature ${input.feature} is scoped to selected apps; target app ${outside[0]} is outside the scope`);
        }
      }
      const candidates: ChannelCandidate[] = [];
      let byok: ChannelCandidate | null = null;
      if (feature?.keyId) {
        const [key] = await tx.select().from(aiProviderKeys).where(and(
          eq(aiProviderKeys.tenantId, context.tenantId), eq(aiProviderKeys.id, feature.keyId),
        ));
        if (key) {
          const cred = decryptWebhookSecret(key.secretCiphertext);
          byok = {
            channel: 'byok', provider: key.providerKind, providerKind: key.providerKind,
            baseUrl: key.baseUrl, apiKey: cred, model: input.model ?? feature.modelOverride ?? '',
          };
        }
      }
      const route = PLATFORM_FEATURE_ROUTES[input.feature];
      const platformConfig = platformProviderConfig(route.provider);
      const apiKey = platformConfig ? platformConfig.apiKey : '';
      const platform: ChannelCandidate | null = platformConfig ? {
        channel: 'platform', provider: platformConfig.provider, providerKind: platformConfig.providerKind,
        baseUrl: platformConfig.baseUrl, apiKey, model: input.model ?? route.model,
      } : null;
      const ordered = (settings?.channelPreference ?? 'byok-first') === 'platform-first'
        ? [platform, byok] : [byok, platform];
      for (const candidate of ordered) if (candidate) candidates.push(candidate);
      // Monthly caps (U3-06): platform cap is the platform factory /
      // operator value; the BYOK cap is tenant-set (null = record
      // only). A capped channel is skipped when another channel
      // remains, and reported as cap_exceeded when it was the only one.
      const monthStart = new Date();
      monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
      const usable: ChannelCandidate[] = [];
      let capError: AiUnavailable | null = null;
      for (const candidate of candidates) {
        const cap = candidate.channel === 'platform' ? platformMonthlyCap() : settings?.byokMonthlyCap ?? null;
        if (cap !== null) {
          const rows = await tx.select({ id: aiUsageEvents.id }).from(aiUsageEvents).where(and(
            eq(aiUsageEvents.tenantId, context.tenantId), eq(aiUsageEvents.channel, candidate.channel),
            sql`${aiUsageEvents.createdAt} >= ${monthStart.toISOString()}`,
          ));
          if (rows.length >= cap) {
            capError = new AiUnavailable('cap_exceeded',
              `The ${candidate.channel} channel monthly cap of ${cap} calls is reached`);
            continue;
          }
        }
        usable.push(candidate);
      }
      if (!usable.length) {
        if (capError) throw capError;
        throw new AiUnavailable('not_configured',
          `No AI channel is configured for feature ${input.feature} (no BYOK key assigned and the platform channel is not configured)`);
      }
      if (usable.some((candidate) => candidate.channel === 'byok' && !candidate.model)) {
        throw new AiUnavailable('not_configured',
          `Feature ${input.feature} uses a BYOK key but no model is set (per-call model or feature model override required)`);
      }
      return { usable };
    });

    const attempts: { candidate: ChannelCandidate; category: AiFailureCategory | null }[] = [];
    let queue = [...prepared.usable];
    let lastFailure: { category: AiFailureCategory; message: string } | null = null;
    while (queue.length) {
      const candidate = queue.shift()!;
      const apiKey = candidate.apiKey;
      const result = await callAiProvider({
        providerKind: candidate.providerKind, baseUrl: candidate.baseUrl,
        apiKey, model: candidate.model, messages: input.messages,
      });
      attempts.push({ candidate, category: result.ok ? null : result.category });
      await this.recordUsage(context, input, candidate, result.ok
        ? { status: 'succeeded' as const, inputTokens: result.inputTokens, outputTokens: result.outputTokens, failureCategory: null }
        : { status: 'failed' as const, inputTokens: null, outputTokens: null, failureCategory: result.category });
      if (result.ok) {
        await this.recordAudit(context, input, candidate, attempts.length, {
          result: 'succeeded', inputTokens: result.inputTokens, outputTokens: result.outputTokens,
        });
        return {
          text: result.text, channel: candidate.channel, provider: candidate.provider, model: candidate.model,
          usage: { inputTokens: result.inputTokens, outputTokens: result.outputTokens },
        };
      }
      lastFailure = { category: result.category, message: result.message };
      // Quota overflow (U3-01 (1)): the platform channel falls back to
      // OpenRouter :free before giving up; a BYOK quota failure falls
      // through to the platform channel when one remains.
      if (result.category === 'quota' && candidate.channel === 'platform' && candidate.provider !== 'openrouter') {
        const overflow = platformProviderConfig('openrouter');
        if (overflow && !attempts.some(({ candidate: tried }) => tried.provider === 'openrouter')) {
          const apiKey = overflow.apiKey;
          queue.unshift({
            channel: 'platform', provider: 'openrouter', providerKind: overflow.providerKind,
            baseUrl: overflow.baseUrl, apiKey, model: OPENROUTER_FALLBACK_MODEL,
          });
        }
      }
    }
    const lastCandidate = attempts[attempts.length - 1]?.candidate;
    if (lastCandidate) {
      await this.recordAudit(context, input, lastCandidate, attempts.length, {
        result: lastFailure?.category ?? 'backend', inputTokens: null, outputTokens: null,
      });
    }
    throw new AiUnavailable(lastFailure?.category ?? 'backend',
      lastFailure?.message ?? 'AI call failed');
  }

  // Metering for one provider attempt (U3-06: calls + tokens in
  // tenant x feature x user dimensions, same call path as the audit).
  private async recordUsage(
    context: TenantContext, input: z.infer<typeof invokeInput>, candidate: ChannelCandidate,
    outcome: { status: 'succeeded' | 'failed'; inputTokens: number | null; outputTokens: number | null; failureCategory: string | null },
  ) {
    await withTenantTransaction(context, async (tx) => {
      await tx.insert(aiUsageEvents).values({
        tenantId: context.tenantId, userId: context.userId, featureId: input.feature,
        channel: candidate.channel, provider: candidate.provider, model: candidate.model,
        inputTokens: outcome.inputTokens, outputTokens: outcome.outputTokens,
        status: outcome.status, failureCategory: outcome.failureCategory,
        targetAppIds: input.targetAppIds ?? [], targetRecordCount: input.targetRecordCount ?? 0,
      });
    });
  }

  // One audit event per invoke (U3-01 (3)). The detail is metadata
  // only: no prompt, no reply body, no record content -- the target
  // scope is app ids and a record count.
  private async recordAudit(
    context: TenantContext, input: z.infer<typeof invokeInput>, candidate: ChannelCandidate,
    attemptCount: number,
    outcome: { result: string; inputTokens: number | null; outputTokens: number | null },
  ) {
    await withTenantTransaction(context, async (tx) => {
      await writeTenantAudit(tx, context, 'ai.call', 'ai-feature', input.feature, {
        feature: input.feature, channel: candidate.channel, provider: candidate.provider,
        model: candidate.model, attempts: attemptCount,
        targetAppIds: input.targetAppIds ?? [], targetRecordCount: input.targetRecordCount ?? 0,
        inputTokens: outcome.inputTokens, outputTokens: outcome.outputTokens,
        result: outcome.result,
      });
    });
  }
}

@Injectable()
export class AiAdminService {
  private run<T>(
    context: TenantContext,
    operation: (tx: TenantTransaction) => Promise<T>,
  ) {
    return withTenantTransaction(context, async (tx) => {
      const [settings] = await tx.select().from(tenants).where(eq(tenants.id, context.tenantId)).for('update');
      const member = await memberOf(tx, context);
      if (!settings || !member?.isAdmin || member.disabledAt) throw new ForbiddenException('无权限');
      return operation(tx);
    });
  }

  private async settingsView(tx: TenantTransaction, context: TenantContext) {
    const [settings] = await tx.select().from(tenantAiSettings)
      .where(eq(tenantAiSettings.tenantId, context.tenantId));
    const featureRows = await tx.select().from(aiFeatureSettings)
      .where(eq(aiFeatureSettings.tenantId, context.tenantId));
    const keys = await tx.select().from(aiProviderKeys)
      .where(eq(aiProviderKeys.tenantId, context.tenantId));
    const configured = platformConfiguredProviders();
    return {
      masterEnabled: settings?.masterEnabled ?? false,
      channelPreference: settings?.channelPreference ?? 'byok-first',
      byokMonthlyCap: settings?.byokMonthlyCap ?? null,
      platform: {
        monthlyCap: platformMonthlyCap(), trial: true as const,
        providers: (['groq', 'gemini', 'openrouter'] as PlatformProviderName[])
          .map((provider) => ({ provider, configured: configured.includes(provider) })),
      },
      features: AI_FEATURES.map(({ id }) => featureViewOf(id,
        featureRows.find((row) => row.featureId === id))),
      keys: keys.map(keyViewOf),
    };
  }

  getSettings(context: TenantContext) {
    return this.run(context, (tx) => this.settingsView(tx, context));
  }

  updateSettings(context: TenantContext, input: z.infer<typeof settingsInput>) {
    return this.run(context, async (tx) => {
      const values = {
        tenantId: context.tenantId,
        masterEnabled: input.masterEnabled ?? false,
        channelPreference: input.channelPreference ?? 'byok-first',
        byokMonthlyCap: input.byokMonthlyCap ?? null,
        updatedBy: context.userId,
      };
      const patch: Partial<typeof values> = { updatedBy: context.userId };
      if (input.masterEnabled !== undefined) patch.masterEnabled = input.masterEnabled;
      if (input.channelPreference !== undefined) patch.channelPreference = input.channelPreference;
      if (input.byokMonthlyCap !== undefined) patch.byokMonthlyCap = input.byokMonthlyCap;
      await tx.insert(tenantAiSettings).values(values).onConflictDoUpdate({
        target: tenantAiSettings.tenantId,
        set: { ...patch, updatedAt: sql`clock_timestamp()` },
      });
      await writeTenantAudit(tx, context, 'ai.settings.update', 'ai-settings', undefined, {
        fields: Object.keys(input),
      });
      return this.settingsView(tx, context);
    });
  }

  updateFeature(context: TenantContext, feature: AiFeatureId, input: z.infer<typeof featureInput>) {
    return this.run(context, async (tx) => {
      const [existing] = await tx.select().from(aiFeatureSettings).where(and(
        eq(aiFeatureSettings.tenantId, context.tenantId), eq(aiFeatureSettings.featureId, feature),
      ));
      const merged = {
        tenantId: context.tenantId, featureId: feature,
        enabled: input.enabled ?? existing?.enabled ?? false,
        restrictionMode: input.restrictionMode ?? existing?.restrictionMode ?? 'all',
        allowedUserIds: input.allowedUserIds ?? existing?.allowedUserIds ?? [],
        allowedGroupIds: input.allowedGroupIds ?? existing?.allowedGroupIds ?? [],
        appScopeMode: input.appScopeMode ?? existing?.appScopeMode ?? 'all',
        appScopeIds: input.appScopeIds ?? existing?.appScopeIds ?? [],
        keyId: input.keyId !== undefined ? input.keyId : existing?.keyId ?? null,
        modelOverride: input.modelOverride !== undefined ? input.modelOverride : existing?.modelOverride ?? null,
        updatedBy: context.userId,
      };
      try {
        await tx.insert(aiFeatureSettings).values(merged).onConflictDoUpdate({
          target: [aiFeatureSettings.tenantId, aiFeatureSettings.featureId],
          set: { ...merged, updatedAt: sql`clock_timestamp()` },
        });
      } catch (error) {
        if (postgresErrorCode(error) === '23503') throw new BadRequestException('Unknown AI key or directory reference');
        throw error;
      }
      await writeTenantAudit(tx, context, 'ai.feature.update', 'ai-feature', feature, {
        feature, fields: Object.keys(input),
      });
      const [row] = await tx.select().from(aiFeatureSettings).where(and(
        eq(aiFeatureSettings.tenantId, context.tenantId), eq(aiFeatureSettings.featureId, feature),
      ));
      return { feature: featureViewOf(feature, row) };
    });
  }

  createKey(context: TenantContext, input: z.infer<typeof keyCreateInput>) {
    return this.run(context, async (tx) => {
      let baseUrl: string | null = null;
      if (input.baseUrl) {
        const safety = checkAiEndpointUrl(input.baseUrl);
        if (!safety.ok) throw new BadRequestException({ code: safety.code, message: safety.message });
        baseUrl = safety.url.toString().replace(/\/+$/, '');
      }
      const [row] = await tx.insert(aiProviderKeys).values({
        tenantId: context.tenantId, label: input.label, providerKind: input.providerKind,
        baseUrl, secretCiphertext: encryptWebhookSecret(input.apiKey), createdBy: context.userId,
      }).returning();
      await writeTenantAudit(tx, context, 'ai.key.create', 'ai-key', row.id, {
        providerKind: input.providerKind,
      });
      return { key: keyViewOf(row) };
    });
  }

  deleteKey(context: TenantContext, keyId: string) {
    return this.run(context, async (tx) => {
      const [row] = await tx.select().from(aiProviderKeys).where(and(
        eq(aiProviderKeys.tenantId, context.tenantId), eq(aiProviderKeys.id, keyId),
      ));
      if (!row) throw new NotFoundException('Unknown AI key');
      await tx.update(aiFeatureSettings).set({ keyId: null, updatedAt: sql`clock_timestamp()` }).where(and(
        eq(aiFeatureSettings.tenantId, context.tenantId), eq(aiFeatureSettings.keyId, keyId),
      ));
      await tx.delete(aiProviderKeys).where(and(
        eq(aiProviderKeys.tenantId, context.tenantId), eq(aiProviderKeys.id, keyId),
      ));
      await writeTenantAudit(tx, context, 'ai.key.delete', 'ai-key', keyId, {});
      return { deleted: true as const };
    });
  }

  usage(context: TenantContext, query: z.infer<typeof usageQuery>) {
    return this.run(context, async (tx) => {
      const today = new Date();
      const todayStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
      const to = query.to ? new Date(`${query.to}T00:00:00.000Z`) : todayStart;
      const from = query.from ? new Date(`${query.from}T00:00:00.000Z`)
        : new Date(to.getTime() - 29 * 24 * 3_600_000);
      if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
        throw new BadRequestException('Invalid usage range');
      }
      const detailFrom = new Date(Math.max(from.getTime(), todayStart.getTime()));
      const detailTo = new Date(to.getTime() + 24 * 3_600_000);
      const union = sql`(
        SELECT feature_id AS feature, user_id AS "userId", channel,
               1::bigint AS calls, (status = 'failed')::int::bigint AS failures,
               coalesce(input_tokens, 0)::bigint AS "inputTokens",
               coalesce(output_tokens, 0)::bigint AS "outputTokens",
               (created_at AT TIME ZONE 'UTC')::date::text AS day
        FROM ai_usage_events
        WHERE created_at >= ${detailFrom.toISOString()} AND created_at < ${detailTo.toISOString()}
        UNION ALL
        SELECT feature_id, user_id, channel, calls::bigint, failures::bigint,
               input_tokens, output_tokens, day::text
        FROM ai_usage_daily
        WHERE day >= ${from.toISOString().slice(0, 10)}::date AND day <= ${to.toISOString().slice(0, 10)}::date
          AND day < ${todayStart.toISOString().slice(0, 10)}::date
      ) e`;
      const totals = await tx.execute(sql`
        SELECT coalesce(sum(calls), 0)::int AS calls, coalesce(sum(failures), 0)::int AS failures,
               coalesce(sum("inputTokens"), 0)::int AS "inputTokens",
               coalesce(sum("outputTokens"), 0)::int AS "outputTokens"
        FROM ${union}`) as unknown as { rows: Record<string, number>[] };
      const byFeature = await tx.execute(sql`
        SELECT feature, coalesce(sum(calls), 0)::int AS calls, coalesce(sum(failures), 0)::int AS failures,
               coalesce(sum("inputTokens"), 0)::int AS "inputTokens",
               coalesce(sum("outputTokens"), 0)::int AS "outputTokens"
        FROM ${union} GROUP BY feature ORDER BY feature`) as unknown as { rows: Record<string, unknown>[] };
      const byUser = await tx.execute(sql`
        SELECT "userId", coalesce(sum(calls), 0)::int AS calls, coalesce(sum(failures), 0)::int AS failures,
               coalesce(sum("inputTokens"), 0)::int AS "inputTokens",
               coalesce(sum("outputTokens"), 0)::int AS "outputTokens"
        FROM ${union} GROUP BY "userId" ORDER BY calls DESC`) as unknown as { rows: Record<string, unknown>[] };
      const daily = await tx.execute(sql`
        SELECT day, coalesce(sum(calls), 0)::int AS calls, coalesce(sum(failures), 0)::int AS failures,
               coalesce(sum("inputTokens"), 0)::int AS "inputTokens",
               coalesce(sum("outputTokens"), 0)::int AS "outputTokens"
        FROM ${union} GROUP BY day ORDER BY day`) as unknown as { rows: Record<string, unknown>[] };
      return {
        from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10),
        totals: totals.rows[0] as unknown as { calls: number; failures: number; inputTokens: number; outputTokens: number },
        byFeature: byFeature.rows, byUser: byUser.rows, daily: daily.rows,
      };
    });
  }
}

// ---------------------------------------------------------------------
// Incremental proposal framework (U3-02): C7 (app structure) and
// X-AI4 (process settings) share this one object. Landing writes
// drafts only, through the existing draft lifecycles; publishing is
// never part of a proposal decision.
@Injectable()
export class AiProposalService {
  constructor(
    private readonly schema: AppSchemaService,
    private readonly workflows: WorkflowDefinitionService,
  ) {}

  private async loadVisible(
    tx: TenantTransaction, context: TenantContext, id: string,
  ): Promise<ProposalRow> {
    const [row] = await tx.select().from(aiProposals).where(and(
      eq(aiProposals.tenantId, context.tenantId), eq(aiProposals.id, id),
    ));
    if (!row) throw new NotFoundException('Unknown proposal');
    const member = await memberOf(tx, context);
    if (row.createdBy !== context.userId && !member?.isAdmin) {
      throw new NotFoundException('Unknown proposal');
    }
    return row;
  }

  async create(context: TenantContext, input: z.infer<typeof proposalCreateInput>) {
    return withTenantTransaction(context, async (tx) => {
      await assertAiFeatureAccess(tx, context, input.feature);
      const [app] = await tx.select({ id: apps.id }).from(apps).where(and(
        eq(apps.tenantId, context.tenantId), eq(apps.id, input.targetAppId),
      ));
      if (!app) throw new NotFoundException('Unknown app');
      const ids = input.items.map((item) => item.id);
      if (new Set(ids).size !== ids.length) throw new BadRequestException('Proposal item ids must be unique');
      const items: AiProposalItem[] = input.items.map((item) => ({
        id: item.id, change: item.change, title: item.title, rationale: item.rationale,
        ...(item.sourceRef ? { sourceRef: item.sourceRef } : {}),
        ...(item.payload ? { payload: item.payload } : {}),
      }));
      const [row] = await tx.insert(aiProposals).values({
        tenantId: context.tenantId, kind: input.kind, featureId: input.feature,
        targetAppId: input.targetAppId, title: input.title, items, createdBy: context.userId,
      }).returning();
      await writeTenantAudit(tx, context, 'ai.proposal.create', 'ai-proposal', row.id, {
        kind: input.kind, feature: input.feature, targetAppId: input.targetAppId,
        itemCount: items.length,
      });
      return { proposal: proposalViewOf(row) };
    });
  }

  async list(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      const member = await memberOf(tx, context);
      const rows = await tx.select().from(aiProposals).where(member?.isAdmin
        ? eq(aiProposals.tenantId, context.tenantId)
        : and(eq(aiProposals.tenantId, context.tenantId), eq(aiProposals.createdBy, context.userId)))
        .orderBy(sql`${aiProposals.createdAt} desc`).limit(100);
      return { proposals: rows.map(proposalViewOf) };
    });
  }

  async get(context: TenantContext, id: string) {
    return withTenantTransaction(context, async (tx) => ({
      proposal: proposalViewOf(await this.loadVisible(tx, context, id)),
    }));
  }

  async decide(context: TenantContext, id: string, input: z.infer<typeof proposalDecideInput>) {
    const prepared = await withTenantTransaction(context, async (tx) => {
      const row = await this.loadVisible(tx, context, id);
      if (row.status === 'discarded' || row.status === 'landed') {
        throw new BadRequestException(`Proposal is already ${row.status}`);
      }
      const byId = new Map(row.items.map((item) => [item.id, item]));
      const adopted: AiProposalItem[] = [];
      for (const itemId of input.adoptItemIds) {
        const item = byId.get(itemId);
        if (!item) throw new BadRequestException(`Unknown proposal item ${itemId}`);
        if (item.change === 'unchanged') throw new BadRequestException('Unchanged items are shown only and cannot be adopted');
        if (item.landed) throw new BadRequestException(`Proposal item ${itemId} is already landed`);
        adopted.push(item);
      }
      return { row, adopted };
    });
    const { row, adopted } = prepared;
    const notes: string[] = [];
    const landedRefs = new Map<string, string>();
    if (row.kind === 'app-structure') {
      for (const item of adopted) {
        try {
          const payload = (item.payload ?? {}) as Record<string, unknown>;
          if (payload.field) {
            const field = await this.schema.addField(context, row.targetAppId,
              parseInput(appHttp.fieldInput, payload.field));
            landedRefs.set(item.id, field.fieldId);
          } else if (typeof payload.fieldId === 'string') {
            if (!payload.patch || typeof payload.patch !== 'object') {
              throw new BadRequestException('A modify item needs payload.patch');
            }
            await this.schema.editField(context, row.targetAppId, payload.fieldId,
              parseInput(appHttp.fieldPatch, payload.patch));
            landedRefs.set(item.id, payload.fieldId);
          } else {
            notes.push(`item ${item.id}: no field payload, not landed`);
          }
        } catch (error) {
          notes.push(`item ${item.id}: ${error instanceof Error ? error.message : 'landing failed'}`);
        }
      }
    } else {
      // process-config: the graph lands as one draft save (the
      // workflow lifecycle owns the whole graph); items without a
      // graph payload stay unlanded and are reported, never faked.
      const graphItem = adopted.find((item) => (item.payload as Record<string, unknown> | undefined)?.graph);
      if (!graphItem) {
        throw new BadRequestException({
          code: 'PROPOSAL_LANDING_UNSUPPORTED',
          message: 'Process proposals land through a payload.graph draft save; none of the adopted items carries one',
        });
      }
      const saved = await this.workflows.save(context, row.targetAppId,
        parseInput(workflowHttp.graphInput, (graphItem.payload as Record<string, unknown>).graph));
      landedRefs.set(graphItem.id, `draft-v${saved.version}`);
      for (const item of adopted) {
        if (item.id !== graphItem.id) notes.push(`item ${item.id}: process proposals land the graph as a whole; item stays unlanded`);
      }
    }
    return withTenantTransaction(context, async (tx) => {
      const current = await this.loadVisible(tx, context, id);
      const items = current.items.map((item) => landedRefs.has(item.id)
        ? { ...item, landed: true, landedRef: landedRefs.get(item.id) }
        : item);
      const landable = items.filter((item) => item.change !== 'unchanged');
      const status = landable.every((item) => item.landed) ? 'landed' as const : 'partially_landed' as const;
      const [updated] = await tx.update(aiProposals).set({
        items, status, decidedBy: context.userId, decidedAt: sql`clock_timestamp()`,
        landingNote: notes.length ? notes.join('; ').slice(0, 4000) : null,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(aiProposals.tenantId, context.tenantId), eq(aiProposals.id, id))).returning();
      await writeTenantAudit(tx, context, 'ai.proposal.decide', 'ai-proposal', id, {
        adopted: adopted.length, landed: landedRefs.size, status,
      });
      return { proposal: proposalViewOf(updated) };
    });
  }

  async discard(context: TenantContext, id: string) {
    return withTenantTransaction(context, async (tx) => {
      const row = await this.loadVisible(tx, context, id);
      if (row.status === 'landed' || row.status === 'discarded') {
        throw new BadRequestException(`Proposal is already ${row.status}`);
      }
      const [updated] = await tx.update(aiProposals).set({
        status: 'discarded', decidedBy: context.userId, decidedAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(aiProposals.tenantId, context.tenantId), eq(aiProposals.id, id))).returning();
      await writeTenantAudit(tx, context, 'ai.proposal.discard', 'ai-proposal', id, {});
      return { proposal: proposalViewOf(updated) };
    });
  }
}

// U3-06 retention: detail rows live 90 days, daily aggregates 13
// months. Closed days are (re)aggregated from detail while detail
// exists, so a purged day keeps its aggregate row untouched.
export async function processAiUsageRetention(): Promise<void> {
  const contexts = await maintenanceTenants();
  for (const context of contexts) {
    try {
      await withTenantTransaction(context, async (tx) => {
        await tx.execute(sql`
          DELETE FROM ai_usage_daily
          WHERE day IN (
            SELECT DISTINCT (created_at AT TIME ZONE 'UTC')::date FROM ai_usage_events
            WHERE (created_at AT TIME ZONE 'UTC')::date < (now() AT TIME ZONE 'UTC')::date
          )`);
        await tx.execute(sql`
          INSERT INTO ai_usage_daily
            (tenant_id, day, feature_id, user_id, channel, calls, failures, input_tokens, output_tokens)
          SELECT tenant_id, (created_at AT TIME ZONE 'UTC')::date, feature_id, user_id, channel,
                 count(*)::int, count(*) FILTER (WHERE status = 'failed')::int,
                 coalesce(sum(input_tokens), 0)::bigint, coalesce(sum(output_tokens), 0)::bigint
          FROM ai_usage_events
          WHERE (created_at AT TIME ZONE 'UTC')::date < (now() AT TIME ZONE 'UTC')::date
          GROUP BY tenant_id, (created_at AT TIME ZONE 'UTC')::date, feature_id, user_id, channel`);
        await tx.execute(sql`DELETE FROM ai_usage_events WHERE created_at < now() - interval '90 days'`);
        await tx.execute(sql`
          DELETE FROM ai_usage_daily
          WHERE day < ((now() AT TIME ZONE 'UTC')::date - interval '13 months')::date`);
      });
    } catch (error) {
      console.error('AI usage retention failed', { tenantId: context.tenantId, error });
    }
  }
}

@ApiTags('ai')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant/ai')
export class AiAdminController {
  constructor(private readonly admin: AiAdminService) {}

  @Get('settings')
  settings(@AuthenticatedTenant() context: TenantContext) {
    return this.admin.getSettings(context);
  }

  @Put('settings')
  updateSettings(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.admin.updateSettings(context, parseInput(aiHttp.settingsInput, body));
  }

  @Put('features/:featureId')
  updateFeature(
    @AuthenticatedTenant() context: TenantContext,
    @Param('featureId') featureId: string,
    @Body() body: unknown,
  ) {
    return this.admin.updateFeature(context,
      parseInput(featureIdInput, featureId), parseInput(aiHttp.featureInput, body));
  }

  @Post('keys')
  createKey(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.admin.createKey(context, parseInput(aiHttp.keyCreateInput, body));
  }

  @Delete('keys/:keyId')
  deleteKey(@AuthenticatedTenant() context: TenantContext, @Param('keyId') keyId: string) {
    return this.admin.deleteKey(context, keyId);
  }

  @Get('usage')
  usage(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.admin.usage(context, parseInput(aiHttp.usageQuery, query));
  }
}

@ApiTags('ai')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant/ai')
export class AiGatewayController {
  constructor(private readonly gateway: AiGatewayService) {}

  @HttpCode(200)
  @Post('invoke')
  invoke(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.gateway.invoke(context, parseInput(aiHttp.invokeInput, body));
  }
}

@ApiTags('ai')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant/ai/proposals')
export class AiProposalController {
  constructor(private readonly proposals: AiProposalService) {}

  @Post()
  create(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.proposals.create(context, parseInput(aiHttp.proposalCreateInput, body));
  }

  @Get()
  list(@AuthenticatedTenant() context: TenantContext) {
    return this.proposals.list(context);
  }

  @Get(':id')
  get(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.proposals.get(context, id);
  }

  @HttpCode(200)
  @Post(':id/decide')
  decide(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.proposals.decide(context, id, parseInput(aiHttp.proposalDecideInput, body));
  }

  @HttpCode(200)
  @Post(':id/discard')
  discard(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.proposals.discard(context, id);
  }
}
