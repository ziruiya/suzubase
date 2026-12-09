import { randomUUID } from 'node:crypto';
import { appCounters, apps, eq, and, fields, TenantContext, TenantTransaction } from '@suzubase/db';
import type { FieldAttributes, FieldOption, FieldType, TextSearchMode } from '@suzubase/shared-types';
import { buildVersionRow, insertVersionRow } from './version-row';

/**
 * R1-09 built-in template catalog. Templates are plain repository data +
 * builders that run inside the createApp transaction, so a template app is a
 * normal app (fields in version 1, published immediately) — no special
 * runtime semantics. `customers` predates the catalog and keeps its legacy
 * inline builder in AppSchemaService.
 */
export interface TemplateInfo {
  id: string;
  name: string;
  category: '業務' | '業種' | 'シーン';
  description: string;
  creates: string[];
}

export const templateCatalog: TemplateInfo[] = [
  { id: 'customers', name: '顧客管理', category: '業務', description: '顧客名・かな・顧客ID・電話・メールを持つ顧客マスタ。', creates: ['顧客管理'] },
  { id: 'crm', name: '顧客管理＋案件管理', category: '業種', description: '顧客マスタと、顧客をLookupで参照する案件管理の2アプリをまとめて作成します。', creates: ['顧客管理', '案件管理'] },
  { id: 'daily-report', name: '日報', category: '業務', description: '日付（初期値＝今日）・担当者・業務内容・工数・進捗を記録する日報アプリ。', creates: ['日報'] },
  { id: 'expenses', name: '経費精算', category: 'シーン', description: '金額の下限チェックと円表示を持つ経費精算アプリ。', creates: ['経費精算'] },
];

export const templateIds = templateCatalog.map(({ id }) => id);

interface TemplateField {
  code: string;
  name: string;
  type: FieldType;
  required?: boolean;
  uniqueValue?: boolean;
  searchMode?: TextSearchMode;
  options?: FieldOption[];
  attributes?: FieldAttributes;
}

async function insertFields(
  tx: TenantTransaction, identity: { tenantId: string; appId: string }, definitions: TemplateField[],
): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const definition of definitions) {
    const [row] = await tx.insert(fields).values({
      ...identity, introducedIn: 1, code: definition.code, name: definition.name, type: definition.type,
      required: definition.required ?? false, uniqueValue: definition.uniqueValue ?? false,
      options: definition.options ?? [], searchMode: definition.searchMode ?? null,
      attributes: definition.attributes ?? null,
    }).returning({ fieldId: fields.fieldId });
    ids.set(definition.code, row.fieldId);
  }
  return ids;
}

async function setTitle(tx: TenantTransaction, context: TenantContext, appId: string, fieldId: string) {
  await tx.update(apps).set({ titleFieldId: fieldId })
    .where(and(eq(apps.tenantId, context.tenantId), eq(apps.id, appId)));
}

const customerFields: TemplateField[] = [
  { code: 'name', name: '顧客名', type: 'text', required: true, searchMode: 'name' },
  { code: 'name-kana', name: '顧客名かな', type: 'text', searchMode: 'kana' },
  { code: 'customer-id', name: '顧客番号', type: 'text', uniqueValue: true, searchMode: 'customer-id' },
  { code: 'phone', name: '電話番号', type: 'phone' },
  { code: 'email', name: 'メールアドレス', type: 'email' },
];

/** Builds the CRM pair: the customers app is created first, then the deals app (the one createApp returns) with a Lookup into it. */
export async function buildCrmTemplate(
  tx: TenantTransaction, context: TenantContext,
  main: { id: string }, input: { code: string },
): Promise<void> {
  const [customers] = await tx.insert(apps).values({
    tenantId: context.tenantId, createdBy: context.userId,
    code: `${input.code}-customers`.slice(0, 64), name: '顧客管理', description: '案件管理から Lookup で参照される顧客マスタ',
  }).returning();
  const customerIdentity = { tenantId: context.tenantId, appId: customers.id };
  await insertVersionRow(tx, {
    tenantId: context.tenantId, spaceId: customers.spaceId ?? null, appId: customers.id, actorId: context.userId,
  }, buildVersionRow({
    tenantId: context.tenantId, appId: customers.id, version: 1, kind: 'initial',
  }), { kind: 'initial' });
  await tx.insert(appCounters).values(customerIdentity);
  const customerIds = await insertFields(tx, customerIdentity, customerFields);
  await setTitle(tx, context, customers.id, customerIds.get('name')!);

  const identity = { tenantId: context.tenantId, appId: main.id };
  const dealIds = await insertFields(tx, identity, [
    { code: 'title', name: '案件名', type: 'text', required: true },
    { code: 'customer-key', name: '顧客番号', type: 'text' },
    { code: 'customer-name', name: '顧客名（コピー）', type: 'text' },
    {
      code: 'amount', name: '金額', type: 'number',
      attributes: { thousandsSeparator: true, unit: { symbol: '円', position: 'suffix' } },
    },
    {
      code: 'status', name: '状態', type: 'select',
      options: ['見積中', '受注', '納品済', '請求済'].map((label) => ({ value: label, label, disabled: false })),
      attributes: { defaultValue: '見積中' },
    },
    { code: 'due', name: '期限', type: 'date' },
  ]);
  await tx.insert(fields).values({
    ...identity, introducedIn: 1, code: 'customer', name: '顧客', type: 'lookup',
    lookup: {
      appId: customers.id, keyFieldId: customerIds.get('customer-id')!, localKeyFieldId: dealIds.get('customer-key')!,
      copies: [{ sourceFieldId: customerIds.get('name')!, targetFieldId: dealIds.get('customer-name')! }],
      displayFieldIds: [customerIds.get('name')!],
    },
  });
  await setTitle(tx, context, main.id, dealIds.get('title')!);
}

export async function buildDailyReportTemplate(
  tx: TenantTransaction, context: TenantContext, main: { id: string },
): Promise<void> {
  const identity = { tenantId: context.tenantId, appId: main.id };
  const ids = await insertFields(tx, identity, [
    { code: 'date', name: '日付', type: 'date', required: true, attributes: { defaultValue: '$$now' } },
    { code: 'owner', name: '担当者', type: 'user' },
    { code: 'body', name: '業務内容', type: 'multiline', required: true },
    { code: 'hours', name: '工数', type: 'number', attributes: { decimalPlaces: 1, unit: { symbol: 'h', position: 'suffix' } } },
    {
      code: 'health', name: '進捗', type: 'radio',
      options: ['順調', '注意', '遅延'].map((label) => ({ value: label, label, disabled: false })),
      attributes: { arrangement: 'vertical', defaultValue: '順調' },
    },
  ]);
  await setTitle(tx, context, main.id, ids.get('body')!);
}

export async function buildExpensesTemplate(
  tx: TenantTransaction, context: TenantContext, main: { id: string },
): Promise<void> {
  const identity = { tenantId: context.tenantId, appId: main.id };
  const ids = await insertFields(tx, identity, [
    { code: 'date', name: '日付', type: 'date', required: true, attributes: { defaultValue: '$$now' } },
    { code: 'summary', name: '摘要', type: 'text', required: true },
    {
      code: 'amount', name: '金額', type: 'number', required: true,
      attributes: { minValue: '0', thousandsSeparator: true, unit: { symbol: '円', position: 'suffix' } },
    },
    {
      code: 'category', name: 'カテゴリ', type: 'select',
      options: ['交通費', '宿泊費', '飲食費', '備品', 'その他'].map((label) => ({ value: label, label, disabled: false })),
    },
    {
      code: 'method', name: '支払方法', type: 'radio',
      options: ['立替', '会社カード'].map((label) => ({ value: label, label, disabled: false })),
      attributes: { defaultValue: '立替' },
    },
    {
      code: 'approval', name: '承認状態', type: 'select',
      options: ['申請中', '承認済', '却下'].map((label) => ({ value: label, label, disabled: false })),
      attributes: { defaultValue: '申請中' },
    },
  ]);
  await setTitle(tx, context, main.id, ids.get('summary')!);
}

export function newTemplateAppCode(base: string): string {
  return `${base}-${randomUUID().slice(0, 4)}`;
}
