import type { SavedView, ViewCondition } from './views';

const scalar = {
  filter: true, sort: true, aggregate: false, index: true, unique: true,
  csv: 'scalar', storage: 'string',
} as const;
const multiline = { ...scalar, sort: false, index: false, unique: false } as const;
const multiple = { ...scalar, sort: false, index: false, unique: false, csv: 'JSON array', storage: 'JSON string array' } as const;

const displayOnly = { filter: false, sort: false, aggregate: false, index: false, unique: false } as const;

export const fieldContract = {
  text: { ...scalar, storage: 'single-line string' },
  multiline: { ...multiline, storage: 'multiline string' },
  number: { ...scalar, aggregate: true, storage: 'canonical decimal string' },
  radio: { ...scalar, storage: 'stable option value' },
  checkbox: multiple,
  select: { ...scalar, storage: 'stable option value' },
  multiselect: multiple,
  date: { ...scalar, storage: 'ISO local date' },
  time: { ...scalar, storage: 'ISO local time with seconds' },
  datetime: { ...scalar, storage: 'UTC ISO datetime from explicit offset' },
  url: { ...scalar, storage: 'HTTP or HTTPS URL' },
  phone: { ...scalar, storage: 'phone display string' },
  email: { ...scalar, storage: 'email display string' },
  autoNumber: { ...scalar, unique: false, storage: 'fixed prefix plus scoped sequence digits' },
  attachment: { ...multiple, filter: false, storage: 'JSON array of file UUIDs', csv: 'attachment manifest' },
  user: { ...scalar, unique: false, storage: 'tenant user UUID' },
  organization: { ...scalar, unique: false, storage: 'tenant organization UUID' },
  group: { ...scalar, unique: false, storage: 'tenant group UUID' },
  richText: { ...displayOnly, storage: 'sanitized HTML fragment', csv: 'plain text' },
  calculation: { ...displayOnly, storage: 'computed decimal or string snapshot', csv: 'computed result, export only' },
  lookup: { ...displayOnly, storage: 'typed snapshots in mapped fields plus record_references', csv: 'local key input, typed snapshots export only' },
  table: { ...displayOnly, storage: 'ordered record_table_rows', csv: 'one row per child row' },
  related: { ...displayOnly, storage: 'no stored value', csv: 'live display fields as read-only text' },
  layout: { ...displayOnly, storage: 'schema only', csv: 'omitted' },
} as const;

export type FieldType = keyof typeof fieldContract;
export const fieldTypes = Object.keys(fieldContract) as [FieldType, ...FieldType[]];

/**
 * Chart/aggregation field-type semantics -- the single source the
 * aggregation planner (apps/api/src/aggregation.ts) enforces at runtime.
 * Any other chart validation (notably the rollback final-candidate check,
 * hotfix M-04 R2-A) must reuse these predicates rather than re-deriving
 * type rules, so a chart the planner would refuse can never be waved
 * through by a weaker existence-only check.
 */
export type AggregateMeasureKind = 'count' | 'sum' | 'avg' | 'max' | 'min';

/** A field may serve as an aggregation group key. */
export function groupableFieldType(type: FieldType): boolean {
  return fieldContract[type].filter || type === 'calculation';
}

/** A field may serve as a measure of the given kind. */
export function measureFieldTypeOk(kind: AggregateMeasureKind, type: FieldType): boolean {
  if (kind === 'count') return true;
  if (kind === 'sum' || kind === 'avg') return fieldContract[type].aggregate;
  // max/min: numeric, calculation, date, datetime (Contract I §2)
  return type === 'number' || type === 'calculation' || type === 'date' || type === 'datetime';
}

/** Date buckets (day/month/quarter/year/fiscalYear) apply only to
 * date/datetime fields. */
export function bucketFieldTypeOk(type: FieldType): boolean {
  return type === 'date' || type === 'datetime';
}

/** A field may serve as an aggregation condition field. */
export function conditionFieldTypeOk(type: FieldType): boolean {
  return fieldContract[type].filter;
}

export interface FieldOption {
  value: string;
  label: string;
  disabled: boolean;
}

export const optionFieldTypes: ReadonlySet<FieldType> = new Set(['radio', 'checkbox', 'select', 'multiselect']);
export const multiOptionFieldTypes: ReadonlySet<FieldType> = new Set(['checkbox', 'multiselect']);

export interface AutoNumberConfiguration {
  prefix: string;
  scopeFieldId: string | null;
  nextValue: string;
  padding: number;
  enabled: boolean;
}

export const autoNumberHelp = '自動採番は同じ採番範囲で重複しません。欠番のない連番は保証しません。';

export const textSearchModes = ['name', 'kana', 'customer-id'] as const;
export type TextSearchMode = (typeof textSearchModes)[number];

export const formulaComparisonOperators = ['=', '!=', '<', '<=', '>', '>='] as const;
export const formulaOperators = ['+', '-', '*', '/', '&', ...formulaComparisonOperators] as const;
export const formulaFunctions = ['SUM', 'MIN', 'MAX', 'AVERAGE', 'COUNT', 'ROUND', 'ROUNDUP', 'ROUNDDOWN', 'ABS',
  'IF', 'IFS', 'AND', 'OR', 'NOT', 'CONCAT', 'LEFT', 'RIGHT', 'MID', 'LEN', 'CONTAINS',
  'TODAY', 'DATE', 'YEAR', 'MONTH', 'DAY', 'DATEDIF',
] as const;
export type FormulaToken =
  | { kind: 'field'; fieldId: string }
  | { kind: 'number' | 'text'; value: string }
  | { kind: 'function'; name: (typeof formulaFunctions)[number]; args: Formula[] }
  | { kind: 'operator'; operator: (typeof formulaOperators)[number] };
export type Formula = FormulaToken[];

export const layoutKinds = ['label', 'separator', 'blank', 'group'] as const;
export interface LayoutElement {
  kind: (typeof layoutKinds)[number];
  text: string;
}

export function isRecordInput(type: FieldType | undefined) {
  return type !== undefined && type !== 'autoNumber' && type !== 'calculation' && type !== 'layout' && type !== 'lookup' && type !== 'related';
}

export interface ReferencePresentation {
  displayFieldIds?: string[];
  conditions?: ViewCondition[];
  sort?: SavedView['sort'];
}

export interface RelatedConfiguration extends ReferencePresentation {
  appId: string;
  localFieldId: string;
  matchFieldId: string;
  pageSize: number;
}

export const relatedCountHelp = '閲覧できるレコードのみを集計しています。';

export interface LookupConfiguration extends ReferencePresentation {
  appId: string;
  keyFieldId: string;
  localKeyFieldId: string;
  copies: { sourceFieldId: string; targetFieldId: string }[];
}

export function lookupTargets(fields: FieldDefinition[]) {
  return new Set(fields.flatMap((field) => field.lookup?.copies.map(({ targetFieldId }) => targetFieldId) ?? []));
}

/** R6-6B: raised from 100 so large subtables (>=200 rows) are supported
 * end to end -- schema validation and row payload parsing share this cap. */
export const tableRowLimit = 1000;
/**
 * Column types allowed inside a subtable (R7-W2C J2). Deliberately stricter
 * than kintone: phone, email and richText are not supported as subtable
 * columns (registered ACCEPTED_DIFFERENCE, GPT adjudication
 * suzubase-r7-w2c-code-r1); system fields are not field types and nested
 * table / lookup / related / layout / autoNumber are structurally excluded.
 */
export const tableFieldTypes = ['text', 'multiline', 'number', 'calculation', 'radio', 'checkbox', 'select',
  'multiselect', 'date', 'time', 'datetime', 'url', 'user', 'organization', 'group', 'attachment'] as const;
export type TableField = Pick<FieldDefinition, 'fieldId' | 'code' | 'name' | 'required' | 'uniqueValue' | 'options' | 'formula' | 'attributes'> &
  { type: (typeof tableFieldTypes)[number] };
export interface TableConfiguration {
  fields: TableField[];
  minRows: number;
  maxRows: number;
  addRows: boolean;
  deleteRows: boolean;
  reorderRows: boolean;
}

export interface FieldUnit {
  symbol: string;
  position: 'prefix' | 'suffix';
}

export const calculationDisplayFormats = [
  'plain', 'grouped', 'date', 'datetime', 'time', 'durationHm', 'durationDhm',
] as const;
export type CalculationDisplayFormat = (typeof calculationDisplayFormats)[number];

/** Sentinel default for date/time/datetime fields: the value at record creation time (tenant timezone). */
export const defaultNowSentinel = '$$now';

/**
 * R1-00 per-type field attributes (kintone S01 capability matrix). Every slot is
 * optional; absence means the pre-R1 behavior exactly, so legacy schemas and M1
 * packages keep parsing unchanged. Values are written in the field's storage
 * format (canonical decimal strings for numbers, option values for choices).
 */
export interface FieldAttributes {
  labels?: { ja: string; zh: string };
  /** CORE-B9 item 4 (audit U-06 / B5 section 6-2): one line of help
   * text rendered under the field label on record forms. Absent or
   * empty = no help line. Layout fields cannot carry one. */
  helpText?: string;
  /** Allowed tenant directory IDs for a user, organization, or group field. */
  selectorCandidates?: string[];
  hideName?: boolean;
  defaultValue?: string | string[] | null;
  minLength?: number;
  maxLength?: number;
  minValue?: string;
  maxValue?: string;
  decimalPlaces?: number;
  /** R7-B (Q8): rounding applied when decimalPlaces is set -- at write time
   * for number inputs and to calculation snapshots, so display, stored
   * values and aggregations share one rounding. Absence = 'half-up'. */
  roundingMode?: 'half-up' | 'floor' | 'ceil';
  thousandsSeparator?: boolean;
  unit?: FieldUnit;
  displayFormat?: CalculationDisplayFormat;
  hideFormula?: boolean;
  arrangement?: 'horizontal' | 'vertical';
  thumbnailSize?: 50 | 150 | 250 | 500;
}

export interface FieldDefinition {
  table?: TableConfiguration | null;
  lookup?: LookupConfiguration | null;
  related?: RelatedConfiguration | null;
  fieldId: string;
  code: string;
  name: string;
  type: FieldType;
  required: boolean;
  uniqueValue: boolean;
  options: FieldOption[];
  autoNumber: AutoNumberConfiguration | null;
  searchMode: TextSearchMode | null;
  formula: Formula | null;
  layoutElement: LayoutElement | null;
  attributes?: FieldAttributes | null;
}

export const layoutWidths = [3, 4, 6, 8, 9, 12] as const;
export type LayoutCell = { fieldId: string; width: (typeof layoutWidths)[number] };
export type FormLayout = { id: string; groupFieldId?: string; cells: LayoutCell[] }[];

/**
 * J1 form variants (Web-side scene forms): per-version alternate input
 * forms for one application. A variant layout reuses the FormLayout row
 * shape; each cell may additionally carry a per-cell interface mode
 * (large choice controls, a numeric stepper, a signature pad) that only
 * applies while the variant form is rendered. Subject-based resolution
 * (see AclSubject in ./acl) is a SuzuBase extension: kintone Touch has
 * no published per-subject form assignment mechanism.
 */
export type FormVariantInterfaceKind = 'large-choice' | 'count' | 'signature';
export interface FormVariantInterface {
  kind: FormVariantInterfaceKind;
  /** Stepper increment for kind 'count'; defaults to 1 when absent. */
  step?: number;
}
export type FormVariantLayoutCell = LayoutCell & { ui?: FormVariantInterface };
export type FormVariantLayout = { id: string; groupFieldId?: string; cells: FormVariantLayoutCell[] }[];
export interface FormVariantDefinition {
  id: string;
  name: string;
  color: string | null;
  layout: FormVariantLayout;
  subjects: import('./acl').AclSubject[];
  priority: number;
  enabled: boolean;
}

/**
 * P4-T1 categories (kintone カテゴリ mirror): an app-level tree, NOT a field.
 * Nodes carry an immutable internal id and a stable parent id; names may
 * repeat under the same parent (kintone allows same-level duplicates), so
 * identity is the id alone and a path is display/source-reconciliation only.
 * Renaming a node never changes record assignment (assignments store ids).
 */
export interface CategoryNode {
  id: string;
  parentId: string | null;
  name: string;
  sortOrder: number;
}

export interface CategoryConfiguration {
  enabled: boolean;
  nodes: CategoryNode[];
}

export const emptyCategoryConfiguration: CategoryConfiguration = { enabled: false, nodes: [] };
export const categoryNodeLimit = 1000;
export const categoryDepthLimit = 5;

/** The node itself plus every descendant id (parent filtering is descendant-inclusive). */
export function categorySubtreeIds(configuration: CategoryConfiguration, nodeId: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const node of configuration.nodes) {
    if (node.parentId) children.set(node.parentId, [...(children.get(node.parentId) ?? []), node.id]);
  }
  const result = new Set<string>([nodeId]);
  const queue = [nodeId];
  while (queue.length) {
    for (const child of children.get(queue.pop()!) ?? []) {
      if (!result.has(child)) { result.add(child); queue.push(child); }
    }
  }
  return result;
}

/** Display path of a node, root first, e.g. ['関東', '東京']. Display only, never an identity key. */
export function categoryPath(configuration: CategoryConfiguration, nodeId: string): string[] {
  const byId = new Map(configuration.nodes.map((node) => [node.id, node]));
  const path: string[] = [];
  let current = byId.get(nodeId);
  while (current) {
    path.unshift(current.name);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return path;
}

export const indexPurposes = ['filter', 'sort', 'search'] as const;
export type IndexPurpose = (typeof indexPurposes)[number];
export const boundedSortTypes: ReadonlySet<FieldType> = new Set([
  'number', 'radio', 'select', 'date', 'time', 'datetime', 'email', 'user', 'organization', 'group', 'autoNumber',
]);

export function generateUniqueCode(base: string, existingCodes: Iterable<string>): string {
  const taken = new Set(existingCodes);
  const cleanBase = base.toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^[^a-z]+/, 'f_').slice(0, 48) || 'field';
  if (!taken.has(cleanBase)) return cleanBase;
  let counter = 2;
  while (taken.has(`${cleanBase}_${counter}`)) counter += 1;
  return `${cleanBase}_${counter}`;
}
