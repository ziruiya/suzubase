import { createHash } from 'node:crypto';
import {
  and, appVersions, eq, spaceAuditEvents, sql, type TenantTransaction,
} from '@suzubase/db';
import type {
  AclConfiguration, AppRecordAction, CategoryConfiguration, ChartConfiguration,
  FieldDefinition, FormLayout, NotificationRule, ViewConfiguration,
} from '@suzubase/shared-types';

/**
 * Hotfix (chart silent-loss): the single construction and insertion path
 * for app_versions rows. Before this module every write site hand-assembled
 * a version row, and any component a site forgot to mention silently fell
 * back to the column's empty DB default -- indistinguishable in the stored
 * row from a user deliberately clearing that component (beginDraft dropping
 * every chart on any structural publish was the worst instance).
 *
 * The defence is layered (design HOTFIX-DESIGN §5A):
 *  L1 buildVersionRow assembles a CompleteVersionRow from explicit sources
 *     and asserts at runtime that every carried component key is present;
 *  L2 insertVersionRow is the only insert channel: same-transaction birth
 *     manifest (app-version.built audit event), insert, read-back hash
 *     comparison, whole-transaction rollback on any mismatch;
 *  L3 a database BEFORE INSERT trigger (migration 0088) refuses rows with
 *     no same-transaction birth event.
 */

export const CARRIED_COMPONENTS = [
  'aclConfiguration', 'fieldEdits', 'formLayout', 'viewConfiguration',
  'chartConfiguration', 'categoryConfiguration', 'notificationRules', 'actions',
] as const;
export type CarriedComponent = (typeof CARRIED_COMPONENTS)[number];

export type VersionRow = typeof appVersions.$inferSelect;

export interface CompleteVersionRow {
  tenantId: string;
  appId: string;
  version: number;
  aclConfiguration: AclConfiguration;
  fieldEdits: Record<string, FieldDefinition | null>;
  formLayout: FormLayout;
  viewConfiguration: ViewConfiguration;
  chartConfiguration: ChartConfiguration;
  categoryConfiguration: CategoryConfiguration;
  notificationRules: NotificationRule[];
  actions: AppRecordAction[];
  /** Publish output, never a carried component: derived rows always start
   * with no report (SQL NULL). Only publish's migration step may write one,
   * onto the already-published row. */
  migrationReport: null;
}

export function emptyComponent(component: CarriedComponent): unknown {
  switch (component) {
    case 'aclConfiguration': return { app: [], record: [], field: [] };
    case 'fieldEdits': return {};
    case 'formLayout': return [];
    case 'viewConfiguration': return { views: [], defaultId: null };
    case 'chartConfiguration': return { charts: [] };
    case 'categoryConfiguration': return { enabled: false, nodes: [] };
    case 'notificationRules': return [];
    case 'actions': return [];
  }
}

export function isEmptyComponent(component: CarriedComponent, value: unknown): boolean {
  return componentHash(value) === componentHash(emptyComponent(component));
}

/** Canonical JSON: object keys sorted recursively, arrays kept in order,
 * undefined object values dropped (JSON.stringify semantics). The same
 * canonical form feeds every hash in the version-fidelity chain (built
 * manifest, config-set revisions, validated proof, completeness
 * classification), so hashes are comparable across all of them. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

export function componentHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export function componentHashesOf(row: Record<CarriedComponent, unknown>): Record<CarriedComponent, string> {
  return Object.fromEntries(CARRIED_COMPONENTS.map((component) => [component, componentHash(row[component])])) as
    Record<CarriedComponent, string>;
}

/** Human-readable per-component summary stored beside the hashes in
 * app-config.set events (beforeDigest/afterDigest). */
export function componentDigest(component: CarriedComponent, value: any): Record<string, unknown> {
  switch (component) {
    case 'aclConfiguration':
      return { app: value?.app?.length ?? 0, record: value?.record?.length ?? 0, field: value?.field?.length ?? 0 };
    case 'fieldEdits':
      return { count: Object.keys(value ?? {}).length };
    case 'formLayout':
      return { rows: Array.isArray(value) ? value.length : 0 };
    case 'viewConfiguration':
      return { count: value?.views?.length ?? 0, ids: (value?.views ?? []).map((view: any) => view.id) };
    case 'chartConfiguration':
      return { count: value?.charts?.length ?? 0, ids: (value?.charts ?? []).map((chart: any) => chart.id) };
    case 'categoryConfiguration':
      return { enabled: Boolean(value?.enabled), nodeCount: value?.nodes?.length ?? 0 };
    case 'notificationRules':
      return { count: Array.isArray(value) ? value.length : 0, ids: (value ?? []).map((rule: any) => rule.id) };
    case 'actions':
      return { count: Array.isArray(value) ? value.length : 0, ids: (value ?? []).map((action: any) => action.id) };
  }
}

export type VersionRowKind = 'draft' | 'rollback' | 'copy' | 'template' | 'initial';

export interface BuildVersionRowInput {
  tenantId: string;
  appId: string;
  version: number;
  kind: VersionRowKind;
  /** The row components are carried from (draft: pinned published row;
   * copy/template: source published row, used only as the explicit source
   * of record -- callers pass every rebased component via overrides). */
  baseline?: VersionRow;
  /** Rollback's per-component dual baseline: the row each component is
   * restored from (display components from the target, the rest from the
   * current published row, "keep current value" dispositions included). */
  componentSources?: Partial<Record<CarriedComponent, VersionRow>>;
  overrides?: Partial<Record<CarriedComponent, unknown>>;
}

export function buildVersionRow(input: BuildVersionRowInput): CompleteVersionRow {
  // T-COL-9: a non-null migrationReport arriving in builder input (the
  // classic accident: copied wholesale from a baseline row that carries
  // a publish report) is rejected outright -- a derived row must never
  // inherit or fabricate a migration report.
  const suppliedReport = (input as { migrationReport?: unknown }).migrationReport;
  if (suppliedReport !== undefined && suppliedReport !== null) {
    throw new Error("buildVersionRow: migrationReport must not be supplied (reports are publish output, never carried)");
  }
  const resolved = {} as Record<CarriedComponent, unknown>;
  for (const component of CARRIED_COMPONENTS) {
    if (input.overrides && component in input.overrides) {
      resolved[component] = input.overrides[component];
    } else if (input.componentSources?.[component]) {
      resolved[component] = input.componentSources[component]![component];
    } else if (input.baseline) {
      resolved[component] = input.baseline[component];
    } else if (input.kind === 'initial') {
      resolved[component] = emptyComponent(component);
    } else {
      throw new Error(`buildVersionRow: no source for component ${component} (kind=${input.kind})`);
    }
  }
  const row = {
    tenantId: input.tenantId, appId: input.appId, version: input.version,
    ...resolved, migrationReport: null,
  } as unknown as CompleteVersionRow;
  assertCompleteVersionRow(row);
  return row;
}

/** L1 runtime assertion: the last line of defence against dynamically
 * assembled rows (any/JSON/spread paths) bypassing the TypeScript type.
 * A missing key or a non-null migrationReport is a hard error, never a
 * silent default. */
export function assertCompleteVersionRow(row: CompleteVersionRow): void {
  for (const component of CARRIED_COMPONENTS) {
    if (!(component in row) || (row as unknown as Record<string, unknown>)[component] === undefined) {
      throw new Error(`CompleteVersionRow is missing component ${component}`);
    }
  }
  if (!('migrationReport' in row) || row.migrationReport !== null) {
    throw new Error('CompleteVersionRow must declare migrationReport: null (reports are publish output, never carried)');
  }
}

export interface VersionAuditRef {
  tenantId: string;
  spaceId: string | null;
  appId: string;
  actorId: string;
}

export async function writeVersionAuditEvent(
  tx: TenantTransaction, ref: VersionAuditRef, action: string, details: Record<string, unknown>,
): Promise<void> {
  await tx.insert(spaceAuditEvents).values({
    tenantId: ref.tenantId, spaceId: ref.spaceId, appId: ref.appId, actorId: ref.actorId, action, details,
  });
}

/**
 * L2 unique insertion channel. Writes the birth manifest first (the 0088
 * trigger requires it in the same transaction), inserts, then reads the
 * row back by primary key and compares every carried component's hash
 * against the manifest; migrationReport is verified by state only (SQL
 * NULL), never by hash -- a missed write and an explicit null are the same
 * stored value for that column, so its "no omission" guarantee lives in
 * the L1 key assertion plus this manifest declaration.
 */
export async function insertVersionRow(
  tx: TenantTransaction, ref: VersionAuditRef, row: CompleteVersionRow,
  manifest: {
    kind: VersionRowKind;
    baseline?: { appId: string; version: number };
    componentSources?: Partial<Record<CarriedComponent, { appId: string; version: number }>>;
  },
): Promise<VersionRow> {
  assertCompleteVersionRow(row);
  const componentHashes = componentHashesOf(row);
  await writeVersionAuditEvent(tx, ref, 'app-version.built', {
    version: row.version, kind: manifest.kind, componentHashes,
    migrationReport: { state: 'none' },
    ...(manifest.baseline && { baseline: manifest.baseline }),
    ...(manifest.componentSources && { componentSources: manifest.componentSources }),
  });
  await tx.insert(appVersions).values(row);
  const [stored] = await tx.select().from(appVersions).where(and(
    eq(appVersions.tenantId, row.tenantId), eq(appVersions.appId, row.appId), eq(appVersions.version, row.version),
  ));
  if (!stored) throw new Error(`insertVersionRow: row v${row.version} not readable after insert`);
  for (const component of CARRIED_COMPONENTS) {
    if (componentHash(stored[component]) !== componentHashes[component]) {
      throw new Error(`insertVersionRow: read-back hash mismatch for ${component} on v${row.version}`);
    }
  }
  if (stored.migrationReport !== null) {
    throw new Error(`insertVersionRow: migrationReport must be SQL NULL on a derived row (v${row.version})`);
  }
  return stored;
}

export async function lockVersionRow(
  tx: TenantTransaction, tenantId: string, appId: string, version: number, mode: 'update' | 'share',
): Promise<VersionRow | undefined> {
  const query = tx.select().from(appVersions).where(and(
    eq(appVersions.tenantId, tenantId), eq(appVersions.appId, appId), eq(appVersions.version, version),
  ));
  const [row] = await (mode === 'update' ? query.for('update') : query.for('share'));
  return row;
}

export interface DraftChain {
  /** componentHashes recorded by the draft row's birth manifest (the
   * pinned baseline content). Undefined when the row predates the hotfix. */
  baselineHashes?: Record<CarriedComponent, string>;
  baselineVersion?: number;
  headRevision: number;
  /** Per component: afterHash of its last recorded edit in this draft. */
  lastEditHash: Partial<Record<CarriedComponent, string>>;
}

/** Reads the revision chain for one draft version: the built manifest is
 * revision 0; each app-config.set event carries the next revision. */
export async function readDraftChain(
  tx: TenantTransaction, tenantId: string, appId: string, draftVersion: number,
): Promise<DraftChain> {
  const events = await tx.select({ action: spaceAuditEvents.action, details: spaceAuditEvents.details })
    .from(spaceAuditEvents).where(and(
      eq(spaceAuditEvents.tenantId, tenantId), eq(spaceAuditEvents.appId, appId),
      sql`${spaceAuditEvents.action} IN ('app-version.built', 'app-config.set')`,
    ));
  let baselineHashes: Record<CarriedComponent, string> | undefined;
  let baselineVersion: number | undefined;
  let headRevision = 0;
  const lastEditHash: Partial<Record<CarriedComponent, string>> = {};
  const lastEditRevision: Partial<Record<CarriedComponent, number>> = {};
  for (const event of events) {
    const details = event.details as Record<string, any>;
    if (event.action === 'app-version.built' && details.version === draftVersion) {
      baselineHashes = details.componentHashes as Record<CarriedComponent, string>;
      baselineVersion = details.baseline?.version;
    } else if (event.action === 'app-config.set' && details.draftVersion === draftVersion) {
      const revision = Number(details.revision ?? 0);
      if (revision > headRevision) headRevision = revision;
      const component = details.component as CarriedComponent;
      if (lastEditRevision[component] === undefined || revision > lastEditRevision[component]!) {
        lastEditRevision[component] = revision;
        lastEditHash[component] = details.afterHash as string;
      }
    }
  }
  return { baselineHashes, baselineVersion, headRevision, lastEditHash };
}

/**
 * §9 completeness classification: a version is proven-complete only when a
 * birth manifest or a publish validation proof exists whose component
 * hashes all match the stored row. Anything else is legacy-unverifiable --
 * the row may be complete, but that cannot be proven, and it must never be
 * presented as a lossless rollback target. Events never upgrade a legacy
 * source: the proof covers only the row it was written for.
 */
export async function classifyVersionCompleteness(
  tx: TenantTransaction, tenantId: string, appId: string, row: VersionRow,
): Promise<'proven-complete' | 'legacy-unverifiable'> {
  const events = await tx.select({ action: spaceAuditEvents.action, details: spaceAuditEvents.details })
    .from(spaceAuditEvents).where(and(
      eq(spaceAuditEvents.tenantId, tenantId), eq(spaceAuditEvents.appId, appId),
      sql`${spaceAuditEvents.action} IN ('app-version.built', 'app-version.validated')`,
    ));
  const hashes = componentHashesOf(row);
  for (const event of events) {
    const details = event.details as Record<string, any>;
    const versionMatches = event.action === 'app-version.built'
      ? details.version === row.version : details.draftVersion === row.version;
    if (!versionMatches || !details.componentHashes) continue;
    const recorded = details.componentHashes as Record<CarriedComponent, string>;
    if (CARRIED_COMPONENTS.every((component) => recorded[component] === hashes[component])) {
      return 'proven-complete';
    }
  }
  return 'legacy-unverifiable';
}
