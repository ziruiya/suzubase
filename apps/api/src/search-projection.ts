import { BadRequestException } from '@nestjs/common';
import { and, eq, recordSearchValues, searchIndexOutbox, sql, type TenantContext, type TenantTransaction } from '@suzubase/db';
import type { FieldDefinition, FieldType, RecordResponse, TextSearchMode } from '@suzubase/shared-types';

export type SearchKind = TextSearchMode | 'phone' | 'phone-reverse' | 'email' | 'projected' | 'text';

export function normalizeSearch(kind: SearchKind, value: string) {
  if (typeof value !== 'string') return '';
  const normalized = value.normalize('NFKC');
  if (kind === 'phone' || kind === 'phone-reverse') {
    const digits = normalized.replace(/[\s()-]/g, '');
    if (!/^\+?[0-9]+$/.test(digits)) return '';
    return kind === 'phone-reverse' ? [...digits].reverse().join('') : digits;
  }
  if (kind === 'name' || kind === 'kana' || kind === 'text') return normalized.replace(/\s/gu, '').toLowerCase();
  if (kind === 'email') return normalized.toLowerCase();
  return normalized;
}

/**
 * R7-W2 O4 search coverage matrix (frozen), amended by Perfection
 * 20261230 B1 (U-01): text/multiline fields WITHOUT an explicit
 * searchMode are no longer invisible -- they fall back to the generic
 * 'text' kind (normalized full text), so template and blank apps are
 * searchable out of the box in both the global index and per-field
 * search. An explicit searchMode still wins; there is no stored "off"
 * value, so nothing that was deliberately configured changes meaning.
 * phone/email keep their dedicated kinds; the structured types below
 * are covered through the multi-type projector (projectFieldSearchText)
 * under the single 'projected' kind. Everything else (time,
 * autoNumber, attachment, richText, lookup, related, table, layout)
 * stays out of the index by design.
 */
const projectedTypes: ReadonlySet<FieldType> = new Set([
  'number', 'date', 'datetime', 'radio', 'select', 'checkbox', 'multiselect',
  'url', 'calculation', 'user', 'organization', 'group',
]);

export function searchableKinds(field: { type: FieldType; searchMode: TextSearchMode | null }): SearchKind[] {
  if (field.type === 'phone') return ['phone', 'phone-reverse'];
  if (field.type === 'email') return ['email'];
  if (field.searchMode) return [field.searchMode];
  // B1: unset searchMode on a text-shaped field means the generic
  // text kind, NOT "not searchable" (the F-02 dead end).
  if (field.type === 'text' || field.type === 'multiline') return ['text'];
  return projectedTypes.has(field.type) ? ['projected'] : [];
}

/**
 * The legacy per-field search (record_search_values) only materializes
 * the phone/email/text-mode kinds. The 'projected' kind is served by
 * the full-text index instead, so per-field callers filter to this set.
 */
const perFieldKinds: ReadonlySet<SearchKind> = new Set(['phone', 'phone-reverse', 'email', 'name', 'kana', 'customer-id', 'text']);

export function perFieldSearchKinds(field: { type: FieldType; searchMode: TextSearchMode | null }): SearchKind[] {
  return searchableKinds(field).filter((kind) => perFieldKinds.has(kind));
}

export interface SearchProjectionContext {
  /** Tenant time zone: datetime values are projected in this zone. */
  timeZone: string;
  /** Directory display names by identity id (user/organization/group). */
  directory: ReadonlyMap<string, string>;
}

export interface SearchSegment {
  docKey: string;
  text: string;
}

function multiValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  if (typeof value === 'string' && value) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string');
    } catch { /* a plain scalar string is a single value */ }
    return [value];
  }
  return [];
}

function optionText(field: FieldDefinition, code: string) {
  return field.options.find((option) => option.value === code)?.label ?? code;
}

/** Stored datetimes are UTC ISO strings; the projected form is the
 * tenant-zone ISO local form (YYYY-MM-DDTHH:mm:ss). */
function tenantDateTimeText(utcIso: string, timeZone: string) {
  const instant = new Date(utcIso);
  if (Number.isNaN(instant.getTime())) return utcIso;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}:${part('second')}`;
}

/**
 * The one projector for the full-text index (R7-W2 O4): incremental
 * indexing and full rebuilds both call it, so the two paths can never
 * drift. Returns one segment per searchable text unit; multi-value
 * fields yield one segment per value (never a serialized join, so a
 * query can never match across two values). Display-text projections
 * (option labels, directory names) resolve against the CURRENT
 * definition/directory passed in the context.
 */
export function projectFieldSearchText(
  field: FieldDefinition, value: unknown, context: SearchProjectionContext,
): SearchSegment[] {
  if (value === null || value === undefined || value === '') return [];
  const single = (text: string): SearchSegment[] => text ? [{ docKey: field.fieldId, text }] : [];
  switch (field.type) {
    case 'text':
    case 'multiline':
    case 'phone':
    case 'email':
    case 'url':
    case 'number':
    case 'date':
      // Stored forms are already canonical (numbers are fixed-point
      // decimal strings; no float round-trip ever happens here).
      return typeof value === 'string' ? single(value) : [];
    case 'datetime':
      return typeof value === 'string' ? single(tenantDateTimeText(value, context.timeZone)) : [];
    case 'radio':
    case 'select':
      return typeof value === 'string' ? single(optionText(field, value)) : [];
    case 'checkbox':
    case 'multiselect':
      return multiValues(value).map((code) => ({
        docKey: `${field.fieldId}#${code}`, text: optionText(field, code),
      }));
    case 'user':
    case 'organization':
    case 'group': {
      if (typeof value !== 'string') return [];
      const name = context.directory.get(value);
      return name ? single(name) : [];
    }
    case 'calculation':
      if (typeof value === 'string') return single(value);
      if (typeof value === 'number' && Number.isFinite(value)) return single(String(value));
      return [];
    default:
      return [];
  }
}

export async function projectSearchValues(
    tx: TenantTransaction, context: TenantContext, record: RecordResponse,
    definitions: { fieldId: string; type: FieldType; searchMode: TextSearchMode | null }[],
  ) {
    const fields = definitions.map((field) => ({ ...field, kinds: perFieldSearchKinds(field) })).filter(({ kinds }) => kinds.length);
    const identity = { tenantId: context.tenantId, appId: record.appId, recordId: record.id };
    const rows = fields.flatMap(({ fieldId, kinds }) => kinds.flatMap((kind) => {
      const value = normalizeSearch(kind, record.data[fieldId] ?? '');
      if (Buffer.byteLength(value) > 1000) {
        // B1/N-05: the generic text fallback is best-effort -- a long
        // value is simply not per-field indexed (the full-text index
        // still covers it) instead of refusing the record write. The
        // dedicated kinds keep the hard limit they always had.
        if (kind === 'text') return [];
        throw new BadRequestException([{ field: fieldId, message: 'Searchable value is too long' }]);
      }
      return value ? [{ ...identity, fieldId, kind, value }] : [];
    }));
    await tx.delete(recordSearchValues).where(and(eq(recordSearchValues.tenantId, identity.tenantId),
      eq(recordSearchValues.appId, identity.appId), eq(recordSearchValues.recordId, identity.recordId)));
    if (rows.length) await tx.insert(recordSearchValues).values(rows);
  }

/**
 * R5 full-text normalization (contract IV index side): one normalization
 * for every indexed document and for the query itself -- NFKC, lower case,
 * all whitespace removed, phone punctuation stripped. It is compatible
 * with the per-kind normalizeSearch results (name/kana strip whitespace
 * and lower-case, email lower-cases, phone keeps digits) while giving the
 * cross-app index a single comparable text form. The per-field search in
 * search.ts keeps its own per-kind values and is unaffected.
 */
export function fullTextNormalize(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(/\s/gu, '').replace(/[-()\uFF08\uFF09]/g, '');
}

/**
 * Contract IV outbox: record/app mutations enqueue an index event in the
 * same transaction as the write. The SearchIndexer is the only consumer.
 */
export async function enqueueSearchEvent(
  tx: TenantTransaction, tenantId: string, kind: 'record' | 'app', appId: string, recordId?: string,
) {
  // txid stamps the writing transaction: the indexer only consumes events
  // whose writer is provably finished (txid below the current snapshot
  // xmin), because the IDENTITY seq is allocated before commit and a plain
  // seq watermark could permanently skip a late-committing event (P0-01).
  await tx.insert(searchIndexOutbox).values({
    tenantId, kind, appId, recordId: recordId ?? null, txid: sql`pg_current_xact_id()`,
  });
}
