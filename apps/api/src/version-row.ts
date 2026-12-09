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
 *  L3 a database BEFORE INSERT trigger (migration 0088) refuses rows whose
 *     birth event is not bound to the inserting transaction (birthTxid,
 *     M-01) or whose stored components do not hash-match the eight
 *     component hashes declared in that event's manifest.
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

/** Canonical number rendering (cross-layer hash spec v2, M-01): a number is
 * rendered as plain decimal text -- never exponent notation -- so the SQL
 * function suzubase_canonical_json (migration 0088) can reproduce the exact
 * same bytes from the stored jsonb numeric. String(n) yields the shortest
 * round-trip decimal; when it uses e/E notation it is expanded digit by
 * digit into plain decimal form. -0 renders as "0" (JSON.stringify and
 * Postgres numeric agree on that). Non-finite numbers follow JSON.stringify
 * and render as null. */
export function canonicalNumber(value: number): string {
  if (!Number.isFinite(value)) return 'null';
  if (value === 0) return '0';
  const raw = String(value);
  if (!/[eE]/.test(raw)) return raw;
  const [mantissa, exponentPart] = raw.split(/[eE]/);
  const exponent = Number.parseInt(exponentPart, 10);
  const sign = mantissa.startsWith('-') ? '-' : '';
  const unsigned = sign ? mantissa.slice(1) : mantissa;
  const [intPart, fracPart = ''] = unsigned.split('.');
  const digits = intPart + fracPart;
  const point = intPart.length + exponent;
  let body: string;
  if (point <= 0) body = `0.${'0'.repeat(-point)}${digits}`;
  else if (point >= digits.length) body = digits + '0'.repeat(point - digits.length);
  else body = `${digits.slice(0, point)}.${digits.slice(point)}`;
  return sign + body;
}

/** Object-key ordering for canonical JSON (hash spec v2, key order fixed
 * by the R3 rework, M-01-R2-B): keys compare by their UTF-8 BYTE order,
 * exactly the SQL side's `ORDER BY k COLLATE "C"` over the UTF-8 encoding
 * that suzubase_canonical_json (migration 0088) applies. JavaScript's
 * default string sort compares UTF-16 code units, which disagrees with
 * byte order precisely when an astral-plane key (a surrogate pair, first
 * unit U+D800..U+DBFF) is compared against a BMP key in U+E000..U+FFFF:
 * default sort puts the astral key first, byte order puts it last. For
 * pure-BMP keys the two orders coincide, so existing hashes over
 * BMP-only component content are unchanged. */
export function compareCanonicalKeys(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** Canonical JSON (hash spec v2): object keys sorted recursively (UTF-8
 * byte order, see compareCanonicalKeys), arrays kept in order, undefined
 * object values dropped (JSON.stringify semantics), numbers rendered by
 * canonicalNumber. The same canonical form feeds every hash in the
 * version-fidelity chain (built manifest, config-set revisions,
 * validated proof, completeness classification), so hashes are
 * comparable across all of them -- and, since v2, reproducible
 * byte-for-byte by the SQL suzubase_canonical_json function that the 0088
 * L3 trigger uses to verify stored rows against their birth manifest. */
export function canonicalJson(value: unknown): string {
  if (typeof value === 'number') return canonicalNumber(value);
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort(compareCanonicalKeys);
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
 * M-01 transaction binding (R3 form): the birth manifest carries the
 * CURRENT transaction's id (txid_current()), taken inside the very
 * transaction that will insert the version row. The value written here
 * is only a pre-registration: the 0088 birth-stamp trigger overwrites
 * details.birthTxid at event-insert time with the database's own
 * txid_current(), so the stored proof is generated by the database in
 * the event's writing transaction and cannot be caller-chosen (an event
 * forged with another transaction's txid is re-stamped with its own
 * writer's txid and then fails the guard's comparison in the victim
 * transaction). The 0088 guard compares the stamped value against the
 * inserting transaction's txid_current(). Timestamps, actors and
 * version numbers are never accepted as transaction identity.
 */
export async function currentBirthTxid(tx: TenantTransaction): Promise<string> {
  const result = await tx.execute(sql`SELECT txid_current()::text AS txid`) as unknown as
    { rows: { txid: string }[] };
  const txid = result.rows[0]?.txid;
  if (!txid) throw new Error('currentBirthTxid: txid_current() returned no value');
  return txid;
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
  const birthTxid = await currentBirthTxid(tx);
  await writeVersionAuditEvent(tx, ref, 'app-version.built', {
    version: row.version, kind: manifest.kind, componentHashes, birthTxid,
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

/**
 * M-02 import entry: assembles an imported version row from components
 * that the importer has ALREADY mapped / explicitly compatibility-handled
 * (package formats that predate a component pass that component as its
 * explicit empty value and name it in `absentComponents`, so the manifest
 * records the compatibility decision instead of silently inheriting a DB
 * default). Every key must be present -- the same L1 assertion as the
 * ordinary builder -- because a missing key here is exactly the silent
 * loss this hotfix exists to prevent.
 */
export function buildImportedVersionRow(input: {
  tenantId: string;
  appId: string;
  version: number;
  components: Record<CarriedComponent, unknown>;
}): CompleteVersionRow {
  const row = {
    tenantId: input.tenantId, appId: input.appId, version: input.version,
    ...input.components, migrationReport: null,
  } as unknown as CompleteVersionRow;
  assertCompleteVersionRow(row);
  return row;
}

export interface ImportedVersionManifest {
  /** The source package's own migration report, carried as SOURCE
   * EVIDENCE only: it is stored on the row so the import stays faithful
   * to the package, but it is not a report this platform produced and it
   * never upgrades the row's completeness classification (imported rows
   * stay legacy-unverifiable; see classifyVersionCompleteness). null when
   * the source package carries no report. */
  sourceMigrationReport: unknown;
  /** Provenance of the source package (e.g. its app id / package id). */
  source: Record<string, unknown>;
  /** Components the source package format does not carry at all; the
   * importer supplied their explicit empty values for them. */
  absentComponents?: CarriedComponent[];
}

/**
 * M-02 import insertion channel: the import counterpart of
 * insertVersionRow, sharing its L1 assertion and L2 read-back comparison,
 * and protected by the same 0088 L3 trigger. Differences from the
 * ordinary channel are confined to the birth event: action is
 * 'app-version.imported', and the migrationReport declaration is 'none'
 * (no source report) or 'source' (md5 of the stored report's Postgres
 * text form, taken from the database itself, plus the source identity).
 */
export async function insertImportedVersionRow(
  tx: TenantTransaction, ref: VersionAuditRef, row: CompleteVersionRow,
  manifest: ImportedVersionManifest,
): Promise<VersionRow> {
  assertCompleteVersionRow(row);
  const componentHashes = componentHashesOf(row);
  const birthTxid = await currentBirthTxid(tx);
  const sourceReport = manifest.sourceMigrationReport ?? null;
  let migrationDeclaration: { state: 'none' } | { state: 'source'; hash: string; source: Record<string, unknown> };
  if (sourceReport === null) {
    migrationDeclaration = { state: 'none' };
  } else {
    const result = await tx.execute(
      sql`SELECT md5(${JSON.stringify(sourceReport)}::jsonb::text) AS hash`,
    ) as unknown as { rows: { hash: string }[] };
    const hash = result.rows[0]?.hash;
    if (!hash) throw new Error('insertImportedVersionRow: md5 of source migration report unavailable');
    migrationDeclaration = { state: 'source', hash, source: manifest.source };
  }
  await writeVersionAuditEvent(tx, ref, 'app-version.imported', {
    version: row.version, kind: 'import', componentHashes, birthTxid,
    migrationReport: migrationDeclaration,
    source: manifest.source,
    ...(manifest.absentComponents?.length && { absentComponents: manifest.absentComponents }),
  });
  await tx.insert(appVersions).values({ ...row, migrationReport: sourceReport as never });
  const [stored] = await tx.select().from(appVersions).where(and(
    eq(appVersions.tenantId, row.tenantId), eq(appVersions.appId, row.appId), eq(appVersions.version, row.version),
  ));
  if (!stored) throw new Error(`insertImportedVersionRow: row v${row.version} not readable after insert`);
  for (const component of CARRIED_COMPONENTS) {
    if (componentHash(stored[component]) !== componentHashes[component]) {
      throw new Error(`insertImportedVersionRow: read-back hash mismatch for ${component} on v${row.version}`);
    }
  }
  if (sourceReport === null) {
    if (stored.migrationReport !== null) {
      throw new Error(`insertImportedVersionRow: migrationReport must be SQL NULL when the source carries none (v${row.version})`);
    }
  } else if (componentHash(stored.migrationReport) !== componentHash(sourceReport)) {
    throw new Error(`insertImportedVersionRow: read-back mismatch for the source migration report on v${row.version}`);
  }
  return stored;
}

/**
 * M-02 R2-A: final-state verification for post-birth import backfill.
 * An imported row is born through insertImportedVersionRow, but the
 * dependency-resolution stage may afterwards rewrite its fieldEdits
 * (Lookup/Related reference remapping onto restored target apps). That
 * backfill is a legitimate, user-decided mapping step that cannot be
 * moved before the birth (the decisions it applies are made after the
 * import is staged), so the birth manifest alone no longer describes
 * the row's final state. This helper closes the gap at the moment the
 * backfill lands, inside the same transaction:
 *   1. the stored row is read back and its fieldEdits must hash-match
 *      the exact mapped state the backfill intended to write -- a
 *      partial or divergent write aborts the whole resolution;
 *   2. an 'app-version.import-finalized' audit event records the FINAL
 *      eight-component hashes alongside the birth manifest's hashes, so
 *      the proof distinguishes the birth state from the final import
 *      state instead of silently superseding it.
 * The event is deliberately NOT part of the classifyVersionCompleteness
 * proof set: an imported row's final state is verified as an import
 * outcome, but the source package's own history stays
 * legacy-unverifiable (the M-02 lock is unchanged).
 */
export async function verifyAndRecordImportFinalState(
  tx: TenantTransaction, ref: VersionAuditRef,
  input: {
    version: number;
    expectedFieldEdits: Record<string, unknown>;
    reason: string;
    changedFieldIds: string[];
  },
): Promise<VersionRow> {
  const [stored] = await tx.select().from(appVersions).where(and(
    eq(appVersions.tenantId, ref.tenantId), eq(appVersions.appId, ref.appId), eq(appVersions.version, input.version),
  ));
  if (!stored) {
    throw new Error(`verifyAndRecordImportFinalState: row v${input.version} not readable after backfill`);
  }
  if (componentHash(stored.fieldEdits) !== componentHash(input.expectedFieldEdits)) {
    throw new Error(`verifyAndRecordImportFinalState: final fieldEdits of v${input.version} do not match the mapped state`);
  }
  const birthEvents = await tx.select({ details: spaceAuditEvents.details })
    .from(spaceAuditEvents).where(and(
      eq(spaceAuditEvents.tenantId, ref.tenantId), eq(spaceAuditEvents.appId, ref.appId),
      eq(spaceAuditEvents.action, 'app-version.imported'),
    ));
  let birthComponentHashes: Record<CarriedComponent, string> | null = null;
  for (const event of birthEvents) {
    const details = event.details as Record<string, any>;
    if (details.version === input.version && details.componentHashes) {
      birthComponentHashes = details.componentHashes as Record<CarriedComponent, string>;
    }
  }
  await writeVersionAuditEvent(tx, ref, 'app-version.import-finalized', {
    version: input.version, kind: 'import-final-state', reason: input.reason,
    componentHashes: componentHashesOf(stored),
    birthComponentHashes,
    changedComponents: ['fieldEdits'], changedFieldIds: input.changedFieldIds,
  });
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
 *
 * M-02 lock: 'app-version.imported' events are deliberately NOT in the
 * proof set below. An imported row's manifest proves only that the import
 * transfer itself was lossless; the source package's own history stays
 * unverifiable, so imported rows always classify legacy-unverifiable.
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
