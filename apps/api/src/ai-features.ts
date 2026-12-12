// ---------------------------------------------------------------------------
// Batch 3-B (AI features): the seven user-facing features on top of the 3-A
// gateway + proposal framework. Every feature calls the gateway IN-PROCESS
// (AiGatewayService.invoke); metering, audit, dual-channel routing, the
// platform monthly cap and the feature gates all stay inside the gateway.
//
// B3A-P3-3 （口径， this batch's first explicit ruling): the gateway invoke
// `model` input is an internal/testing surface only. NO feature in this file
// accepts a model from the end user and NONE passes `model` to invoke —
// model resolution is exclusively: feature modelOverride (tenant admin,
// X-AI6) -> platform route default / BYOK-configured model. All HTTP inputs
// below are strictObject, so a request carrying a `model` field is rejected.
//
// B3A-P3-2: every invoke declares targetAppIds truthfully — C7 / X-AI5 /
// X-AI2 / X-AI4 declare [target app]; X-AI1 declares every app the user
// asked about; X-AI3 and N1-12 are not app-bound features and declare []
// (their authorization is enforced inside the feature: spaceAccess for
// threads, view-access-filtered candidates for the finder).
//
// Shared AI acceptance rules for this group:
// - traceability: model citations use server-issued markers ([R1], [P1],
//   [A1]); anything outside the server-built context set is stripped.
// - zero leakage: candidates/context are built only from data the caller
//   may already see (access-checked search, direct-read re-verification,
//   view-filtered app enumeration); a dedicated counter-test lives in the
//   batch3b test file.
// ---------------------------------------------------------------------------

import {
  BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Injectable,
  NotFoundException, Param, Post, Query, UnprocessableEntityException, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  aiAnalysisRuns, aiProposals, aiReviewRuns, aiThreadSummaries, and, apps, asc, desc, eq,
  governanceAppSnapshots, governanceViolations, inArray, isNull, spaceTopicPosts, spaces,
  spaceTopics, sql, tenantMembers, users, withTenantTransaction,
  type AiAnalysisAction, type AiProposalItem, type AiReviewItem, type AiReviewStats,
  type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import type { FieldDefinition, WorkflowGraph } from '@suzubase/shared-types';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AiGatewayService, AiProposalService, assertAiFeatureAccess } from './ai';
import { AppSchemaService, appHttp } from './app-schema';
import { AggregationService } from './aggregation';
import { AutomationService, automationHttp } from './automation';
import { AuthorizationService } from './authorization';
import { GlobalSearchService } from './global-search';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { RecordService } from './records';
import { SpaceFilesService } from './space-files';
import { writeTenantAudit } from './tenant-audit';
import { identifier, parseInput } from './validation';
import { conditions as viewConditions } from './view-input';
import { WorkflowDefinitionService } from './workflow-definitions';

// ---------------------------------------------------------------- helpers --

/** Extract the first JSON object from a model reply (fences tolerated). */
function parseAiJson(text: string): Record<string, unknown> | null {
  const fenced = text.replace(/```(?:json)?/gi, '');
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(fenced.slice(start, end + 1)) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function asString(value: unknown, max = 4000): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

/**
 * Query tokenizer shared by X-AI1 and N1-12: latin/digit words plus CJK
 * runs. The global search matches normalized substrings, so CJK text is
 * searched both as the full run and as overlapping bigrams.
 */
export function tokenizeQuery(text: string): string[] {
  const terms: string[] = [];
  const push = (term: string) => {
    const value = term.trim().toLowerCase();
    if (value.length >= 2 && !terms.includes(value)) terms.push(value);
  };
  for (const word of text.split(/[^\p{L}\p{N}]+/u)) {
    if (!word) continue;
    if (/^\p{Script=Han}+$/u.test(word) || /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(word)) {
      push(word);
      for (let i = 0; i + 1 < word.length; i += 1) push(word.slice(i, i + 2));
    } else {
      push(word);
    }
  }
  return terms.slice(0, 8);
}

function stripHtml(text: string): string {
  return text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function formatValue(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') return value.slice(0, 300);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value)?.slice(0, 300) ?? null;
}

// ----------------------------------------------------------------- inputs --

const instructionText = z.string().trim().min(1).max(4000);

const proposeStructureInput = z.strictObject({
  appId: identifier, instruction: instructionText,
});
const reviewRunInput = z.strictObject({ appId: identifier });
const appScopedQuery = z.strictObject({ appId: identifier });
const recordSearchInput = z.strictObject({
  appIds: z.array(identifier).min(1).max(20),
  question: z.string().trim().min(1).max(2000),
});
const analysisInput = z.strictObject({
  appId: identifier,
  viewId: identifier.optional(),
  conditions: viewConditions.optional(),
});
const analysisDraftInput = z.strictObject({
  kind: z.enum(['automation', 'reminder']),
});
const threadSummaryInput = z.strictObject({
  spaceId: identifier, topicId: identifier,
});
const processProposeInput = z.strictObject({
  appId: identifier, description: instructionText,
});
const prepareDecisionInput = z.strictObject({
  adoptItemIds: z.array(z.string().trim().min(1).max(64)).min(1).max(200),
});
const finderInput = z.strictObject({
  query: z.string().trim().min(1).max(500),
});

const okReply = z.looseObject({ ok: z.literal(true) });
const proposalEnvelope = z.looseObject({
  proposal: z.looseObject({ id: identifier, status: z.string() }),
});
const reviewRunReply = z.looseObject({
  run: z.looseObject({ id: identifier, appId: identifier }),
});
const reviewRunsReply = z.looseObject({ runs: z.array(z.looseObject({ id: identifier })) });
const recordSearchReply = z.looseObject({
  noEvidence: z.boolean(), answer: z.string().nullable(),
  citations: z.array(z.looseObject({ appId: identifier, recordId: identifier })),
});
const analysisRunReply = z.looseObject({
  run: z.looseObject({ id: identifier, appId: identifier, sampleCount: z.number().int() }),
});
const analysisRunsReply = z.looseObject({ runs: z.array(z.looseObject({ id: identifier })) });
const analysisDraftReply = z.looseObject({
  ruleId: identifier, enabled: z.literal(false), versionStatus: z.string(),
});
const threadSummaryReply = z.looseObject({
  summary: z.string().nullable(), stale: z.boolean(),
});
const processProposeReply = proposalEnvelope;
const finderReply = z.looseObject({
  results: z.array(z.looseObject({ appId: identifier, name: z.string(), reason: z.string() })),
  suggestions: z.array(z.string()),
});

export const aiFeaturesHttp = {
  proposeStructureInput, reviewRunInput, appScopedQuery, recordSearchInput,
  analysisInput, analysisDraftInput, threadSummaryInput, processProposeInput,
  prepareDecisionInput, finderInput,
  proposalEnvelope, reviewRunReply, reviewRunsReply, recordSearchReply,
  analysisRunReply, analysisRunsReply, analysisDraftReply, threadSummaryReply,
  processProposeReply, finderReply, okReply,
};

async function memberOf(tx: TenantTransaction, context: TenantContext) {
  const [member] = await tx.select().from(tenantMembers).where(and(
    eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
  ));
  return member ?? null;
}

// ---------------------------------------------------------------- service --

@Injectable()
export class AiFeaturesService {
  private readonly postFiles: SpaceFilesService;

  constructor(
    private readonly gateway: AiGatewayService,
    private readonly proposals: AiProposalService,
    private readonly schema: AppSchemaService,
    private readonly search: GlobalSearchService,
    private readonly records: RecordService,
    private readonly aggregation: AggregationService,
    private readonly automation: AutomationService,
    private readonly workflows: WorkflowDefinitionService,
    private readonly authorization: AuthorizationService,
  ) {
    this.postFiles = new SpaceFilesService(authorization);
  }

  // ------------------------------------------------------------- C7 --------
  // Incremental structure proposals. The model only ever returns add /
  // modify items keyed by field code; the server itself appends an
  // 'unchanged' item for every untouched existing field, so dropping or
  // silently rewriting an existing field is unreachable from the model
  // output. A model that re-proposes the whole table collides with the
  // existing codes and every colliding item is rejected explicitly.
  async proposeStructure(context: TenantContext, input: z.infer<typeof proposeStructureInput>) {
    await withTenantTransaction(context, async (tx) => {
      await assertAiFeatureAccess(tx, context, 'app-creation');
      await this.schema.managedApp(tx, context, input.appId);
    });
    const draft = await this.schema.getDraft(context, input.appId);
    const baseFields: FieldDefinition[] = draft.version !== null && draft.version !== undefined
      ? draft.fields : draft.publishedFields;
    const baseByCode = new Map(baseFields.map((field) => [field.code, field]));
    const fieldDigest = baseFields.map((field) => ({
      code: field.code, name: field.name, type: field.type, required: field.required,
      uniqueValue: field.uniqueValue,
      options: field.options.map((option) => option.value),
    }));
    const result = await this.gateway.invoke(context, {
      feature: 'app-creation',
      targetAppIds: [input.appId],
      messages: [
        {
          role: 'system',
          content: 'You extend an existing business app schema INCREMENTALLY. '
            + 'You may only propose additions and modifications to the fields listed; '
            + 'never propose removing a field and never re-list an unchanged field. '
            + 'Reply with ONLY a JSON object: {"items":[...]} where each item is either '
            + '{"kind":"add","code":"snake_case_code","name":"...","type":"text|number|date|datetime|time|radio|checkbox|select|multiselect|textarea|user|organization|file|link","required":false,"options":["..."],"rationale":"..."} '
            + 'or {"kind":"modify","fieldCode":"<existing code>","patch":{"name":"...","required":true,"uniqueValue":false,"options":["..."]},"rationale":"..."}. '
            + 'Include only keys that change in a patch. Answer rationales in the user\'s language.',
        },
        {
          role: 'user',
          content: `Current fields (JSON):\n${JSON.stringify(fieldDigest)}\n\nInstruction:\n${input.instruction}`,
        },
      ],
    });
    const parsed = parseAiJson(result.text);
    const rawItems = Array.isArray(parsed?.items) ? parsed.items : [];
    const items: AiProposalItem[] = [];
    const rejected: { code: string; reason: string }[] = [];
    const touched = new Set<string>();
    let counter = 0;
    for (const raw of rawItems) {
      const item = asRecord(raw);
      if (!item) { rejected.push({ code: '?', reason: 'item is not an object' }); continue; }
      const rationale = asString(item.rationale, 1000) ?? '';
      if (item.kind === 'add') {
        const code = asString(item.code, 64) ?? '';
        if (!/^[a-z][a-z0-9_-]{0,63}$/.test(code)) {
          rejected.push({ code: code || '?', reason: 'invalid field code' }); continue;
        }
        if (baseByCode.has(code) || touched.has(code)) {
          rejected.push({ code, reason: 'code already exists; re-proposal of existing fields is rejected' });
          continue;
        }
        const candidate = {
          code, name: asString(item.name, 120) ?? code,
          type: asString(item.type, 32) ?? '',
          ...(typeof item.required === 'boolean' ? { required: item.required } : {}),
          ...(Array.isArray(item.options)
            ? { options: item.options.filter((v): v is string => typeof v === 'string').map((value) => ({ value })) }
            : {}),
        };
        try {
          const field = parseInput(appHttp.fieldInput, candidate);
          counter += 1;
          items.push({
            id: `add-${counter}`, change: 'add',
            title: `項目追加： ${field.name} (${code})`,
            rationale: {
              text: rationale || 'AI 提案',
              refs: [{ label: field.name, fieldCode: code, source: 'user-instruction' }],
            },
            sourceRef: input.instruction.slice(0, 300),
            payload: { field },
          });
          touched.add(code);
        } catch {
          rejected.push({ code, reason: 'field definition failed validation' });
        }
      } else if (item.kind === 'modify') {
        const code = asString(item.fieldCode, 64) ?? '';
        const existing = baseByCode.get(code);
        if (!existing) { rejected.push({ code: code || '?', reason: 'unknown field code' }); continue; }
        if (touched.has(code)) { rejected.push({ code, reason: 'field already covered by another item' }); continue; }
        const patchRaw = asRecord(item.patch) ?? {};
        const patch: Record<string, unknown> = {};
        if (typeof patchRaw.name === 'string') patch.name = patchRaw.name;
        if (typeof patchRaw.required === 'boolean') patch.required = patchRaw.required;
        if (typeof patchRaw.uniqueValue === 'boolean') patch.uniqueValue = patchRaw.uniqueValue;
        if (Array.isArray(patchRaw.options)) {
          patch.options = patchRaw.options
            .filter((v): v is string => typeof v === 'string').map((value) => ({ value }));
        }
        if (!Object.keys(patch).length) {
          rejected.push({ code, reason: 'patch is empty' }); continue;
        }
        try {
          const validated = parseInput(appHttp.fieldPatch, patch);
          counter += 1;
          items.push({
            id: `mod-${counter}`, change: 'modify',
            title: `項目変更： ${existing.name} (${code})`,
            rationale: {
              text: rationale || 'AI 提案',
              refs: [{ label: existing.name, fieldCode: code, source: 'current-schema' }],
            },
            sourceRef: input.instruction.slice(0, 300),
            payload: { fieldId: existing.fieldId, patch: validated },
          });
          touched.add(code);
        } catch {
          rejected.push({ code, reason: 'patch failed validation' });
        }
      } else {
        rejected.push({ code: asString(item.code ?? item.fieldCode, 64) ?? '?', reason: 'unsupported item kind' });
      }
    }
    if (!items.length) {
      throw new UnprocessableEntityException({
        code: 'AI_PROPOSAL_EMPTY', message: 'The model returned no usable incremental items',
        rejected,
      });
    }
    for (const field of baseFields) {
      if (touched.has(field.code)) continue;
      items.push({
        id: `keep-${field.code}`.slice(0, 64), change: 'unchanged',
        title: `現状維持： ${field.name} (${field.code})`,
        rationale: {
          text: '既存項目は変更しません（サーバ側で自動付与）',
          refs: [{ label: field.name, fieldCode: field.code, source: 'current-schema' }],
        },
        sourceRef: `current-schema:${field.code}`,
      });
    }
    const created = await this.proposals.create(context, {
      kind: 'app-structure', feature: 'app-creation', targetAppId: input.appId,
      title: `アプリ構成の増分提案 (${items.filter((i) => i.change !== 'unchanged').length} 件)`,
      items,
    });
    return { ...created, rejected };
  }

  // ----------------------------------------------------------- X-AI5 -------
  // Settings review. Two strictly separated sources: (1) X-W2 governance
  // conclusions, quoted as authoritative rule-engine items; (2) AI items
  // over a frozen dimension list. An AI item that asserts a concrete
  // setting value MUST carry a citation, and the server verifies the
  // citation against the fact sheet it built itself — a mismatch drops
  // the item and counts it, so false assertions in the output are zero
  // by construction. AI items that question a rule conclusion may only
  // appear as 'confirm' items referencing the violation id.
  async runReview(context: TenantContext, input: z.infer<typeof reviewRunInput>) {
    const prepared = await withTenantTransaction(context, async (tx) => {
      await assertAiFeatureAccess(tx, context, 'app-review');
      const app = await this.schema.managedApp(tx, context, input.appId);
      const fields = await this.schema.getFields(tx, context, input.appId, app.publishedSchemaVersion);
      const violations = await tx.select().from(governanceViolations).where(and(
        eq(governanceViolations.tenantId, context.tenantId),
        eq(governanceViolations.appId, input.appId),
        inArray(governanceViolations.status, ['open', 'acknowledged']),
      )).orderBy(desc(governanceViolations.lastSeenAt));
      const [snapshot] = await tx.select().from(governanceAppSnapshots).where(and(
        eq(governanceAppSnapshots.tenantId, context.tenantId),
        eq(governanceAppSnapshots.appId, input.appId),
      )).orderBy(desc(governanceAppSnapshots.createdAt)).limit(1);
      return { app, fields, violations, snapshot: snapshot ?? null };
    });
    const { app, fields, violations } = prepared;
    const factSheet = {
      app: {
        name: app.name,
        description: app.description ? 'set' : 'empty',
        commentsEnabled: app.commentsEnabled,
        historyDisabled: app.historyDisabled,
        workflowEnabled: app.workflowEnabled,
      },
      fields: fields.map((field) => ({
        code: field.code, name: field.name, type: field.type,
        required: field.required, uniqueValue: field.uniqueValue,
        optionsCount: field.options.length,
        options: field.options.map((option) => option.value),
      })),
    };
    const factValues = new Map<string, unknown>();
    for (const field of factSheet.fields) {
      for (const setting of ['required', 'uniqueValue', 'type', 'name', 'optionsCount'] as const) {
        factValues.set(`${field.code}:${setting}`, field[setting]);
      }
    }
    for (const [setting, value] of Object.entries(factSheet.app)) {
      factValues.set(`app:${setting}`, value);
    }
    const ruleItems: AiReviewItem[] = violations.map((violation) => ({
      source: 'rule-engine', dimension: 'governance', kind: 'rule-violation',
      title: `${violation.ruleCode} (${violation.severity})`,
      detail: `X-W2 規則エンジンの判定です（権威ある結論）。詳細: ${JSON.stringify(violation.detail).slice(0, 500)}`,
      ruleRef: violation.id,
    }));
    const result = await this.gateway.invoke(context, {
      feature: 'app-review',
      targetAppIds: [input.appId],
      messages: [
        {
          role: 'system',
          content: 'You review a business app\'s SETTINGS for quality issues. '
            + 'You may only use these dimensions: "naming", "descriptions", "redundancy", "composition". '
            + 'Rule-engine conclusions are AUTHORITATIVE: never contradict them; if you doubt one, emit a "confirm" item that references its ruleRef instead. '
            + 'An item that states a concrete current setting value MUST include a citation {"fieldCode":"<code or null for app-level>","setting":"<setting name>","value":<exact current value>} copied from the fact sheet; uncited claims about settings will be discarded by the server. '
            + 'Reply with ONLY a JSON object: {"items":[{"dimension":"naming","kind":"assertion|suggestion|confirm","title":"...","detail":"...","citation":{...},"ruleRef":"..."}]}. '
            + 'Write titles and details in Japanese.',
        },
        {
          role: 'user',
          content: `Fact sheet (server-built, authoritative):\n${JSON.stringify(factSheet)}\n\nRule-engine conclusions (authoritative):\n${JSON.stringify(ruleItems.map(({ title, ruleRef }) => ({ title, ruleRef })))}`,
        },
      ],
    });
    const parsed = parseAiJson(result.text);
    const rawItems = Array.isArray(parsed?.items) ? parsed.items : [];
    const aiDimensions = new Set(['naming', 'descriptions', 'redundancy', 'composition']);
    const violationIds = new Set(violations.map((violation) => violation.id));
    const kept: AiReviewItem[] = [];
    let droppedAssertions = 0;
    let droppedOther = 0;
    let assertionReturned = 0;
    for (const raw of rawItems) {
      const item = asRecord(raw);
      const dimension = asString(item?.dimension, 64) ?? '';
      const kind = asString(item?.kind, 32) ?? '';
      const title = asString(item?.title, 300);
      const detail = asString(item?.detail, 2000) ?? '';
      if (!item || !title || !aiDimensions.has(dimension)) { droppedOther += 1; continue; }
      if (kind === 'assertion') {
        assertionReturned += 1;
        const citation = asRecord(item.citation);
        const fieldCode = citation && typeof citation.fieldCode === 'string' ? citation.fieldCode : null;
        const setting = asString(citation?.setting, 64) ?? '';
        const key = `${fieldCode ?? 'app'}:${setting}`;
        if (!citation || !factValues.has(key)
          || JSON.stringify(factValues.get(key)) !== JSON.stringify(citation.value ?? null)) {
          droppedAssertions += 1;
          continue;
        }
        kept.push({
          source: 'ai', dimension, kind: 'assertion', title, detail,
          citation: { ...(fieldCode ? { fieldCode } : {}), setting, value: citation.value },
        });
      } else if (kind === 'confirm') {
        const ruleRef = asString(item.ruleRef, 64) ?? '';
        if (!violationIds.has(ruleRef)) { droppedOther += 1; continue; }
        kept.push({ source: 'ai', dimension, kind: 'confirm', title, detail, ruleRef });
      } else if (kind === 'suggestion') {
        kept.push({ source: 'ai', dimension, kind: 'suggestion', title, detail });
      } else {
        droppedOther += 1;
      }
    }
    const stats: AiReviewStats = {
      ruleItems: ruleItems.length,
      aiItemsReturned: rawItems.length,
      aiItemsKept: kept.length,
      droppedAssertions,
      droppedOther,
      falseAssertionsInOutput: 0,
      misreportRate: assertionReturned ? droppedAssertions / assertionReturned : 0,
    };
    const run = await withTenantTransaction(context, async (tx) => {
      const [row] = await tx.insert(aiReviewRuns).values({
        tenantId: context.tenantId, appId: input.appId, createdBy: context.userId,
        items: [...ruleItems, ...kept], stats,
      }).returning();
      await writeTenantAudit(tx, context, 'ai_review.run', 'app', input.appId, {
        runId: row.id, kept: kept.length, droppedAssertions,
      });
      return row;
    });
    return {
      run: {
        id: run.id, appId: run.appId, items: run.items, stats: run.stats,
        createdAt: run.createdAt,
      },
    };
  }

  async listReviewRuns(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const rows = await tx.select().from(aiReviewRuns).where(and(
        eq(aiReviewRuns.tenantId, context.tenantId), eq(aiReviewRuns.appId, appId),
      )).orderBy(desc(aiReviewRuns.createdAt)).limit(20);
      return {
        runs: rows.map((row) => ({
          id: row.id, appId: row.appId, items: row.items, stats: row.stats,
          createdAt: row.createdAt,
        })),
      };
    });
  }

  // ----------------------------------------------------------- X-AI1 -------
  // Record Q&A over the in-process global search service (U3-03). The
  // candidate set comes from authorization-bound search; every candidate
  // is then re-verified by a direct authorized read (RecordService.get)
  // immediately before it may be shown to the model — a record whose
  // access was revoked after indexing can never enter the context.
  // Citations are server markers [R#]; the model cannot cite anything
  // outside the verified context set. No candidates -> an explicit
  // no-evidence answer without calling the model at all.
  async askRecords(context: TenantContext, input: z.infer<typeof recordSearchInput>) {
    const appIds = [...new Set(input.appIds)];
    await withTenantTransaction(context, async (tx) => {
      await assertAiFeatureAccess(tx, context, 'record-search');
      for (const appId of appIds) await this.schema.access(tx, context, appId, 'view');
    });
    const terms = tokenizeQuery(input.question);
    if (!terms.length) {
      return { noEvidence: true, answer: null, citations: [], reason: 'empty-query' };
    }
    type Candidate = {
      appId: string; appName: string; recordId: string; recordNo: string | null;
      title: string; hits: number;
    };
    const candidates = new Map<string, Candidate>();
    for (const appId of appIds) {
      for (const term of terms) {
        const page = await this.search.search(context, {
          q: term, type: 'record', appId, sort: 'relevance',
        });
        for (const item of page.items) {
          const key = `${item.appId}:${item.recordId}`;
          const existing = candidates.get(key);
          if (existing) existing.hits += 1;
          else {
            candidates.set(key, {
              appId: item.appId, appName: item.appName, recordId: item.recordId,
              recordNo: item.recordNo ?? null, title: item.title, hits: 1,
            });
          }
        }
      }
    }
    const ranked = [...candidates.values()].sort((a, b) => b.hits - a.hits).slice(0, 10);
    if (!ranked.length) {
      return { noEvidence: true, answer: null, citations: [], reason: 'no-matching-records' };
    }
    // Direct-read re-verification (presentation gate): a failed read drops
    // the candidate silently from the CONTEXT, never from an error path
    // that would leak its existence.
    const fieldsByApp = new Map<string, FieldDefinition[]>();
    const verified: { candidate: Candidate; record: Record<string, unknown> }[] = [];
    for (const candidate of ranked) {
      try {
        const record = await this.records.get(context, candidate.appId, candidate.recordId) as unknown as Record<string, unknown>;
        verified.push({ candidate, record });
      } catch { /* not readable anymore: excluded */ }
    }
    if (!verified.length) {
      return { noEvidence: true, answer: null, citations: [], reason: 'no-readable-records' };
    }
    // Field names come from each app's published schema (metadata only).
    for (const appId of [...new Set(verified.map(({ candidate }) => candidate.appId))]) {
      const fields = await withTenantTransaction(context, async (tx) => {
        const access = await this.schema.access(tx, context, appId, 'view');
        return this.schema.getFields(tx, context, appId, access.app.publishedSchemaVersion);
      }).catch(() => [] as FieldDefinition[]);
      fieldsByApp.set(appId, fields);
    }
    const contextBlocks = verified.map(({ candidate, record }, index) => {
      const fields = fieldsByApp.get(candidate.appId) ?? [];
      const data = asRecord(record.data) ?? {};
      const lines = fields
        .map((field) => {
          const value = formatValue(data[field.fieldId]);
          return value === null ? null : `${field.name}: ${value}`;
        })
        .filter((line): line is string => line !== null)
        .slice(0, 30);
      return `[R${index + 1}] アプリ「${candidate.appName}」 レコード #${candidate.recordNo ?? '?'} 「${candidate.title}」\n${lines.join('\n')}`;
    });
    const result = await this.gateway.invoke(context, {
      feature: 'record-search',
      targetAppIds: appIds,
      targetRecordCount: verified.length,
      messages: [
        {
          role: 'system',
          content: 'Answer the user\'s question using ONLY the records given below. '
            + 'Every factual claim must be traceable to those records. Cite the records you used by their markers. '
            + 'If the records do not contain the answer, say so plainly instead of guessing. '
            + 'Reply with ONLY a JSON object: {"answer":"...","citations":["R1","R2"]}. '
            + 'Write the answer in the user\'s language.',
        },
        {
          role: 'user',
          content: `Question:\n${input.question}\n\nRecords:\n${contextBlocks.join('\n\n')}`,
        },
      ],
    });
    const parsed = parseAiJson(result.text);
    const answer = asString(parsed?.answer, 8000);
    const markers = new Set(verified.map((_, index) => `R${index + 1}`));
    const citedMarkers = Array.isArray(parsed?.citations)
      ? parsed.citations.filter((m): m is string => typeof m === 'string' && markers.has(m))
      : [];
    if (!answer) {
      return { noEvidence: true, answer: null, citations: [], reason: 'model-found-no-basis' };
    }
    return {
      noEvidence: false,
      answer,
      citations: citedMarkers.map((marker) => {
        const { candidate } = verified[Number(marker.slice(1)) - 1];
        return {
          appId: candidate.appId, appName: candidate.appName,
          recordId: candidate.recordId, recordNo: candidate.recordNo, title: candidate.title,
        };
      }),
    };
  }

  // ----------------------------------------------------------- X-AI2 -------
  // Next-action proposals. Every number in the prompt is computed by the
  // server through AggregationService (same engine as the H-section
  // aggregation, authorization evaluated inside), over authorized records
  // only. The model writes the narrative and may propose actions; an
  // action becomes an X1 rule DRAFT only when the user explicitly
  // converts it, and the AI has no path to enable a rule (U3-04).
  async analyzeRecords(context: TenantContext, input: z.infer<typeof analysisInput>) {
    const fields = await withTenantTransaction(context, async (tx) => {
      await assertAiFeatureAccess(tx, context, 'record-analysis');
      const { app } = await this.schema.access(tx, context, input.appId, 'view');
      return this.schema.getFields(tx, context, input.appId, app.publishedSchemaVersion);
    });
    const conditions = input.conditions as never;
    const totalResult = await this.aggregation.query(context, input.appId, {
      groupBy: [], measures: [{ kind: 'count' }],
      ...(input.viewId ? { viewId: input.viewId } : {}),
      ...(conditions ? { conditions } : {}),
    });
    const sampleCount = Number(totalResult.rows[0]?.measures[0] ?? 0);
    const aggregates: Record<string, unknown> = { total: sampleCount };
    if (sampleCount < 2) {
      return {
        sampleInsufficient: true, sampleCount,
        run: null, aggregates,
      };
    }
    const categorical = fields
      .filter((field) => ['dropdown', 'radio', 'checkbox', 'select', 'multiselect'].includes(field.type))
      .slice(0, 2);
    const groups: Record<string, unknown>[] = [];
    for (const field of categorical) {
      const grouped = await this.aggregation.query(context, input.appId, {
        groupBy: [{ fieldId: field.fieldId }], measures: [{ kind: 'count' }],
        sort: { by: 'measure', measureIndex: 0, direction: 'desc' },
        page: { limit: 10 },
        ...(input.viewId ? { viewId: input.viewId } : {}),
        ...(conditions ? { conditions } : {}),
      });
      groups.push({
        fieldCode: field.code, fieldName: field.name,
        rows: grouped.rows.map((row) => {
          const key = row.keys[0];
          const option = field.options.find((o) => o.value === key);
          return { key, label: option?.label ?? key, count: Number(row.measures[0] ?? 0) };
        }),
      });
    }
    const numericFields = fields
      .filter((field) => field.type === 'number' || field.type === 'calculation')
      .slice(0, 3);
    const numeric: Record<string, unknown>[] = [];
    if (numericFields.length) {
      const measures = numericFields.flatMap((field) => [
        { kind: 'sum' as const, fieldId: field.fieldId },
        { kind: 'avg' as const, fieldId: field.fieldId },
      ]);
      const sums = await this.aggregation.query(context, input.appId, {
        groupBy: [], measures,
        ...(input.viewId ? { viewId: input.viewId } : {}),
        ...(conditions ? { conditions } : {}),
      });
      numericFields.forEach((field, index) => {
        numeric.push({
          fieldCode: field.code, fieldName: field.name,
          sum: sums.rows[0]?.measures[index * 2] ?? null,
          avg: sums.rows[0]?.measures[index * 2 + 1] ?? null,
        });
      });
    }
    aggregates.groups = groups;
    aggregates.numeric = numeric;
    const result = await this.gateway.invoke(context, {
      feature: 'record-analysis',
      targetAppIds: [input.appId],
      targetRecordCount: sampleCount,
      messages: [
        {
          role: 'system',
          content: 'You analyze aggregated business data and propose next actions. '
            + 'Use ONLY the aggregate numbers given below; never invent figures. '
            + 'You may propose at most 3 actions. An action may include a "ruleConfig" for a draft automation rule '
            + '(schemaVersion 1, trigger/conditions/actions in the automation rule format); proposals only ever become DRAFTS — you cannot enable anything. '
            + 'Reply with ONLY a JSON object: {"report":"...","actions":[{"title":"...","rationale":"...","ruleName":"...","ruleConfig":{...}}]}. '
            + 'Write the report in Japanese.',
        },
        {
          role: 'user',
          content: `Aggregates (server-computed over authorized records only; sample=${sampleCount}):\n${JSON.stringify(aggregates)}`,
        },
      ],
    });
    const parsed = parseAiJson(result.text);
    const report = asString(parsed?.report, 8000) ?? '';
    const actions: AiAnalysisAction[] = [];
    const rawActions = Array.isArray(parsed?.actions) ? parsed.actions.slice(0, 3) : [];
    for (const raw of rawActions) {
      const action = asRecord(raw);
      const title = asString(action?.title, 200);
      if (!action || !title) continue;
      let ruleName: string | null = null;
      let ruleConfig: Record<string, unknown> | null = null;
      const rawConfig = asRecord(action.ruleConfig);
      if (rawConfig) {
        try {
          const validated = parseInput(automationHttp.createRuleInput, {
            name: asString(action.ruleName, 120) ?? title, config: rawConfig,
          });
          ruleName = validated.name;
          ruleConfig = validated.config as Record<string, unknown>;
        } catch { /* invalid config: action stays text-only */ }
      }
      actions.push({
        id: randomUUID(), title,
        rationale: asString(action.rationale, 1000) ?? '',
        ruleName, ruleConfig, draftedRuleId: null, draftedKind: null,
      });
    }
    const run = await withTenantTransaction(context, async (tx) => {
      const [row] = await tx.insert(aiAnalysisRuns).values({
        tenantId: context.tenantId, appId: input.appId, createdBy: context.userId,
        filter: {
          ...(input.viewId ? { viewId: input.viewId } : {}),
          ...(input.conditions ? { conditions: input.conditions } : {}),
        },
        sampleCount, aggregates, report, actions,
      }).returning();
      await writeTenantAudit(tx, context, 'ai_analysis.run', 'app', input.appId, {
        runId: row.id, sampleCount, actions: actions.length,
      });
      return row;
    });
    return {
      sampleInsufficient: false,
      run: {
        id: run.id, appId: run.appId, sampleCount: run.sampleCount,
        aggregates: run.aggregates, report: run.report, actions: run.actions,
        createdAt: run.createdAt,
      },
    };
  }

  async listAnalysisRuns(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.access(tx, context, appId, 'view');
      const member = await memberOf(tx, context);
      const rows = await tx.select().from(aiAnalysisRuns).where(and(
        eq(aiAnalysisRuns.tenantId, context.tenantId), eq(aiAnalysisRuns.appId, appId),
        ...(member?.isAdmin ? [] : [eq(aiAnalysisRuns.createdBy, context.userId)]),
      )).orderBy(desc(aiAnalysisRuns.createdAt)).limit(20);
      return {
        runs: rows.map((row) => ({
          id: row.id, appId: row.appId, sampleCount: row.sampleCount,
          aggregates: row.aggregates, report: row.report, actions: row.actions,
          createdAt: row.createdAt,
        })),
      };
    });
  }

  // One-click conversion of an analysis action into an X1 rule draft.
  // AutomationService.create always lands disabled + draft version; this
  // method additionally asserts that invariant before reporting success.
  async draftAnalysisAction(
    context: TenantContext, runId: string, actionId: string,
    input: z.infer<typeof analysisDraftInput>,
  ) {
    const loaded = await withTenantTransaction(context, async (tx) => {
      const [row] = await tx.select().from(aiAnalysisRuns).where(and(
        eq(aiAnalysisRuns.tenantId, context.tenantId), eq(aiAnalysisRuns.id, runId),
      ));
      if (!row) throw new NotFoundException('Unknown analysis run');
      const member = await memberOf(tx, context);
      if (row.createdBy !== context.userId && !member?.isAdmin) {
        throw new NotFoundException('Unknown analysis run');
      }
      return row;
    });
    const action = loaded.actions.find((entry) => entry.id === actionId);
    if (!action) throw new NotFoundException('Unknown action');
    if (action.draftedRuleId) throw new ConflictException('Action was already converted to a draft');
    if (!action.ruleConfig) {
      throw new BadRequestException('This action carries no rule configuration to draft');
    }
    const trigger = asRecord(asRecord(action.ruleConfig)?.trigger);
    const eventType = asString(trigger?.eventType, 64) ?? '';
    if (input.kind === 'reminder' && !eventType.startsWith('schedule.')) {
      throw new BadRequestException('Reminder drafts require a schedule trigger in the proposed rule');
    }
    const created = await this.automation.create(context, loaded.appId, {
      name: action.ruleName ?? action.title,
      config: action.ruleConfig as never,
    });
    if (created.rule.enabled) {
      throw new ConflictException('Draft invariant violated: rule was created enabled');
    }
    await withTenantTransaction(context, async (tx) => {
      const actions = loaded.actions.map((entry) => entry.id === actionId
        ? { ...entry, draftedRuleId: created.rule.id, draftedKind: input.kind }
        : entry);
      await tx.update(aiAnalysisRuns).set({ actions }).where(and(
        eq(aiAnalysisRuns.tenantId, context.tenantId), eq(aiAnalysisRuns.id, runId),
      ));
      await writeTenantAudit(tx, context, 'ai_analysis.action_draft', 'app', loaded.appId, {
        runId, actionId, ruleId: created.rule.id, kind: input.kind,
      });
    });
    return {
      ruleId: created.rule.id, enabled: false as const,
      versionStatus: (created.version as { status?: string }).status ?? 'draft',
    };
  }

  // ----------------------------------------------------------- X-AI3 -------
  // Thread summaries. Posts are read in full (keyset-paged to the end);
  // attachment CONTENT never enters the context — only file names and
  // embed kinds. Long threads are chunked: per-chunk summaries are merged
  // by a final call. Summaries live in their own table and never enter
  // the global search index. Refresh is explicit: when the topic moves
  // on, the stored summary is reported stale, never silently overwritten;
  // regenerating supersedes the old row.
  private async readTopicPosts(context: TenantContext, spaceId: string, topicId: string) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      if (!access.canEnter) throw new NotFoundException('Unknown topic');
      const [topic] = await tx.select().from(spaceTopics).where(and(
        eq(spaceTopics.tenantId, context.tenantId), eq(spaceTopics.spaceId, spaceId),
        eq(spaceTopics.id, topicId), isNull(spaceTopics.archivedAt),
      ));
      if (!topic) throw new NotFoundException('Unknown topic');
      const posts: (typeof spaceTopicPosts.$inferSelect)[] = [];
      let cursor: { createdAt: string; id: string } | null = null;
      for (;;) {
        const page: (typeof spaceTopicPosts.$inferSelect)[] = await tx.select().from(spaceTopicPosts).where(and(
          eq(spaceTopicPosts.tenantId, context.tenantId),
          eq(spaceTopicPosts.spaceId, spaceId), eq(spaceTopicPosts.topicId, topicId),
          isNull(spaceTopicPosts.deletedAt),
          cursor
            ? sql`(${spaceTopicPosts.createdAt}, ${spaceTopicPosts.id}) > (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
            : undefined,
        )).orderBy(asc(spaceTopicPosts.createdAt), asc(spaceTopicPosts.id)).limit(200);
        posts.push(...page);
        if (page.length < 200) break;
        const last = page[page.length - 1];
        cursor = { createdAt: last.createdAt, id: last.id };
      }
      const attachments = await this.postFiles.listForPosts(tx, context.tenantId, posts.map((p) => p.id));
      const authorIds = [...new Set(posts.map((p) => p.authorId))];
      const authors = authorIds.length ? await tx.select({
        id: users.id,
        name: sql<string>`COALESCE(${users.displayName}, ${users.loginName}, ${users.email})`,
      }).from(users).where(and(
        eq(users.tenantId, context.tenantId), inArray(users.id, authorIds),
      )) : [];
      const authorNames = new Map(authors.map((a) => [a.id, a.name]));
      return { topic, posts, attachments, authorNames };
    });
  }

  private topicFingerprint(posts: { id: string; updatedAt: string }[]): string {
    const maxUpdated = posts.reduce((max, p) => (p.updatedAt > max ? p.updatedAt : max), '');
    const lastId = posts.length ? posts[posts.length - 1].id : '';
    return createHash('sha256')
      .update(`${posts.length}|${maxUpdated}|${lastId}`).digest('hex');
  }

  async summarizeThread(context: TenantContext, input: z.infer<typeof threadSummaryInput>) {
    await withTenantTransaction(context, async (tx) => {
      await assertAiFeatureAccess(tx, context, 'thread-summary');
    });
    const { posts, attachments, authorNames } = await this.readTopicPosts(
      context, input.spaceId, input.topicId,
    );
    if (!posts.length) {
      throw new UnprocessableEntityException({
        code: 'AI_SUMMARY_EMPTY_TOPIC', message: 'The topic has no posts to summarize',
      });
    }
    const fingerprint = this.topicFingerprint(posts);
    const existing = await withTenantTransaction(context, async (tx) => {
      const [row] = await tx.select().from(aiThreadSummaries).where(and(
        eq(aiThreadSummaries.tenantId, context.tenantId),
        eq(aiThreadSummaries.spaceId, input.spaceId),
        eq(aiThreadSummaries.topicId, input.topicId),
        eq(aiThreadSummaries.status, 'current'),
      )).orderBy(desc(aiThreadSummaries.createdAt)).limit(1);
      return row ?? null;
    });
    if (existing && existing.fingerprint === fingerprint) {
      return {
        summary: existing.summary, stale: false,
        anchors: existing.anchors, postCount: existing.postCount,
        provider: existing.provider, model: existing.model,
        createdAt: existing.createdAt,
      };
    }
    const blocks = posts.map((post, index) => {
      const files = attachments.get(post.id) ?? [];
      const attachmentNote = files.length
        ? `\n添付ファイル（名前のみ）: ${files.map((f) => f.name).join(', ')}` : '';
      const embedNote = post.embeds.length
        ? `\n埋め込み: ${post.embeds.map((e) => e.kind).join(', ')}` : '';
      return `[P${index + 1}] ${authorNames.get(post.authorId) ?? 'unknown'} (${post.createdAt}):\n${stripHtml(post.body).slice(0, 4000)}${attachmentNote}${embedNote}`;
    });
    const systemPrompt = 'You summarize a discussion thread. Use ONLY the posts given. '
      + 'Attachments are listed by name only — never claim to know their contents. '
      + 'Reply with ONLY a JSON object: {"summary":"...","anchors":["P1","P3"]} where anchors are the markers of the posts the summary is based on. '
      + 'Write the summary in Japanese.';
    let summaryText: string | null = null;
    let anchorMarkers: string[] = [];
    let provider = '';
    let model = '';
    const CHUNK = 16000;
    const chunks: { text: string; firstMarker: string }[] = [];
    let current = '';
    let currentFirst = '';
    blocks.forEach((block, index) => {
      if (current && current.length + block.length > CHUNK) {
        chunks.push({ text: current, firstMarker: currentFirst });
        current = ''; currentFirst = '';
      }
      if (!current) currentFirst = `P${index + 1}`;
      current += (current ? '\n\n' : '') + block;
    });
    if (current) chunks.push({ text: current, firstMarker: currentFirst });
    if (chunks.length === 1) {
      const result = await this.gateway.invoke(context, {
        feature: 'thread-summary',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `Thread posts:\n${chunks[0].text}` },
        ],
      });
      const parsed = parseAiJson(result.text);
      summaryText = asString(parsed?.summary, 12000);
      anchorMarkers = Array.isArray(parsed?.anchors)
        ? parsed.anchors.filter((m): m is string => typeof m === 'string') : [];
      provider = result.provider; model = result.model;
    } else {
      const partials: string[] = [];
      for (const chunk of chunks) {
        const result = await this.gateway.invoke(context, {
          feature: 'thread-summary',
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: `Thread posts (partial):\n${chunk.text}` },
          ],
        });
        const parsed = parseAiJson(result.text);
        const partial = asString(parsed?.summary, 6000);
        if (partial) partials.push(partial);
        provider = result.provider; model = result.model;
      }
      const merged = await this.gateway.invoke(context, {
        feature: 'thread-summary',
        messages: [
          {
            role: 'system',
            content: 'Merge these partial summaries of one thread into a single summary. '
              + 'Reply with ONLY a JSON object: {"summary":"..."}. Write in Japanese.',
          },
          { role: 'user', content: partials.join('\n---\n') },
        ],
      });
      summaryText = asString(parseAiJson(merged.text)?.summary, 12000);
      // Anchors for chunked runs: the first post of each chunk.
      anchorMarkers = chunks.map((chunk) => chunk.firstMarker);
      provider = merged.provider; model = merged.model;
    }
    if (!summaryText) {
      throw new UnprocessableEntityException({
        code: 'AI_SUMMARY_EMPTY', message: 'The model returned no summary',
      });
    }
    const validMarkers = new Set(posts.map((_, index) => `P${index + 1}`));
    const anchors = anchorMarkers
      .filter((marker) => validMarkers.has(marker))
      .map((marker) => ({ postId: posts[Number(marker.slice(1)) - 1].id }));
    const row = await withTenantTransaction(context, async (tx) => {
      await tx.update(aiThreadSummaries).set({ status: 'superseded' }).where(and(
        eq(aiThreadSummaries.tenantId, context.tenantId),
        eq(aiThreadSummaries.spaceId, input.spaceId),
        eq(aiThreadSummaries.topicId, input.topicId),
        eq(aiThreadSummaries.status, 'current'),
      ));
      const [inserted] = await tx.insert(aiThreadSummaries).values({
        tenantId: context.tenantId, spaceId: input.spaceId, topicId: input.topicId,
        summary: summaryText!, anchors, fingerprint, postCount: posts.length,
        provider, model, createdBy: context.userId,
      }).returning();
      await writeTenantAudit(tx, context, 'ai_thread_summary.create', 'space_topic', input.topicId, {
        summaryId: inserted.id, postCount: posts.length,
      });
      return inserted;
    });
    return {
      summary: row.summary, stale: false, anchors: row.anchors,
      postCount: row.postCount, provider: row.provider, model: row.model,
      createdAt: row.createdAt,
    };
  }

  async getThreadSummary(context: TenantContext, input: z.infer<typeof threadSummaryInput>) {
    const { posts } = await this.readTopicPosts(context, input.spaceId, input.topicId);
    const fingerprint = this.topicFingerprint(posts);
    const row = await withTenantTransaction(context, async (tx) => {
      const [current] = await tx.select().from(aiThreadSummaries).where(and(
        eq(aiThreadSummaries.tenantId, context.tenantId),
        eq(aiThreadSummaries.spaceId, input.spaceId),
        eq(aiThreadSummaries.topicId, input.topicId),
        eq(aiThreadSummaries.status, 'current'),
      )).orderBy(desc(aiThreadSummaries.createdAt)).limit(1);
      return current ?? null;
    });
    if (!row) return { summary: null, stale: false, anchors: [], postCount: posts.length };
    return {
      summary: row.summary,
      stale: row.fingerprint !== fingerprint,
      anchors: row.anchors, postCount: row.postCount,
      provider: row.provider, model: row.model,
      createdAt: row.createdAt,
    };
  }

  // ----------------------------------------------------------- X-AI4 -------
  // Process-setting proposals on the shared proposal framework (U3-02).
  // Completeness is enforced, never improvised: a proposed action whose
  // assignee sources are missing or unresolvable, or a description whose
  // requirements the model flags as uncertain, returns a clarification
  // list (422) and creates NO proposal — the model may not fill gaps.
  // Landing granularity: each add item carries its fragment; the single
  // 'graph' item carries the merged graph the framework lands. The
  // prepare-decision endpoint rewrites that graph from ONLY the items
  // the user actually checked, preserving per-item adoption semantics.
  private async currentGraph(context: TenantContext, appId: string): Promise<WorkflowGraph> {
    const settings = await this.workflows.settings(context, appId);
    if (settings.draft) return settings.draft;
    const published = settings.versions
      .filter((v) => v.status === 'published').map((v) => v.version);
    if (!published.length) return { states: [], actions: [] };
    return this.workflows.version(context, appId, Math.max(...published));
  }

  async proposeProcess(context: TenantContext, input: z.infer<typeof processProposeInput>) {
    await withTenantTransaction(context, async (tx) => {
      await assertAiFeatureAccess(tx, context, 'process-settings');
      await this.schema.managedApp(tx, context, input.appId);
    });
    const graph = await this.currentGraph(context, input.appId);
    const directory = await withTenantTransaction(context, (tx) => this.schema
      .directoryOptions(tx, context, new Set(['user', 'organization', 'group'])));
    const directoryIds = {
      user: new Set(directory.user.map((o) => o.id)),
      organization: new Set(directory.organization.map((o) => o.id)),
      group: new Set(directory.group.map((o) => o.id)),
    };
    const stateDigest = graph.states.map((s) => ({
      code: s.code, name: s.name, initial: s.initial, terminal: s.terminal,
    }));
    const actionDigest = graph.actions.map((a) => {
      const from = graph.states.find((s) => s.id === a.fromStateId)?.code;
      const to = graph.states.find((s) => s.id === a.toStateId)?.code;
      return { name: a.name, fromCode: from, toCode: to };
    });
    const result = await this.gateway.invoke(context, {
      feature: 'process-settings',
      targetAppIds: [input.appId],
      messages: [
        {
          role: 'system',
          content: 'You extend an existing approval workflow INCREMENTALLY. Propose only NEW states and NEW actions; existing ones stay untouched. '
            + 'Every new action MUST name its assignees: each assignee is {"kind":"creator"} / {"kind":"previous"} / {"kind":"user","id":"<directory id>"} / {"kind":"organization","id":"..."} / {"kind":"group","id":"..."}. '
            + 'If the description does not determine an assignee, a transition, or any condition the flow needs, DO NOT guess: list it under "uncertainties" instead. '
            + 'Reply with ONLY a JSON object: {"states":[{"code":"snake_case","name":"...","initial":false,"terminal":false,"assignees":[...],"rationale":"...","sourceRef":"<quote from description>"}],'
            + '"actions":[{"name":"...","fromCode":"...","toCode":"...","assignees":[...],"rationale":"...","sourceRef":"..."}],"uncertainties":["..."]}. '
            + 'Write rationales in the user\'s language.',
        },
        {
          role: 'user',
          content: `Current states: ${JSON.stringify(stateDigest)}\nCurrent actions: ${JSON.stringify(actionDigest)}\nDirectory ids you may reference: ${JSON.stringify({ user: [...directoryIds.user].slice(0, 50), organization: [...directoryIds.organization].slice(0, 50), group: [...directoryIds.group].slice(0, 50) })}\n\nDescription:\n${input.description}`,
        },
      ],
    });
    const parsed = parseAiJson(result.text);
    const clarifications: string[] = [];
    if (Array.isArray(parsed?.uncertainties)) {
      for (const entry of parsed.uncertainties) {
        const text = asString(entry, 500);
        if (text) clarifications.push(text);
      }
    }
    const validAssignees = (raw: unknown): { kind: string; id?: string }[] | null => {
      if (!Array.isArray(raw) || !raw.length) return null;
      const out: { kind: string; id?: string }[] = [];
      for (const entry of raw) {
        const assignee = asRecord(entry);
        const kind = asString(assignee?.kind, 32) ?? '';
        if (kind === 'creator' || kind === 'previous') { out.push({ kind }); continue; }
        if (kind === 'user' || kind === 'organization' || kind === 'group') {
          const id = asString(assignee?.id, 64) ?? '';
          if (!directoryIds[kind].has(id)) return null;
          out.push({ kind, id });
          continue;
        }
        return null;
      }
      return out;
    };
    const knownCodes = new Set(graph.states.map((s) => s.code));
    const newStates: { code: string; name: string; initial: boolean; terminal: boolean; assignees: { kind: string; id?: string }[]; rationale: string; sourceRef?: string }[] = [];
    const rawStates = Array.isArray(parsed?.states) ? parsed.states : [];
    for (const raw of rawStates) {
      const state = asRecord(raw);
      const code = asString(state?.code, 64) ?? '';
      const name = asString(state?.name, 120);
      if (!state || !name || !/^[a-z][a-z0-9_-]{0,63}$/.test(code)) {
        clarifications.push(`状態コードが不正です: ${code || '?'}`);
        continue;
      }
      if (knownCodes.has(code)) {
        clarifications.push(`状態コード ${code} は既存と重複しています`);
        continue;
      }
      const assignees = validAssignees(state.assignees);
      if (!assignees) {
        clarifications.push(`状態 ${code} の担当者が特定できません`);
        continue;
      }
      knownCodes.add(code);
      newStates.push({
        code, name,
        initial: state.initial === true, terminal: state.terminal === true,
        assignees,
        rationale: asString(state.rationale, 1000) ?? '',
        sourceRef: asString(state.sourceRef, 300) ?? undefined,
      });
    }
    const newActions: { name: string; fromCode: string; toCode: string; assignees: { kind: string; id?: string }[]; rationale: string; sourceRef?: string }[] = [];
    const rawActions = Array.isArray(parsed?.actions) ? parsed.actions : [];
    for (const raw of rawActions) {
      const action = asRecord(raw);
      const name = asString(action?.name, 120);
      const fromCode = asString(action?.fromCode, 64) ?? '';
      const toCode = asString(action?.toCode, 64) ?? '';
      if (!action || !name) { clarifications.push('アクション名が不足しています'); continue; }
      if (!knownCodes.has(fromCode) || !knownCodes.has(toCode)) {
        clarifications.push(`アクション「${name}」の遷移元/先が特定できません (${fromCode} -> ${toCode})`);
        continue;
      }
      const assignees = validAssignees(action.assignees);
      if (!assignees) {
        clarifications.push(`アクション「${name}」の実行者が特定できません`);
        continue;
      }
      newActions.push({
        name, fromCode, toCode, assignees,
        rationale: asString(action.rationale, 1000) ?? '',
        sourceRef: asString(action.sourceRef, 300) ?? undefined,
      });
    }
    if (clarifications.length) {
      throw new UnprocessableEntityException({
        code: 'AI_PROPOSAL_CLARIFICATION_NEEDED',
        message: 'The proposal is incomplete; clarification is required before anything is drafted',
        clarifications,
      });
    }
    if (!newStates.length && !newActions.length) {
      throw new UnprocessableEntityException({
        code: 'AI_PROPOSAL_EMPTY', message: 'The model proposed no new states or actions',
      });
    }
    const stateIdByCode = new Map(graph.states.map((s) => [s.code, s.id]));
    const mergedStates = [...graph.states];
    for (const state of newStates) {
      const id = randomUUID();
      stateIdByCode.set(state.code, id);
      mergedStates.push({
        id, code: state.code, name: state.name,
        initial: state.initial, terminal: state.terminal,
        assignees: state.assignees as never,
      });
    }
    const mergedActions = [...graph.actions];
    const stateItems: AiProposalItem[] = newStates.map((state, index) => ({
      id: `add-state-${index + 1}`, change: 'add',
      title: `状態追加： ${state.name} (${state.code})`,
      rationale: {
        text: state.rationale || 'AI 提案',
        refs: [{ label: state.name, source: state.sourceRef ?? 'user-description' }],
      },
      ...(state.sourceRef ? { sourceRef: state.sourceRef } : {}),
      payload: {
        state: {
          id: stateIdByCode.get(state.code), code: state.code, name: state.name,
          initial: state.initial, terminal: state.terminal, assignees: state.assignees,
        },
      },
    }));
    const actionItems: AiProposalItem[] = newActions.map((action, index) => ({
      id: `add-action-${index + 1}`, change: 'add',
      title: `アクション追加： ${action.name}`,
      rationale: {
        text: action.rationale || 'AI 提案',
        refs: [{ label: action.name, source: action.sourceRef ?? 'user-description' }],
      },
      ...(action.sourceRef ? { sourceRef: action.sourceRef } : {}),
      payload: {
        action: {
          id: randomUUID(), name: action.name,
          fromStateId: stateIdByCode.get(action.fromCode),
          toStateId: stateIdByCode.get(action.toCode),
          conditions: [], assignees: action.assignees,
        },
      },
    }));
    for (const action of actionItems) {
      const fragment = asRecord(asRecord(action.payload)?.action);
      if (fragment) {
        mergedActions.push({
          id: String(fragment.id), name: String(fragment.name),
          fromStateId: String(fragment.fromStateId), toStateId: String(fragment.toStateId),
          conditions: [], assignees: (fragment.assignees ?? []) as never,
        });
      }
    }
    const items: AiProposalItem[] = [
      ...graph.states.map((state, index) => ({
        id: `keep-state-${index + 1}`, change: 'unchanged' as const,
        title: `現状維持： ${state.name} (${state.code})`,
        rationale: {
          text: '既存状態は変更しません（サーバ側で自動付与）',
          refs: [{ label: state.name, source: 'current-workflow' }],
        },
        sourceRef: `current-workflow:${state.code}`,
      })),
      ...graph.actions.map((action, index) => ({
        id: `keep-action-${index + 1}`, change: 'unchanged' as const,
        title: `現状維持： ${action.name}`,
        rationale: {
          text: '既存アクションは変更しません（サーバ側で自動付与）',
          refs: [{ label: action.name, source: 'current-workflow' }],
        },
        sourceRef: `current-workflow:${action.id}`,
      })),
      ...stateItems,
      ...actionItems,
      {
        id: 'graph', change: 'add',
        title: 'プロセス図（全体）',
        rationale: {
          text: '採用された追加項目をすべて含む統合グラフです。部分採用する場合は prepare-decision で再構成してください。',
          refs: [],
        },
        payload: { graph: { states: mergedStates, actions: mergedActions } },
      },
    ];
    return this.proposals.create(context, {
      kind: 'process-config', feature: 'process-settings', targetAppId: input.appId,
      title: `プロセス設定の増分提案 (状態 ${newStates.length} / アクション ${newActions.length})`,
      items,
    });
  }

  // Rewrite the graph item of a process proposal so it contains ONLY the
  // add items the user actually checked (plus the untouched base graph).
  async prepareProcessDecision(
    context: TenantContext, proposalId: string,
    input: z.infer<typeof prepareDecisionInput>,
  ) {
    const loaded = await withTenantTransaction(context, async (tx) => {
      const [row] = await tx.select().from(aiProposals).where(and(
        eq(aiProposals.tenantId, context.tenantId), eq(aiProposals.id, proposalId),
      ));
      if (!row || row.kind !== 'process-config' || row.status !== 'draft') {
        throw new NotFoundException('Unknown proposal');
      }
      const member = await memberOf(tx, context);
      if (row.createdBy !== context.userId && !member?.isAdmin) {
        throw new NotFoundException('Unknown proposal');
      }
      return row;
    });
    const byId = new Map(loaded.items.map((item) => [item.id, item]));
    const adopted = input.adoptItemIds.map((id) => byId.get(id));
    if (adopted.some((item) => !item || item.change !== 'add' || item.id === 'graph')) {
      throw new BadRequestException('adoptItemIds must reference add items of this proposal');
    }
    const graph = await this.currentGraph(context, loaded.targetAppId);
    const states = [...graph.states];
    const actions = [...graph.actions];
    for (const item of adopted) {
      const payload = asRecord(item!.payload) ?? {};
      const state = asRecord(payload.state);
      const action = asRecord(payload.action);
      if (state) states.push(state as never);
      if (action) actions.push(action as never);
    }
    const items = loaded.items.map((item) => item.id === 'graph'
      ? { ...item, payload: { graph: { states, actions } } }
      : item);
    await withTenantTransaction(context, async (tx) => {
      await tx.update(aiProposals).set({ items, updatedAt: sql`clock_timestamp()` }).where(and(
        eq(aiProposals.tenantId, context.tenantId), eq(aiProposals.id, proposalId),
      ));
      await writeTenantAudit(tx, context, 'ai_proposal.prepare_decision', 'ai_proposal', proposalId, {
        adopted: input.adoptItemIds,
      });
    });
    return this.proposals.get(context, proposalId);
  }

  // ---------------------------------------------------------- N1-12 --------
  // App finder. Candidates are enumerated ONLY from apps the caller may
  // view (unauthorized apps never enter the count, the prompt or the
  // result). The model ranks inside the candidate set with reasons; ids
  // outside the set are stripped. No hit -> an explicit empty result
  // with deterministic rewrite suggestions, without calling the model.
  // This endpoint returns app metadata only — never record content
  // (K-4: X-AI1 and N1-12 close independently).
  async findApps(context: TenantContext, input: z.infer<typeof finderInput>) {
    type CandidateApp = {
      id: string; name: string; description: string; spaceName: string | null;
      fieldNames: string[]; score: number;
    };
    const candidates = await withTenantTransaction(context, async (tx) => {
      await assertAiFeatureAccess(tx, context, 'app-finder');
      const appRows = await tx.select().from(apps).where(and(
        eq(apps.tenantId, context.tenantId), isNull(apps.archivedAt), isNull(apps.deletedAt),
      )).orderBy(asc(apps.createdAt)).limit(200);
      const spaceRows = await tx.select({ id: spaces.id, name: spaces.name }).from(spaces)
        .where(eq(spaces.tenantId, context.tenantId));
      const spaceNames = new Map(spaceRows.map((s) => [s.id, s.name]));
      const terms = tokenizeQuery(input.query);
      const found: CandidateApp[] = [];
      for (const app of appRows) {
        let access: Awaited<ReturnType<AppSchemaService['access']>> | null = null;
        try {
          access = await this.schema.access(tx, context, app.id, 'view');
        } catch { access = null; }
        if (!access) continue;
        const fields = await this.schema.getFields(tx, context, app.id, app.publishedSchemaVersion)
          .catch(() => [] as FieldDefinition[]);
        const haystack = [
          app.name, app.description, spaceNames.get(app.spaceId ?? '') ?? '',
          ...fields.map((f) => f.name), ...fields.map((f) => f.code),
        ].join('\n').toLowerCase();
        const score = terms.filter((term) => haystack.includes(term)).length;
        if (score > 0) {
          found.push({
            id: app.id, name: app.name, description: app.description,
            spaceName: app.spaceId ? spaceNames.get(app.spaceId) ?? null : null,
            fieldNames: fields.map((f) => f.name), score,
          });
        }
      }
      return found.sort((a, b) => b.score - a.score).slice(0, 30);
    });
    const deterministicSuggestions = (): string[] => {
      const terms = tokenizeQuery(input.query);
      const suggestions: string[] = [];
      if (terms.length > 1) {
        suggestions.push(`キーワードを1つに絞る（例: 「${terms[0]}」）`);
      }
      suggestions.push('アプリ名の一部で探す');
      suggestions.push('項目名（例: 顧客名・金額）で探す');
      return suggestions;
    };
    if (!candidates.length) {
      return {
        results: [], suggestions: deterministicSuggestions(),
        candidateCount: 0, note: 'no-matching-apps',
      };
    }
    const result = await this.gateway.invoke(context, {
      feature: 'app-finder',
      messages: [
        {
          role: 'system',
          content: 'You rank candidate business apps for a user\'s need. Use ONLY the candidates given; never invent an app. '
            + 'Reply with ONLY a JSON object: {"results":[{"marker":"A1","reason":"..."}],"suggestions":["..."]}. '
            + 'Write reasons in the user\'s language.',
        },
        {
          role: 'user',
          content: `Need:\n${input.query}\n\nCandidates:\n${candidates.map((c, i) => `[A${i + 1}] ${c.name}${c.spaceName ? ` （スペース: ${c.spaceName})` : ''}\n説明: ${c.description || '（なし）'}\n項目: ${c.fieldNames.join(', ')}`).join('\n\n')}`,
        },
      ],
    });
    const parsed = parseAiJson(result.text);
    const byMarker = new Map(candidates.map((c, i) => [`A${i + 1}`, c]));
    const results: { appId: string; name: string; reason: string }[] = [];
    if (Array.isArray(parsed?.results)) {
      for (const raw of parsed.results) {
        const entry = asRecord(raw);
        const marker = asString(entry?.marker, 8) ?? '';
        const candidate = byMarker.get(marker);
        if (!candidate || results.some((r) => r.appId === candidate.id)) continue;
        results.push({
          appId: candidate.id, name: candidate.name,
          reason: asString(entry?.reason, 500) ?? '',
        });
      }
    }
    const suggestions = Array.isArray(parsed?.suggestions)
      ? parsed.suggestions.filter((s: unknown): s is string => typeof s === 'string').slice(0, 5)
      : [];
    return {
      results,
      suggestions: suggestions.length ? suggestions : deterministicSuggestions(),
      candidateCount: candidates.length,
    };
  }
}

// ------------------------------------------------------------- controller --

@ApiTags('ai')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant/ai/features')
export class AiFeaturesController {
  constructor(private readonly features: AiFeaturesService) {}

  @Post('app-creation/propose')
  proposeStructure(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.features.proposeStructure(context, parseInput(proposeStructureInput, body));
  }

  @Post('app-review/run')
  runReview(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.features.runReview(context, parseInput(reviewRunInput, body));
  }

  @Get('app-review/runs')
  listReviewRuns(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    const { appId } = parseInput(appScopedQuery, query);
    return this.features.listReviewRuns(context, appId);
  }

  @HttpCode(200)
  @Post('record-search/ask')
  askRecords(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.features.askRecords(context, parseInput(recordSearchInput, body));
  }

  @Post('record-analysis/analyze')
  analyzeRecords(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.features.analyzeRecords(context, parseInput(analysisInput, body));
  }

  @Get('record-analysis/runs')
  listAnalysisRuns(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    const { appId } = parseInput(appScopedQuery, query);
    return this.features.listAnalysisRuns(context, appId);
  }

  @HttpCode(200)
  @Post('record-analysis/runs/:runId/actions/:actionId/draft')
  draftAnalysisAction(
    @AuthenticatedTenant() context: TenantContext,
    @Param('runId') runId: string,
    @Param('actionId') actionId: string,
    @Body() body: unknown,
  ) {
    return this.features.draftAnalysisAction(
      context, parseInput(identifier, runId), parseInput(identifier, actionId),
      parseInput(analysisDraftInput, body),
    );
  }

  @Post('thread-summary/summarize')
  summarizeThread(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.features.summarizeThread(context, parseInput(threadSummaryInput, body));
  }

  @Get('thread-summary')
  getThreadSummary(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.features.getThreadSummary(context, parseInput(threadSummaryInput, query));
  }

  @Post('process-settings/propose')
  proposeProcess(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.features.proposeProcess(context, parseInput(processProposeInput, body));
  }

  @HttpCode(200)
  @Post('process-settings/proposals/:proposalId/prepare-decision')
  prepareProcessDecision(
    @AuthenticatedTenant() context: TenantContext,
    @Param('proposalId') proposalId: string,
    @Body() body: unknown,
  ) {
    return this.features.prepareProcessDecision(
      context, parseInput(identifier, proposalId), parseInput(prepareDecisionInput, body),
    );
  }

  @HttpCode(200)
  @Post('app-finder/find')
  findApps(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.features.findApps(context, parseInput(finderInput, body));
  }
}
