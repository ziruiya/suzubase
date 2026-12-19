import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Injectable, NotFoundException, Param, Post, Put, Query, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, appCustomizationResources, apps, automationRuleVersions, automationRules, automationWebhookEndpoints, eq, groupMembers, inArray, isNull,
  records, sql, tenantMembers, testrunActions, testrunRecords, testrunSessions, users,
  workflowActions, workflowDefinitions, workflowStates,
  type TenantContext, type TenantTransaction,
  withTenantTransaction,
} from '@suzubase/db';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppSchemaService } from './app-schema';
import { AuthorizationService } from './authorization';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { identifier, parseInput } from './validation';
import { isRecordInput, type Formula, type TableRow } from '@suzubase/shared-types';
import { trialCalculateFields } from './formula';

// TRACK-T: preset-role test run (試してみる) for the designer.
//
// Isolation invariant: this module is the ONLY code path behind the
// /testrun routes and it writes exclusively to the testrun_* tables. It
// never inserts into records / notifications / outbox / automation runs /
// webhook deliveries, never enqueues a webhook and never mints a session
// for another identity: the "roles" here are simulated labels stored on
// the test-run session itself, always operated by the designer user who
// opened it.
//
// Data-scope contract (R2 TRACK-B, B-M04): the DEFAULT data of a test run
// is synthetic — shadow records created inside the session plus simulated
// action previews. The single deliberate exception is lookup-refs: a
// read-only master-data reference returning {id, label} of records of the
// app a draft lookup field explicitly references, filtered by the actual
// operator's own record- and field-level authorization (see lookupRefs).
// The preset role never widens or narrows that authorization.

const roleInput = z.strictObject({ role: z.enum(['submitter', 'approver']).optional() });
const roleRequiredInput = z.strictObject({ role: z.enum(['submitter', 'approver']) });
const recordInput = z.strictObject({ data: z.record(z.string(), z.unknown()) });
const transitionInput = z.strictObject({ to: z.enum(['submitted', 'approved', 'completed']) });

type TestrunRole = 'submitter' | 'approver';
type TestrunStatus = 'draft' | 'submitted' | 'approved' | 'completed';

const TRANSITIONS: Record<TestrunStatus, { to: TestrunStatus; role: TestrunRole } | undefined> = {
  draft: { to: 'submitted', role: 'submitter' },
  submitted: { to: 'approved', role: 'approver' },
  approved: { to: 'completed', role: 'approver' },
  completed: undefined,
};

function renderTemplate(template: string, data: Record<string, unknown>): string {
  return template.replace(/\{\{([^}]+)\}\}/g, (_match, fieldId: string) => {
    const value = data[fieldId.trim()];
    return value === undefined || value === null ? '' : String(value);
  });
}

// R2 TRACK-B (B-M05): every shadow result carries an honesty label.
// - 'simulated': evaluated with the real rule/condition semantics.
// - 'potential': the action is only shown as a possibility; its full
//   preconditions were not (or cannot be) verified here.
// - 'indeterminate': the outcome cannot be determined in the test run.
type Fidelity = 'simulated' | 'potential' | 'indeterminate';

type ConditionItem = { fieldId: string; operator: string; value?: unknown };
type ConditionGroup = { operator: 'and' | 'or'; groups: { conditions: ConditionItem[] }[] };

function collectionOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value) {
    try { const parsed: unknown = JSON.parse(value); if (Array.isArray(parsed)) return parsed; } catch { /* scalar */ }
    return [value];
  }
  return value === undefined || value === null || value === '' ? [] : [value];
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return String(a ?? '') === String(b ?? '');
}

/** Evaluate one automation condition item against shadow data. Returns
 * undefined when the operator cannot be decided in the test run. */
function evaluateCondition(data: Record<string, unknown>, item: ConditionItem): boolean | undefined {
  const left = data[item.fieldId];
  const right = item.value;
  switch (item.operator) {
    case 'empty': return left === undefined || left === null || left === '' || (Array.isArray(left) && !left.length);
    case 'nonempty': return !(left === undefined || left === null || left === '' || (Array.isArray(left) && !left.length));
    case 'eq': return valuesEqual(left, right);
    case 'ne': return left !== undefined && !valuesEqual(left, right);
    case 'contains': {
      const values = collectionOf(left);
      return values.length ? values.some((value) => valuesEqual(value, right))
        : typeof left === 'string' && left.includes(String(right ?? ''));
    }
    case 'not_contains': {
      const values = collectionOf(left);
      return values.length ? !values.some((value) => valuesEqual(value, right))
        : left === undefined || left === null || (typeof left === 'string' && !left.includes(String(right ?? '')));
    }
    case 'in': {
      if (!Array.isArray(right)) return false;
      const values = collectionOf(left);
      return values.length ? values.some((entry) => right.some((value) => valuesEqual(entry, value)))
        : right.some((value) => valuesEqual(left, value));
    }
    case 'contains_any': return Array.isArray(right) && collectionOf(left).some((entry) => right.some((value) => valuesEqual(entry, value)));
    case 'contains_all': return Array.isArray(right) && right.every((value) => collectionOf(left).some((entry) => valuesEqual(entry, value)));
    // 'changed_to' compares against a previous value; the shadow run keeps
    // no before-image, so the honest answer is "cannot be determined".
    case 'changed_to': return undefined;
    case 'gt': case 'lt': case 'gte': case 'lte': {
      if (left === undefined || left === null || right === null || right === undefined) return false;
      const numeric = (value: unknown) => typeof value === 'number' || (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value));
      const order = numeric(left) && numeric(right)
        ? Math.sign(Number(left) - Number(right))
        : Math.sign(String(left).localeCompare(String(right)));
      return item.operator === 'gt' ? order > 0 : item.operator === 'lt' ? order < 0 : item.operator === 'gte' ? order >= 0 : order <= 0;
    }
    default: return undefined;
  }
}

/** Three-valued group evaluation: false beats indeterminate beats true. */
function evaluateConditionGroup(data: Record<string, unknown>, group: ConditionGroup | undefined): boolean | undefined {
  if (!group || !group.groups?.length) return true;
  const results = group.groups.map(({ conditions }) => {
    let sawIndeterminate = false;
    for (const item of conditions) {
      const result = evaluateCondition(data, item);
      if (result === false) return false;
      if (result === undefined) sawIndeterminate = true;
    }
    return sawIndeterminate ? undefined : true;
  });
  if (group.operator === 'and') {
    if (results.some((result) => result === false)) return false;
    if (results.some((result) => result === undefined)) return undefined;
    return true;
  }
  if (results.some((result) => result === true)) return true;
  if (results.some((result) => result === undefined)) return undefined;
  return false;
}

// NB-G03: formal-rule coverage of the test run. docs/testrun-semantics.md is
// the written contract for this table; keep both in step.
//
// 'simulated'  — createRecord below applies this formal rule with the same
//                outcome as the formal create (a violation is a 400).
// 'unverified' — the formal record pipeline (records.ts persistCreate /
//                normalizeData) applies this rule but the test run does NOT;
//                a shadow record that passes here may still be refused or
//                stored differently by the formal create.
type RuleState = 'simulated' | 'unverified';
type CoverageRule = { rule: string; state: RuleState; appliesWhen: 'value' | 'always' };
type CoverageField = Awaited<ReturnType<AppSchemaService['getFields']>>[number];

const UNVERIFIED_LABEL: Record<string, string> = {
  'disabled-option': '無効化された選択肢の拒否',
  'decimal-places': '小数桁の丸め',
  'value-range': '数値の最小値・最大値',
  'length-range': '文字数の最小・最大',
  format: '値の形式（日付・時刻・URL・電話・メール）',
  directory: 'ユーザー・組織・グループの実在と候補制限',
  'unique-value': '重複禁止（正式データとの照合）',
  'default-value': '初期値の自動入力',
  'auto-number': '自動採番',
  calculation: '計算式の計算',
  'calculation-external': '計算式の計算（他のレコードの値を使うため試し用では計算しません）',
  lookup: 'ルックアップの取得とコピー',
  'lookup-copy-target': 'ルックアップのコピー先（読み取り専用）',
  subtable: 'テーブル（行の検証）',
  attachment: '添付ファイルの検証',
  'rich-text': 'リッチテキストの無害化',
  'no-options': '選択肢が未設定の項目への入力',
  'read-only-input': '入力できない項目（自動採番・レイアウト）への値',
  'input-shape': '値の形（文字列であること・改行・制御文字・選択肢の配列形式・桁数上限）',
};

/** Value-level divergence: true when the test run's lenient checks accept
 * this value but the formal pipeline (records.ts dataInput + normalizeData
 * via field-values.ts normalizeValue) treats it differently. Checked per
 * record, so well-formed values keep their determinate verdict. */
function formalShapeDiffers(type: string, required: boolean, value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'string') return true; // formal dataInput accepts strings only
  if (/[\x00\p{Surrogate}]/u.test(value)) return true;
  if (type !== 'multiline' && type !== 'richText' && /[\r\n\u2028\u2029]/u.test(value)) return true;
  if (type === 'number' && value.length > 200) return true;
  if (type === 'checkbox' || type === 'multiselect') {
    if (value === '') return false;
    try {
      const parsed: unknown = JSON.parse(value);
      if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) return true;
      if (required && !parsed.length) return true; // formal: '[]' fails required
    } catch { return true; }
  }
  return false;
}

/**
 * CORE-B4: which formula fields the test run may evaluate in the shadow
 * context. A formula is shadow-safe when every field it references --
 * transitively, through other formula fields -- is either a plain field
 * of this app (its value comes from the shadow record itself), a column
 * of one of this app's own subtables (the shadow record's own rows), or
 * another shadow-safe formula field. References that reach other records
 * (lookup / related) or value-less structures (attachment, rich text,
 * a table itself) are NOT safe: evaluating them here would read formal
 * data the shadow context must never touch, so those formulas stay
 * unverified. A reference cycle cannot be evaluated either.
 */
export function formulaTrialSafety(fields: CoverageField[]): Map<string, boolean> {
  const byId = new Map(fields.map((field) => [field.fieldId, field]));
  const columns = new Set(fields.flatMap((field) => (field.table?.fields ?? []).map((column) => column.fieldId)));
  const memo = new Map<string, boolean>();
  const active = new Set<string>();
  const visit = (formula: Formula, state: { safe: boolean }) => {
    for (const token of formula) {
      if (!state.safe) return;
      if (token.kind === 'function') {
        for (const arg of token.args) visit(arg, state);
        continue;
      }
      if (token.kind !== 'field') continue;
      if (columns.has(token.fieldId)) continue;
      const target = byId.get(token.fieldId);
      if (!target || ['lookup', 'related', 'attachment', 'richText', 'table'].includes(target.type)
        || !fieldSafe(target)) {
        state.safe = false;
      }
    }
  };
  const fieldSafe = (field: CoverageField): boolean => {
    if (!field.formula) return true;
    const cached = memo.get(field.fieldId);
    if (cached !== undefined) return cached;
    if (active.has(field.fieldId)) return false;
    active.add(field.fieldId);
    const state = { safe: true };
    visit(field.formula, state);
    active.delete(field.fieldId);
    memo.set(field.fieldId, state.safe);
    return state.safe;
  };
  for (const field of fields) if (field.formula) fieldSafe(field);
  return memo;
}

/** Per-field formal-rule coverage of the test run (static, from the draft
 * field definitions). Exported for the regression suite and the docs. */
export function fieldRuleCoverage(fields: CoverageField[]) {
  const trialSafety = formulaTrialSafety(fields);
  const copyTargets = new Set(fields.flatMap((field) => field.lookup?.copies.map(({ targetFieldId }) => targetFieldId) ?? []));
  // The formal create resolves a lookup from the value of its LOCAL KEY
  // field (records.ts resolveLookups), not from the lookup field itself.
  const lookupKeys = new Set(fields.flatMap((field) => field.lookup ? [field.lookup.localKeyFieldId] : []));
  return fields.map((field) => {
    const rules: CoverageRule[] = [];
    const simulated = (rule: string) => rules.push({ rule, state: 'simulated', appliesWhen: 'value' });
    const unverified = (rule: string, appliesWhen: 'value' | 'always' = 'value') =>
      rules.push({ rule, state: 'unverified', appliesWhen });
    const attributes = field.attributes ?? {};
    if (field.type === 'calculation' || field.type === 'related') simulated('read-only');
    else if (field.required) simulated('required');
    if (field.type === 'number') {
      simulated('number-shape');
      if (attributes.decimalPlaces !== undefined) unverified('decimal-places');
      if (attributes.minValue !== undefined || attributes.maxValue !== undefined) unverified('value-range');
    }
    if (['select', 'radio', 'checkbox', 'multiselect'].includes(field.type)) {
      // With no options the formal create refuses every value; createRecord
      // only checks membership when options exist.
      if (!field.options.length) unverified('no-options');
      else {
        simulated('option-membership');
        if (field.options.some((option) => option.disabled)) unverified('disabled-option');
      }
    }
    // autoNumber / layout are not record inputs: the formal create refuses
    // a supplied value as read-only; createRecord does not check them.
    if (field.type === 'autoNumber' || field.type === 'layout') unverified('read-only-input');
    if (['text', 'multiline', 'url', 'phone', 'email'].includes(field.type)
      && (attributes.minLength !== undefined || attributes.maxLength !== undefined)) unverified('length-range');
    if (['date', 'time', 'datetime', 'url', 'phone', 'email'].includes(field.type)) unverified('format');
    if (['user', 'organization', 'group'].includes(field.type)) unverified('directory');
    if (field.uniqueValue) unverified('unique-value');
    if (isRecordInput(field.type) && !field.formula && field.type !== 'table'
      && attributes.defaultValue !== undefined && attributes.defaultValue !== null) unverified('default-value', 'always');
    if (field.autoNumber?.enabled) unverified('auto-number', 'always');
    // CORE-B4: formulas the shadow context can evaluate with the formal
    // engine are simulated (createRecord computes them for real); only
    // formulas whose references reach other records stay unverified.
    if (field.formula) {
      if (trialSafety.get(field.fieldId)) simulated('calculation');
      else unverified('calculation-external', 'always');
    }
    if (field.type === 'lookup' || lookupKeys.has(field.fieldId)) unverified('lookup');
    if (copyTargets.has(field.fieldId)) unverified('lookup-copy-target');
    if (field.type === 'table') unverified('subtable');
    if (field.type === 'attachment') unverified('attachment');
    if (field.type === 'richText') unverified('rich-text');
    const state: RuleState = rules.some((entry) => entry.state === 'unverified') ? 'unverified' : 'simulated';
    return {
      fieldId: field.fieldId, name: field.name, type: field.type, required: field.required, state,
      rules: rules.map(({ rule, state: ruleState, appliesWhen }) => ({
        rule, state: ruleState, appliesWhen, ...(ruleState === 'unverified' ? { label: UNVERIFIED_LABEL[rule] ?? rule } : {}),
      })),
    };
  });
}

/** Per-record verdict: 'simulated' when every formal rule that applies to
 * this data is simulated; 'indeterminate' when at least one applicable
 * formal rule is not simulated by the test run. (A violated simulated rule
 * never reaches here: createRecord refuses it with 400.) */
export function recordVerification(coverage: ReturnType<typeof fieldRuleCoverage>, data: Record<string, unknown>) {
  const isEmpty = (value: unknown) => value === undefined || value === null || value === ''
    || (Array.isArray(value) && !value.length);
  const unverified: { fieldId: string; rule: string; label: string }[] = [];
  for (const field of coverage) {
    const value = data[field.fieldId];
    if (formalShapeDiffers(field.type, field.required, value)) {
      unverified.push({ fieldId: field.fieldId, rule: 'input-shape', label: UNVERIFIED_LABEL['input-shape'] });
    }
    for (const entry of field.rules) {
      if (entry.state !== 'unverified') continue;
      // 'default-value' is filled by the formal create only for ABSENT keys.
      if (entry.rule === 'default-value' && Object.hasOwn(data, field.fieldId)) continue;
      if (entry.appliesWhen === 'value' && isEmpty(value)) continue;
      unverified.push({ fieldId: field.fieldId, rule: entry.rule, label: entry.label ?? entry.rule });
    }
  }
  return { state: (unverified.length ? 'indeterminate' : 'simulated') as 'simulated' | 'indeterminate', unverified };
}

@Injectable()
export class TestrunService {
  constructor(private readonly schema: AppSchemaService, private readonly authorization: AuthorizationService) {}

  /** R2 TRACK-B (B-M06): digest of the draft generation a session is bound
   * to — draft version plus every configuration layer that shapes the test
   * run. Any draft edit, publish or rollback changes it. */
  private async draftBinding(tx: TenantTransaction, context: TenantContext, appId: string,
    app: { draftSchemaVersion: number | null; publishedSchemaVersion: number }) {
    const version = app.draftSchemaVersion ?? app.publishedSchemaVersion;
    const fields = await this.schema.getFields(tx, context, appId, version);
    const snapshot = await this.schema.getVersion(tx, context, appId, version);
    const digest = createHash('sha256').update(JSON.stringify({
      version, fields,
      acl: snapshot.aclConfiguration, layout: snapshot.formLayout, views: snapshot.viewConfiguration,
      notifications: snapshot.notificationRules, categories: snapshot.categoryConfiguration,
      actions: snapshot.actions, charts: snapshot.chartConfiguration,
    })).digest('hex');
    return { draftVersion: version, configDigest: digest };
  }

  private async activeSession(tx: TenantTransaction, context: TenantContext, appId: string) {
    const [session] = await tx.select().from(testrunSessions).where(and(
      eq(testrunSessions.tenantId, context.tenantId), eq(testrunSessions.appId, appId),
      eq(testrunSessions.createdBy, context.userId), eq(testrunSessions.status, 'active'),
    ));
    if (!session) return undefined;
    // A session whose draft generation has moved on is invalid: delete it
    // (cascading to its shadow rows) instead of resurrecting stale state.
    // Sessions written before the binding existed (null digest) are
    // adopted once by openSession and invalidated here on any later read
    // path that requires a live binding.
    if (session.configDigest) {
      const app = await this.schema.managedApp(tx, context, appId);
      const binding = await this.draftBinding(tx, context, appId, app);
      if (binding.configDigest !== session.configDigest || binding.draftVersion !== session.draftVersion) {
        await tx.delete(testrunSessions).where(and(
          eq(testrunSessions.tenantId, context.tenantId), eq(testrunSessions.id, session.id)));
        return undefined;
      }
    }
    return session;
  }

  /** NB-G03: formal rules of the whole app (not tied to one field) that the
   * test run never simulates. Listed only when configured, except
   * access-control, which the preset roles never apply (always listed). */
  private async appRuleCoverage(tx: TenantTransaction, context: TenantContext, appId: string, version: number) {
    const snapshot = await this.schema.getVersion(tx, context, appId, version);
    const [appRow] = await tx.select({ workflowEnabled: apps.workflowEnabled }).from(apps)
      .where(and(eq(apps.tenantId, context.tenantId), eq(apps.id, appId)));
    const [script] = await tx.select({ id: appCustomizationResources.id }).from(appCustomizationResources).where(and(
      eq(appCustomizationResources.tenantId, context.tenantId), eq(appCustomizationResources.appId, appId),
      eq(appCustomizationResources.kind, 'javascript'), eq(appCustomizationResources.enabled, true),
      isNull(appCustomizationResources.deletedAt))).limit(1);
    const triggers = await tx.select({ trigger: automationRuleVersions.trigger }).from(automationRuleVersions)
      .innerJoin(automationRules, and(
        eq(automationRules.tenantId, automationRuleVersions.tenantId), eq(automationRules.appId, automationRuleVersions.appId),
        eq(automationRules.id, automationRuleVersions.ruleId)))
      .where(and(eq(automationRuleVersions.tenantId, context.tenantId), eq(automationRuleVersions.appId, appId),
        eq(automationRules.enabled, true), isNull(automationRules.archivedAt)));
    const items: { rule: string; label: string; state: 'unverified' }[] = [];
    const add = (rule: string, label: string) => items.push({ rule, label, state: 'unverified' });
    add('access-control', 'アプリ・レコード・項目の権限（試し用の役割には正式な権限を適用しません）');
    if (snapshot.notificationRules.length) add('notification-rules', 'アプリの通知設定（試し用では評価しません）');
    if (appRow?.workflowEnabled) add('workflow', 'プロセス管理の初期状態・担当者（試し用は簡易フローで模擬します）');
    if (snapshot.categoryConfiguration.enabled) add('categories', 'カテゴリの割り当て');
    if (script) add('customization', 'カスタマイズ（JavaScript）は試し用では実行しません');
    if (triggers.some(({ trigger }) => trigger.eventType !== 'record.created')) {
      add('automation-other-triggers', '作成以外をきっかけにする自動化（試し用では評価しません）');
    }
    return items;
  }

  private async coverage(tx: TenantTransaction, context: TenantContext, appId: string, version: number) {
    const fields = await this.schema.getFields(tx, context, appId, version);
    return { fields: fieldRuleCoverage(fields), app: await this.appRuleCoverage(tx, context, appId, version) };
  }

  private async payload(tx: TenantTransaction, context: TenantContext, session: typeof testrunSessions.$inferSelect) {
    const sessionRecords = await tx.select().from(testrunRecords).where(and(
      eq(testrunRecords.tenantId, context.tenantId), eq(testrunRecords.sessionId, session.id),
    )).orderBy(testrunRecords.createdAt);
    const actions = await tx.select().from(testrunActions).where(and(
      eq(testrunActions.tenantId, context.tenantId), eq(testrunActions.sessionId, session.id),
    )).orderBy(testrunActions.createdAt);
    const app = await this.schema.managedApp(tx, context, session.appId);
    const coverage = await this.coverage(tx, context, session.appId, app.draftSchemaVersion ?? app.publishedSchemaVersion);
    return {
      session: { id: session.id, appId: session.appId, role: session.role, status: session.status,
        draftVersion: session.draftVersion, configDigest: session.configDigest },
      coverage,
      // Every action entry is a shadow result: executed is always false and
      // the UI labels each one 実際には送っていません／書いていません.
      records: sessionRecords.map((row) => ({
        id: row.id, appId: row.appId, data: row.data, status: row.status, createdByRole: row.createdByRole,
        verification: this.verificationOf(coverage.fields, session.appId, row),
      })),
      actions: actions.map((row) => ({
        id: row.id, recordId: row.recordId, kind: row.kind, summary: row.summary, executed: row.executed,
        fidelity: ((row.summary as { fidelity?: string } | null)?.fidelity ?? 'potential') as Fidelity,
      })),
    };
  }

  /** Records an automation wrote into ANOTHER app are checked against none
   * of that app's formal rules: always indeterminate. */
  private verificationOf(fields: ReturnType<typeof fieldRuleCoverage>, sessionAppId: string,
    row: { appId: string; data: unknown }) {
    if (row.appId !== sessionAppId) {
      return { state: 'indeterminate' as const, unverified: [{ fieldId: null, rule: 'target-app-rules', label: '書き込み先アプリの正式ルール' }] };
    }
    return recordVerification(fields, (row.data ?? {}) as Record<string, unknown>);
  }

  openSession(context: TenantContext, appId: string, role: TestrunRole | undefined) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.schema.managedApp(tx, context, appId);
      const binding = await this.draftBinding(tx, context, appId, app);
      let session = await this.activeSession(tx, context, appId);
      if (!session) {
        [session] = await tx.insert(testrunSessions).values({
          id: randomUUID(), tenantId: context.tenantId, appId, createdBy: context.userId,
          role: role ?? 'submitter', status: 'active',
          draftVersion: binding.draftVersion, configDigest: binding.configDigest,
        }).returning();
      } else {
        const patch: Partial<typeof testrunSessions.$inferInsert> = {};
        if (role && session.role !== role) patch.role = role;
        if (session.configDigest !== binding.configDigest || session.draftVersion !== binding.draftVersion) {
          patch.draftVersion = binding.draftVersion;
          patch.configDigest = binding.configDigest;
        }
        if (Object.keys(patch).length) {
          [session] = await tx.update(testrunSessions).set({ ...patch, updatedAt: sql`clock_timestamp()` }).where(and(
            eq(testrunSessions.tenantId, context.tenantId), eq(testrunSessions.id, session.id),
          )).returning();
        }
      }
      return this.payload(tx, context, session);
    });
  }

  getSession(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const session = await this.activeSession(tx, context, appId);
      if (!session) throw new NotFoundException('No active test-run session');
      return this.payload(tx, context, session);
    });
  }

  setRole(context: TenantContext, appId: string, role: TestrunRole) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const session = await this.activeSession(tx, context, appId);
      if (!session) throw new NotFoundException('No active test-run session');
      const [updated] = await tx.update(testrunSessions).set({ role, updatedAt: sql`clock_timestamp()` }).where(and(
        eq(testrunSessions.tenantId, context.tenantId), eq(testrunSessions.id, session.id),
      )).returning();
      return this.payload(tx, context, updated);
    });
  }

  closeSession(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const session = await this.activeSession(tx, context, appId);
      if (!session) return { closed: false };
      // Deleting the session cascades to its shadow records and actions:
      // test-run data never survives publish/discard and never promotes.
      await tx.delete(testrunSessions).where(and(
        eq(testrunSessions.tenantId, context.tenantId), eq(testrunSessions.id, session.id),
      ));
      return { closed: true };
    });
  }

  private async shadowAutomationActions(tx: TenantTransaction, context: TenantContext, appId: string,
    sessionId: string, recordId: string, data: Record<string, unknown>) {
    const versions = await tx.select({
      ruleId: automationRuleVersions.ruleId, version: automationRuleVersions.version,
      status: automationRuleVersions.status, trigger: automationRuleVersions.trigger,
      conditions: automationRuleVersions.conditions,
      actions: automationRuleVersions.actions,
    }).from(automationRuleVersions).innerJoin(automationRules, and(
      eq(automationRules.tenantId, automationRuleVersions.tenantId),
      eq(automationRules.appId, automationRuleVersions.appId),
      eq(automationRules.id, automationRuleVersions.ruleId),
    )).where(and(
      eq(automationRuleVersions.tenantId, context.tenantId), eq(automationRuleVersions.appId, appId),
      eq(automationRules.enabled, true), isNull(automationRules.archivedAt),
    )).orderBy(automationRuleVersions.version);
    // R2 TRACK-B (B-M05): version selection is explicit. The effective
    // version is the newest PUBLISHED one; a newer DRAFT is what the
    // designer is preparing, so it is used but every result is downgraded
    // to 'potential' (未検証) — an archived-only rule never fires.
    const chosen = new Map<string, { row: typeof versions[number]; draftOnly: boolean }>();
    const byRule = new Map<string, typeof versions>();
    for (const row of versions) byRule.set(row.ruleId, [...(byRule.get(row.ruleId) ?? []), row]);
    for (const [ruleId, rows] of byRule) {
      const published = rows.filter((row) => row.status === 'published');
      const drafts = rows.filter((row) => row.status === 'draft');
      if (published.length) {
        const newestPublished = published[published.length - 1];
        const newerDraft = drafts.find((row) => row.version > newestPublished.version);
        chosen.set(ruleId, newerDraft ? { row: newerDraft, draftOnly: true } : { row: newestPublished, draftOnly: false });
      } else if (drafts.length) {
        chosen.set(ruleId, { row: drafts[drafts.length - 1], draftOnly: true });
      }
    }
    const created: typeof testrunActions.$inferSelect[] = [];
    const push = async (kind: string, summary: Record<string, unknown>) => {
      const [row] = await tx.insert(testrunActions).values({
        id: randomUUID(), tenantId: context.tenantId, sessionId, recordId,
        kind: kind as typeof testrunActions.$inferSelect.kind, summary, executed: false,
      }).returning();
      created.push(row);
    };
    for (const { row: rule, draftOnly } of chosen.values()) {
      if (rule.trigger.eventType !== 'record.created') continue;
      // Trigger conditions are really evaluated against the shadow data:
      // a rule whose conditions do not hold produces no actions, and a
      // rule whose conditions cannot be decided is reported as
      // indeterminate instead of a confident simulation.
      const snapshotResult = evaluateConditionGroup(data, rule.conditions?.eventSnapshot as ConditionGroup | undefined);
      const currentResult = evaluateConditionGroup(data, rule.conditions?.currentState as ConditionGroup | undefined);
      const conditionResult = snapshotResult === false || currentResult === false ? false
        : snapshotResult === undefined || currentResult === undefined ? undefined : true;
      if (conditionResult === false) continue;
      if (conditionResult === undefined) {
        await push('other', {
          actionType: 'automation-rule', ruleId: rule.ruleId, fidelity: 'indeterminate',
          note: '自動化の条件を試し用では判定できませんでした。正式な動作は未検証です。',
        });
        continue;
      }
      const baseFidelity: Fidelity = draftOnly ? 'potential' : 'simulated';
      for (const action of rule.actions) {
        if (action.type === 'CREATE_RECORD' && action.targetAppId) {
          const mapped: Record<string, unknown> = {};
          for (const mapping of action.mappings ?? []) {
            mapped[mapping.targetFieldId] = mapping.mode === 'source' && mapping.sourceFieldId
              ? data[mapping.sourceFieldId] ?? null : mapping.value ?? null;
          }
          const [shadow] = await tx.insert(testrunRecords).values({
            id: randomUUID(), tenantId: context.tenantId, sessionId, appId: action.targetAppId,
            data: mapped, status: 'draft', createdByRole: 'automation',
          }).returning();
          await push('create_record', {
            targetAppId: action.targetAppId, data: mapped, shadowRecordId: shadow.id, fidelity: baseFidelity,
            note: '試し用スペースの中だけで作成しました。正式なアプリには書いていません。',
          });
        } else if (action.type === 'NOTIFY') {
          const notify = action.notify ?? {};
          const wanted = new Set<string>(notify.recipientUserIds ?? []);
          if (notify.recipientGroupIds?.length) {
            const members = await tx.select({ userId: groupMembers.userId }).from(groupMembers).where(and(
              eq(groupMembers.tenantId, context.tenantId), inArray(groupMembers.groupId, notify.recipientGroupIds)));
            for (const { userId } of members) wanted.add(userId);
          }
          if (notify.recipientFieldId) {
            const raw = data[notify.recipientFieldId];
            if (typeof raw === 'string' && raw) {
              try {
                const parsed: unknown = JSON.parse(raw);
                if (Array.isArray(parsed)) parsed.forEach((id) => wanted.add(String(id)));
                else wanted.add(raw);
              } catch { wanted.add(raw); }
            }
          }
          if (notify.recipientAssignee) {
            // Simulated assignee: in the test run the approver role is the
            // assignee; no real user is resolved or contacted.
            wanted.add('role:approver');
          }
          const named = wanted.size ? await tx.select({ id: users.id, displayName: users.displayName, email: users.email })
            .from(users).where(and(eq(users.tenantId, context.tenantId),
              inArray(users.id, [...wanted].filter((id) => !id.startsWith('role:'))))) : [];
          const byId = new Map(named.map((user) => [user.id, user.displayName || user.email]));
          await push('notify', {
            recipients: [...wanted].map((id) => ({ userId: id, name: byId.get(id) ?? (id === 'role:approver' ? 'テスト承認者（試し用）' : id) })),
            title: renderTemplate(notify.title ?? '', data),
            body: renderTemplate(notify.body ?? '', data), fidelity: baseFidelity,
            note: '通知は送っていません。宛先と内容のプレビューだけを表示しています。',
          });
        } else if (action.type === 'WEBHOOK') {
          const [endpoint] = action.webhook?.endpointId ? await tx.select().from(automationWebhookEndpoints)
            .where(and(eq(automationWebhookEndpoints.tenantId, context.tenantId),
              eq(automationWebhookEndpoints.id, action.webhook.endpointId))) : [];
          await push('webhook', {
            endpointId: action.webhook?.endpointId ?? null,
            endpointUrl: endpoint?.url ?? null, fidelity: baseFidelity,
            payloadSummary: { recordId, fields: Object.fromEntries(Object.entries(data).map(([key, value]) => [key, value])) },
            note: 'Webhookは呼んでいません。送信先とペイロードの要約だけを表示しています。',
          });
        } else if (action.type === 'UPDATE_FIELDS') {
          // R2 TRACK-B (B-M05): set/clear/copy/increment/decrement are
          // computed with their real semantics; anything that cannot be
          // computed exactly is indeterminate and changes nothing.
          const updates: { fieldId: string; mode: string; value: unknown }[] = [];
          let indeterminate = false;
          for (const update of action.updates ?? []) {
            if (update.mode === 'copy') {
              updates.push({ fieldId: update.fieldId, mode: update.mode, value: update.sourceFieldId ? data[update.sourceFieldId] ?? null : null });
            } else if (update.mode === 'set') {
              updates.push({ fieldId: update.fieldId, mode: update.mode, value: update.value ?? null });
            } else if (update.mode === 'clear') {
              updates.push({ fieldId: update.fieldId, mode: update.mode, value: null });
            } else if (update.mode === 'increment' || update.mode === 'decrement') {
              const current = Number(data[update.fieldId] ?? 0);
              const delta = Number(update.value);
              if (!Number.isFinite(current) || !Number.isFinite(delta)) { indeterminate = true; break; }
              updates.push({ fieldId: update.fieldId, mode: update.mode,
                value: String(update.mode === 'increment' ? current + delta : current - delta) });
            } else { indeterminate = true; break; }
          }
          if (indeterminate) {
            await push('update_fields', { updates: [], fidelity: 'indeterminate',
              note: 'この項目更新は試し用では正確に計算できないため、結果は未検証です。' });
          } else {
            await push('update_fields', { updates, fidelity: baseFidelity, note: '試し用の記録の中だけで更新しました。' });
          }
        } else if (action.type === 'ADVANCE_WORKFLOW') {
          await push('advance_workflow', {
            workflowActionId: action.workflowActionId ?? null, fidelity: 'potential',
            note: '試し用スペースの中だけで進めました。正式な記録の状態は変えていません（フローの詳細条件は未検証です）。',
          });
        } else {
          await push('other', { actionType: action.type, fidelity: 'potential', note: '試し用では実行していません。' });
        }
      }
    }
    return created;
  }

  /**
   * CORE-B4: evaluate the shadow-safe formulas of a test-run record with
   * the formal engine (trialCalculateFields), over the submitted shadow
   * values only. Formulas whose references reach other records are
   * excluded up front (their definitions are passed with the formula
   * stripped, so nothing in this path can read a formal record), and a
   * formula that fails for this record's values is reported per field
   * instead of failing the create. Returns the data to store (submitted
   * values with computed snapshots merged in, exactly like the formal
   * create stores them), the per-field outcomes and the failures.
   */
  private evaluateShadowFormulas(fields: CoverageField[], data: Record<string, unknown>) {
    const safety = formulaTrialSafety(fields);
    const computable = fields.filter((field) => field.formula && safety.get(field.fieldId));
    const definitions = fields.map((field) =>
      field.formula && !safety.get(field.fieldId) ? { ...field, formula: null } : field);
    const values: Record<string, string> = {};
    for (const field of fields) {
      const raw = data[field.fieldId];
      if (typeof raw === 'string') values[field.fieldId] = raw;
      else if (typeof raw === 'number' || typeof raw === 'boolean') values[field.fieldId] = String(raw);
    }
    const tables = new Map<string, TableRow[]>();
    for (const field of fields) {
      if (field.type !== 'table') continue;
      const raw = data[field.fieldId];
      if (typeof raw !== 'string' || !raw) continue;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) tables.set(field.fieldId, parsed as TableRow[]);
      } catch { /* an unparseable shadow table simply has no rows to sum */ }
    }
    const computedData: Record<string, string> = { ...values };
    const trial = trialCalculateFields(definitions, computedData, tables);
    const merged: Record<string, unknown> = { ...data };
    const calculations: { fieldId: string; value: string | null; error?: string }[] = [];
    const failures: { fieldId: string; message: string }[] = [];
    for (const field of computable) {
      const failure = trial.errors.get(field.fieldId);
      if (failure) {
        delete merged[field.fieldId];
        calculations.push({ fieldId: field.fieldId, value: null, error: failure });
        failures.push({ fieldId: field.fieldId, message: failure });
        continue;
      }
      const value = trial.values.get(field.fieldId) ?? null;
      if (value === null) delete merged[field.fieldId];
      else merged[field.fieldId] = value;
      calculations.push({ fieldId: field.fieldId, value });
    }
    return { data: merged, calculations, failures };
  }

  createRecord(context: TenantContext, appId: string, data: Record<string, unknown>) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.schema.managedApp(tx, context, appId);
      const session = await this.activeSession(tx, context, appId);
      if (!session) throw new NotFoundException('No active test-run session');
      const version = app.draftSchemaVersion ?? app.publishedSchemaVersion;
      const fields = await this.schema.getFields(tx, context, appId, version);
      const known = new Set(fields.map((field) => field.fieldId));
      for (const key of Object.keys(data)) {
        if (!known.has(key)) throw new BadRequestException(`Unknown field: ${key}`);
      }
      // R2 TRACK-B (B-M05): the shadow create applies the same basic
      // contract as the formal create — required fields, option membership,
      // numeric shape and read-only (calculation/layout) fields — instead
      // of accepting anything with a known field id.
      const problems: { fieldId: string; reason: string }[] = [];
      const isEmpty = (value: unknown) => value === undefined || value === null || value === ''
        || (Array.isArray(value) && !value.length);
      for (const field of fields) {
        if (field.type === 'layout') continue;
        const value = data[field.fieldId];
        if (field.type === 'calculation' || field.type === 'related') {
          if (!isEmpty(value)) problems.push({ fieldId: field.fieldId, reason: 'read-only-field' });
          continue;
        }
        if (field.required && isEmpty(value)) {
          problems.push({ fieldId: field.fieldId, reason: 'required' });
          continue;
        }
        if (isEmpty(value)) continue;
        if (field.type === 'number' && !(typeof value === 'number' || (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)))) {
          problems.push({ fieldId: field.fieldId, reason: 'not-a-number' });
        }
        if ((field.type === 'select' || field.type === 'radio')
          && field.options.length && !field.options.some((option) => option.value === String(value))) {
          problems.push({ fieldId: field.fieldId, reason: 'option-not-allowed' });
        }
        if ((field.type === 'checkbox' || field.type === 'multiselect') && field.options.length) {
          const values = collectionOf(value).map(String);
          if (values.some((entry) => !field.options.some((option) => option.value === entry))) {
            problems.push({ fieldId: field.fieldId, reason: 'option-not-allowed' });
          }
        }
      }
      if (problems.length) {
        throw new BadRequestException({ message: 'Test-run record failed validation', problems });
      }
      // CORE-B4: formulas are evaluated on the shadow values before the
      // record is stored, so the shadow record carries the same computed
      // snapshots a formal record would (see evaluateShadowFormulas).
      const evaluated = this.evaluateShadowFormulas(fields, data);
      const shadowData = evaluated.data;
      const [record] = await tx.insert(testrunRecords).values({
        id: randomUUID(), tenantId: context.tenantId, sessionId: session.id, appId,
        data: shadowData, status: 'draft', createdByRole: session.role,
      }).returning();
      const applied: Record<string, unknown> = { ...shadowData };
      const actions = await this.shadowAutomationActions(tx, context, appId, session.id, record.id, shadowData);
      for (const entry of actions) {
        if (entry.kind !== 'update_fields') continue;
        const updates = (entry.summary as { updates?: { fieldId: string; value: unknown }[] }).updates ?? [];
        for (const update of updates) applied[update.fieldId] = update.value;
      }
      let current = record;
      if (Object.keys(applied).length !== Object.keys(shadowData).length ||
        Object.entries(applied).some(([key, value]) => value !== shadowData[key])) {
        [current] = await tx.update(testrunRecords).set({ data: applied, updatedAt: sql`clock_timestamp()` }).where(and(
          eq(testrunRecords.tenantId, context.tenantId), eq(testrunRecords.id, record.id),
        )).returning();
      }
      // NB-G03: the verdict is computed on the SUBMITTED data (what the
      // formal create would receive), not on shadow automation updates.
      // CORE-B4: a formula that failed for this record's own values is a
      // per-record unverified entry on top of the static coverage verdict.
      const baseVerification = recordVerification(fieldRuleCoverage(fields), data);
      const verification = evaluated.failures.length
        ? {
            state: 'indeterminate' as const,
            unverified: [...baseVerification.unverified, ...evaluated.failures.map(({ fieldId, message }) => ({
              fieldId, rule: 'calculation', label: '計算式の計算（エラー：' + message + '）',
            }))],
          }
        : baseVerification;
      return {
        record: { id: current.id, appId: current.appId, data: current.data, status: current.status, createdByRole: current.createdByRole,
          verification },
        calculations: evaluated.calculations,
        actions: actions.map((row) => ({ id: row.id, recordId: row.recordId, kind: row.kind, summary: row.summary, executed: row.executed,
          fidelity: ((row.summary as { fidelity?: string } | null)?.fidelity ?? 'potential') as Fidelity })),
      };
    });
  }

  transition(context: TenantContext, appId: string, recordId: string, to: TestrunStatus) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const session = await this.activeSession(tx, context, appId);
      if (!session) throw new NotFoundException('No active test-run session');
      const [record] = await tx.select().from(testrunRecords).where(and(
        eq(testrunRecords.tenantId, context.tenantId), eq(testrunRecords.sessionId, session.id),
        eq(testrunRecords.id, recordId),
      ));
      if (!record) throw new NotFoundException('Test-run record not found');
      // R2 TRACK-B (B-M05): when the app runs a real published workflow,
      // the fixed preset chain must not contradict it. If the published
      // workflow has no such transition, the outcome is indeterminate —
      // the shadow record does not move and no success is claimed.
      const [appRow] = await tx.select({ workflowEnabled: apps.workflowEnabled })
        .from(apps).where(and(
          eq(apps.tenantId, context.tenantId), eq(apps.id, appId)));
      if (appRow?.workflowEnabled) {
        const [definition] = await tx.select().from(workflowDefinitions).where(and(
          eq(workflowDefinitions.tenantId, context.tenantId), eq(workflowDefinitions.appId, appId),
          eq(workflowDefinitions.status, 'published'),
        )).orderBy(sql`${workflowDefinitions.version} DESC`).limit(1);
        if (definition) {
          const states = await tx.select().from(workflowStates).where(and(
            eq(workflowStates.tenantId, context.tenantId), eq(workflowStates.appId, appId),
            eq(workflowStates.workflowId, definition.id)));
          const byCode = new Map(states.map((state) => [state.code, state]));
          const from = byCode.get(record.status);
          const target = byCode.get(to);
          const actions = from && target ? await tx.select().from(workflowActions).where(and(
            eq(workflowActions.tenantId, context.tenantId), eq(workflowActions.appId, appId),
            eq(workflowActions.workflowId, definition.id),
            eq(workflowActions.fromStateId, from.id), eq(workflowActions.toStateId, target.id))) : [];
          if (!actions.length) {
            throw new ConflictException({
              message: 'The published workflow does not define this transition; the test run cannot determine the outcome',
              fidelity: 'indeterminate', from: record.status, to,
            });
          }
        }
      }
      const step = TRANSITIONS[record.status as TestrunStatus];
      if (!step || step.to !== to) {
        throw new BadRequestException(`Cannot move a ${record.status} test-run record to ${to}`);
      }
      if (session.role !== step.role) {
        throw new ForbiddenException(step.role === 'approver'
          ? 'この操作はテスト承認者として試しているときだけできます'
          : 'この操作は入力者の役割のときだけできます');
      }
      const [updated] = await tx.update(testrunRecords).set({ status: to, updatedAt: sql`clock_timestamp()` }).where(and(
        eq(testrunRecords.tenantId, context.tenantId), eq(testrunRecords.id, recordId),
      )).returning();
      await tx.insert(testrunActions).values({
        id: randomUUID(), tenantId: context.tenantId, sessionId: session.id, recordId,
        kind: 'workflow',
        summary: {
          from: record.status, to, actorRole: session.role, fidelity: 'potential',
          assignee: to === 'submitted' ? 'テスト承認者（試し用）' : session.role === 'approver' ? 'テスト承認者（試し用）' : '普通填报者（試し用）',
          note: '担当は試し用の模擬身份です。真人には通知を送っていません。状態遷移は簡易フローでの模擬です。',
        },
        executed: false,
      });
      return { record: { id: updated.id, appId: updated.appId, data: updated.data, status: updated.status, createdByRole: updated.createdByRole } };
    });
  }

  lookupRefs(context: TenantContext, appId: string, fieldId: string) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.schema.managedApp(tx, context, appId);
      const version = app.draftSchemaVersion ?? app.publishedSchemaVersion;
      const fields = await this.schema.getFields(tx, context, appId, version);
      const field = fields.find((entry) => entry.fieldId === fieldId);
      if (!field?.lookup) throw new BadRequestException('Field is not a lookup field');
      const targetAppId = field.lookup.appId;
      // R2 TRACK-B (B-M04): formal Lookup references are the ONE deliberate
      // exception to the synthetic-data default, and they are scoped to the
      // ACTUAL OPERATOR (never the preset test-run role, never mere app
      // management): the operator must be able to view the target app, only
      // records the operator may view are candidates, and the label comes
      // solely from the lookup key field — hidden by field ACL, there is
      // no label and no fallback to some other field's value.
      const { access } = await this.schema.access(tx, context, targetAppId, 'view');
      // The target app is read WITHOUT managedApp: requiring 'manage' on
      // the target would both leak its existence to non-managers and deny
      // legitimate viewers. Only the published version is ever read.
      const [targetApp] = await tx.select({ publishedSchemaVersion: apps.publishedSchemaVersion })
        .from(apps).where(and(eq(apps.tenantId, context.tenantId), eq(apps.id, targetAppId))).limit(1);
      if (!targetApp) throw new BadRequestException('Lookup target app is not available');
      const targetFields = await this.schema.getFields(tx, context, targetAppId,
        targetApp.publishedSchemaVersion);
      const displayField = targetFields.find((entry) => entry.fieldId === field.lookup?.keyFieldId);
      if (!displayField) throw new BadRequestException('Lookup key field is not available');
      const labelAllowed = this.authorization.fieldDecision(access, displayField.fieldId, 'view').allowed;
      const recordGate = this.authorization.recordScope(access, 'view');
      const rows = await tx.select({ id: records.id, data: records.data }).from(records).where(and(
        eq(records.tenantId, context.tenantId), eq(records.appId, targetAppId), isNull(records.deletedAt),
        recordGate,
      )).limit(100);
      return {
        fieldId, targetAppId, readOnly: true, source: 'formal-authorized' as const,
        items: rows.map((row) => ({
          id: row.id,
          label: labelAllowed
            ? String((row.data as Record<string, unknown>)[displayField.fieldId] ?? row.id)
            : null,
          ...(labelAllowed ? {} : { labelHidden: true }),
        })),
      };
    });
  }
}

@ApiTags('testrun')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('apps/:appId/testrun')
export class TestrunController {
  constructor(private readonly testrun: TestrunService) {}

  @Post('session')
  open(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.testrun.openSession(context, parseInput(identifier, appId), parseInput(roleInput, body ?? {}).role);
  }

  @Get('session')
  get(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.testrun.getSession(context, parseInput(identifier, appId));
  }

  @Put('session/role')
  setRole(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.testrun.setRole(context, parseInput(identifier, appId), parseInput(roleRequiredInput, body).role);
  }

  @Delete('session')
  close(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.testrun.closeSession(context, parseInput(identifier, appId));
  }

  @Post('records')
  createRecord(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.testrun.createRecord(context, parseInput(identifier, appId), parseInput(recordInput, body).data);
  }

  @Post('records/:recordId/transition')
  transition(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') recordId: string, @Body() body: unknown) {
    return this.testrun.transition(context, parseInput(identifier, appId),
      parseInput(identifier, recordId), parseInput(transitionInput, body).to);
  }

  @Get('lookup-refs')
  lookupRefs(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Query('fieldId') fieldId: string) {
    return this.testrun.lookupRefs(context, parseInput(identifier, appId), parseInput(identifier, fieldId));
  }
}
