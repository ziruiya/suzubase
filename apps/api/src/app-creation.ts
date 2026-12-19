import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Injectable, Post, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { and, apps, eq, fields, records, sql, tenants, withTenantTransaction } from '@suzubase/db';
import { randomUUID } from 'node:crypto';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { Unzip, UnzipInflate, unzipSync } from 'fflate';
import { z } from 'zod';
import { AppSchemaService } from './app-schema';
import { AuthorizationService } from './authorization';
import { CsvService } from './csv';
import { isDateTimeValue, isDateValue, normalizeDecimal } from './field-values';
import { AuthenticatedTenant, SessionGuard } from './identity';
import type { TenantContext } from '@suzubase/db';
import { parseInput } from './validation';

/**
 * R7-D (C3/C4): create an application from an Excel (.xlsx) or CSV file.
 * One wizard engine, two data sources: parse to a string matrix, infer
 * column types deterministically, let the caller confirm names/types, then
 * create the app and import the rows through the existing CSV job pipeline
 * (same validation, same error receipts). Stateless: the client re-sends
 * the file content at create time, exactly like the CSV preflight flow.
 */

const MAX_XLSX_BYTES = 1024 * 1024;
const MAX_CSV_CHARS = 200_000;
const MAX_COLUMNS = 100;
const MAX_ROWS = 1000;

const sourceInput = z.strictObject({
  kind: z.enum(['csv', 'xlsx']),
  contentBase64: z.string().min(1).max(1_500_000),
  encoding: z.enum(['utf-8', 'shift_jis']).optional(),
});
const createInput = sourceInput.extend({
  name: z.string().trim().min(1).max(120),
  // CORE-B3 (contract 2.4, CSV/XLSX item): the application code is no
  // longer a mandatory hand-typed internal identifier. When omitted the
  // server assigns a unique code; when the caller also sends
  // requestDigest (SHA-256 over the file bytes and the confirmed column
  // mapping) the code is derived from it, so re-submitting the same file
  // with the same mapping returns the application the first submit
  // created instead of building a second one. A caller-chosen code (the
  // wizard's advanced area) still works and conflicts are reported.
  code: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).optional(),
  requestDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  columns: z.array(z.strictObject({
    header: z.string().min(1).max(128),
    name: z.string().trim().min(1).max(120),
    type: z.enum(['text', 'multiline', 'number', 'date', 'datetime']),
  })).min(1).max(MAX_COLUMNS),
});
export const appCreationHttp = { sourceInput, createInput };
type SourceInput = z.infer<typeof sourceInput>;
type CreateInput = z.infer<typeof createInput>;

export interface ParsedTable {
  headers: string[];
  rows: string[][];
  encoding: string | null;
}

function decodeBase64(contentBase64: string): Buffer {
  if (!/^[A-Za-z0-9+/=\s]+$/.test(contentBase64) || contentBase64.replace(/\s/g, '').length % 4 === 1) {
    throw new BadRequestException('contentBase64 is not valid base64');
  }
  return Buffer.from(contentBase64, 'base64');
}

function checkMatrix(headers: string[], rows: string[][]): void {
  if (!headers.length || headers.length > MAX_COLUMNS) {
    throw new BadRequestException(`A table needs between 1 and ${MAX_COLUMNS} columns`);
  }
  if (headers.some((name) => !name || name.length > 128)) {
    throw new BadRequestException('Every column needs a name of at most 128 characters');
  }
  if (new Set(headers).size !== headers.length) {
    throw new BadRequestException('Column names must be unique');
  }
  if (rows.length > MAX_ROWS) {
    throw new BadRequestException(`At most ${MAX_ROWS} data rows can be imported`);
  }
}

function decodeCsv(bytes: Buffer, override?: 'utf-8' | 'shift_jis'): { text: string; encoding: string } {
  if (override) {
    return { text: new TextDecoder(override === 'shift_jis' ? 'shift_jis' : 'utf-8').decode(bytes), encoding: override };
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf-8' };
  } catch {
    return { text: new TextDecoder('shift_jis').decode(bytes), encoding: 'shift_jis' };
  }
}

function parseCsvTable(bytes: Buffer, override?: 'utf-8' | 'shift_jis'): ParsedTable {
  const { text, encoding } = decodeCsv(bytes, override);
  if (text.length > MAX_CSV_CHARS) throw new BadRequestException('CSV file is too large');
  let matrix: string[][];
  try {
    matrix = parse(text, { bom: true, skip_empty_lines: true, max_record_size: 32000 });
  } catch {
    throw new BadRequestException('Invalid CSV syntax or mismatched number of columns');
  }
  const [headers, ...rows] = matrix;
  checkMatrix(headers ?? [], rows);
  return { headers, rows, encoding };
}

// --- Minimal XLSX reader (first worksheet only) ---------------------------

function xmlDecode(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function xmlTexts(xml: string, tag: string): string[] {
  const out: string[] = [];
  const pattern = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g');
  for (const match of xml.matchAll(pattern)) out.push(xmlDecode(match[1].replace(/<[^>]+>/g, '')));
  return out;
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 57]);
const BUILTIN_DATETIME_FORMATS = new Set([22]);

function styleKinds(stylesXml: string | undefined): ('date' | 'datetime' | null)[] {
  if (!stylesXml) return [];
  const custom = new Map<number, string>();
  for (const match of stylesXml.matchAll(/<numFmt[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g)) {
    custom.set(Number(match[1]), xmlDecode(match[2]));
  }
  const kinds: ('date' | 'datetime' | null)[] = [];
  const xfs = /<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/.exec(stylesXml)?.[1] ?? '';
  for (const match of xfs.matchAll(/<xf[^>]*numFmtId="(\d+)"[^>]*>/g)) {
    const id = Number(match[1]);
    if (BUILTIN_DATE_FORMATS.has(id)) { kinds.push('date'); continue; }
    if (BUILTIN_DATETIME_FORMATS.has(id)) { kinds.push('datetime'); continue; }
    const code = custom.get(id);
    if (!code) { kinds.push(null); continue; }
    const bare = code.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').toLowerCase();
    const hasDate = /[yd]/.test(bare);
    const hasTime = /[hs]/.test(bare) || bare.includes('am/pm');
    kinds.push(hasDate && hasTime ? 'datetime' : hasDate ? 'date' : null);
  }
  return kinds;
}

const EXCEL_EPOCH_1900_MS = Date.UTC(1899, 11, 30);
const EXCEL_EPOCH_1904_MS = Date.UTC(1904, 1, 1);

function serialToParts(serial: number, epochMs: number): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const ms = epochMs + Math.round(serial * 86_400_000);
  const date = new Date(ms);
  return {
    y: date.getUTCFullYear(), mo: date.getUTCMonth() + 1, d: date.getUTCDate(),
    h: date.getUTCHours(), mi: date.getUTCMinutes(), s: date.getUTCSeconds(),
  };
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/** Wall-clock time in a zone, as a UTC ISO instant string.
 * Fixed DST policy (D-CODE-04): an ambiguous wall time (fall-back) resolves
 * to its FIRST occurrence; a wall time that never occurred (spring-forward
 * gap) is read with the offset in effect AFTER the transition. Both rules
 * are deterministic, so a given file always imports to the same instants. */
function zonedWallToUtcIso(parts: { y: number; mo: number; d: number; h: number; mi: number; s: number }, timeZone: string): string {
  const wallAsUtc = Date.UTC(parts.y, parts.mo - 1, parts.d, parts.h, parts.mi, parts.s);
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const wallOf = (ms: number) => {
    const got = Object.fromEntries(formatter.formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
    return Date.UTC(+got.year, +got.month - 1, +got.day, +got.hour, +got.minute, +got.second);
  };
  const offsetAt = (ms: number) => wallOf(ms) - ms;
  const first = wallAsUtc - offsetAt(wallAsUtc);
  const second = wallAsUtc - offsetAt(first);
  if (second === first) return new Date(first).toISOString();
  const candidates = [first, second].filter((ms) => wallOf(ms) === wallAsUtc);
  return new Date(candidates.length ? Math.min(...candidates) : second).toISOString();
}

// D-CODE-03: a 1 MiB compressed cap is not a memory bound. Extraction is
// two-pass, mirroring attachment-parse.ts: pass 1 reads only the declared
// entry sizes from the central directory; pass 2 streams the wanted parts
// with per-entry and total inflated-byte counters that abort mid-expansion,
// so a lying size declaration cannot smuggle an oversized expansion past
// the counter either. The caps sit far above anything the import pipeline
// could accept (its serialized ceiling is 200,000 characters).
const MAX_XLSX_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_XLSX_TOTAL_BYTES = 8 * 1024 * 1024;

class ArchiveBudgetError extends Error {}

function wantedPart(name: string): boolean {
  return name === 'xl/sharedStrings.xml' || name === 'xl/workbook.xml'
    || name === 'xl/_rels/workbook.xml.rels' || name === 'xl/styles.xml'
    || /^xl\/worksheets\/[^/]+\.xml$/.test(name);
}

function extractXlsxParts(bytes: Buffer): Map<string, Uint8Array[]> {
  const metas: { name: string; originalSize: number }[] = [];
  try {
    unzipSync(bytes, {
      filter: (file) => { metas.push({ name: file.name, originalSize: file.originalSize }); return false; },
    });
  } catch {
    throw new BadRequestException('Invalid Excel (.xlsx) file');
  }
  let declaredTotal = 0;
  for (const meta of metas) {
    if (meta.originalSize > MAX_XLSX_ENTRY_BYTES) {
      throw new BadRequestException('Excel file expands beyond the allowed size');
    }
    declaredTotal += meta.originalSize;
    if (declaredTotal > MAX_XLSX_TOTAL_BYTES) {
      throw new BadRequestException('Excel file expands beyond the allowed size');
    }
  }
  const collected = new Map<string, Uint8Array[]>();
  const perEntry = new Map<string, number>();
  let total = 0;
  try {
    const unzip = new Unzip((stream) => {
      stream.ondata = (error, chunk) => {
        if (error) throw error;
        total += chunk.byteLength;
        const entryBytes = (perEntry.get(stream.name) ?? 0) + chunk.byteLength;
        perEntry.set(stream.name, entryBytes);
        if (entryBytes > MAX_XLSX_ENTRY_BYTES || total > MAX_XLSX_TOTAL_BYTES) {
          throw new ArchiveBudgetError(stream.name);
        }
        if (wantedPart(stream.name)) {
          const list = collected.get(stream.name) ?? [];
          list.push(chunk);
          collected.set(stream.name, list);
        }
      };
      stream.start();
    });
    unzip.register(UnzipInflate);
    const SLICE_BYTES = 16 * 1024;
    for (let offset = 0; offset < bytes.length; offset += SLICE_BYTES) {
      unzip.push(
        new Uint8Array(bytes.subarray(offset, Math.min(offset + SLICE_BYTES, bytes.length))),
        offset + SLICE_BYTES >= bytes.length,
      );
    }
  } catch (error) {
    if (error instanceof ArchiveBudgetError) {
      throw new BadRequestException('Excel file expands beyond the allowed size');
    }
    throw new BadRequestException('Invalid Excel (.xlsx) file');
  }
  return collected;
}

function parseXlsxTable(bytes: Buffer, timeZone: string): ParsedTable {
  if (bytes.length > MAX_XLSX_BYTES) throw new BadRequestException('Excel file is too large');
  const files = extractXlsxParts(bytes);
  const read = (name: string) => {
    const chunks = files.get(name);
    if (!chunks) return undefined;
    const merged = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
    let at = 0;
    for (const chunk of chunks) { merged.set(chunk, at); at += chunk.byteLength; }
    return new TextDecoder('utf-8').decode(merged);
  };
  const workbook = read('xl/workbook.xml');
  const epochMs = workbook && /<workbookPr[^>]*date1904="(?:1|true)"/.test(workbook)
    ? EXCEL_EPOCH_1904_MS : EXCEL_EPOCH_1900_MS;
  const rels = read('xl/_rels/workbook.xml.rels');
  if (!workbook || !rels) throw new BadRequestException('Invalid Excel (.xlsx) file: missing workbook');
  const sheetMatch = /<sheet[^>]*r:id="([^"]+)"[^>]*>/.exec(workbook) ?? /<sheet[^>]*id="([^"]+)"[^>]*>/.exec(workbook);
  const relId = sheetMatch?.[1];
  const target = relId
    ? new RegExp(`<Relationship[^>]*Id="${relId}"[^>]*Target="([^"]+)"`).exec(rels)?.[1]
    : undefined;
  const sheetName = target
    ? 'xl/' + target.replace(/^\/?xl\//, '').replace(/^\//, '')
    : 'xl/worksheets/sheet1.xml';
  const sheetXml = read(sheetName);
  if (!sheetXml) throw new BadRequestException('Invalid Excel (.xlsx) file: missing first worksheet');

  const shared = (read('xl/sharedStrings.xml') ?? '').split(/<si>/).slice(1)
    .map((chunk) => xmlTexts('<si>' + chunk, 't').join(''));
  const kinds = styleKinds(read('xl/styles.xml'));

  const attribute = (attrs: string, name: string) =>
    new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs)?.[1];
  const matrix: string[][] = [];
  for (const rowMatch of sheetXml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = [];
    for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cellMatch[1];
      const ref = attribute(attrs, 'r')?.replace(/\d+$/, '');
      const type = attribute(attrs, 't');
      const style = Number(attribute(attrs, 's') ?? -1);
      const inner = cellMatch[2] ?? '';
      if (!ref) continue;
      let index = 0;
      for (const letter of ref) index = index * 26 + (letter.charCodeAt(0) - 64);
      index -= 1;
      const rawValue = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      let value = '';
      if (type === 's') value = shared[Number(rawValue)] ?? '';
      else if (type === 'inlineStr') value = xmlTexts(inner, 't').join('');
      else if (type === 'b') value = rawValue === '1' ? 'TRUE' : 'FALSE';
      else if (type === 'e') value = '';
      else if (rawValue !== undefined) {
        const kind = kinds[style];
        const serial = Number(rawValue);
        if (kind && Number.isFinite(serial)) {
          const parts = serialToParts(serial, epochMs);
          value = kind === 'date'
            ? `${parts.y}-${pad(parts.mo)}-${pad(parts.d)}`
            : zonedWallToUtcIso(parts, timeZone);
        } else {
          value = xmlDecode(rawValue);
        }
      }
      while (cells.length < index) cells.push('');
      cells[index] = value;
    }
    matrix.push(cells);
  }
  const [headers, ...dataRows] = matrix;
  if (!headers) throw new BadRequestException('The first worksheet is empty');
  const rows = dataRows.map((row) => {
    if (row.length > headers.length && row.slice(headers.length).some((cell) => cell !== '')) {
      throw new BadRequestException('A data row has more values than there are columns');
    }
    return [...row.slice(0, headers.length), ...Array(Math.max(0, headers.length - row.length)).fill('')];
  });
  checkMatrix(headers, rows);
  return { headers, rows, encoding: null };
}

// --- Deterministic type inference ------------------------------------------

type CellKind = 'number' | 'date' | 'datetime' | 'boolean' | 'text';

function classifyCell(value: string): CellKind {
  if (normalizeDecimal(value) !== undefined) return 'number';
  if (isDateValue(value)) return 'date';
  if (isDateTimeValue(value)) return 'datetime';
  if (/^(true|false)$/i.test(value)) return 'boolean';
  return 'text';
}

export interface InferredColumn {
  header: string;
  name: string;
  type: 'text' | 'number' | 'date' | 'datetime';
  mixed: boolean;
  note: string | null;
  samples: string[];
}

export function inferColumns(table: ParsedTable): InferredColumn[] {
  return table.headers.map((header, columnIndex) => {
    const values = table.rows.map((row) => row[columnIndex] ?? '').filter((value) => value !== '');
    const kinds = new Set(values.map(classifyCell));
    const samples = values.slice(0, 3);
    if (kinds.size === 0) return { header, name: header, type: 'text' as const, mixed: false, note: 'Column is empty', samples };
    if (kinds.size === 1) {
      const [kind] = kinds;
      if (kind === 'boolean') {
        return {
          header, name: header, type: 'text' as const, mixed: false,
          note: 'True/false values: SuzuBase has no boolean field type, so the column is created as text',
          samples,
        };
      }
      return { header, name: header, type: kind as InferredColumn['type'], mixed: false, note: null, samples };
    }
    return {
      header, name: header, type: 'text' as const, mixed: true,
      note: `Mixed value kinds (${[...kinds].join(', ')}): created as text so nothing is lost`,
      samples,
    };
  });
}

// --- Service + controller ----------------------------------------------------

@Injectable()
export class AppCreationService {
  constructor(
    private readonly authorization: AuthorizationService,
    private readonly schemas: AppSchemaService,
    private readonly csv: CsvService,
  ) {}

  private async parse(context: TenantContext, input: SourceInput): Promise<ParsedTable> {
    const bytes = decodeBase64(input.contentBase64);
    if (input.kind === 'csv') return parseCsvTable(bytes, input.encoding);
    const timeZone = await withTenantTransaction(context, async (tx) => {
      const [tenant] = await tx.select({ timeZone: tenants.timeZone }).from(tenants)
        .where(eq(tenants.id, context.tenantId));
      return tenant?.timeZone ?? 'Asia/Tokyo';
    });
    return parseXlsxTable(bytes, timeZone);
  }

  private async requireCreationRight(context: TenantContext): Promise<void> {
    const allowed = await withTenantTransaction(context, async (tx) =>
      this.authorization.canCreateApp(tx, context));
    if (!allowed) throw new ForbiddenException('Permission denied');
  }

  async preview(context: TenantContext, input: SourceInput) {
    await this.requireCreationRight(context);
    const table = await this.parse(context, input);
    return {
      kind: input.kind,
      encoding: table.encoding,
      rowCount: table.rows.length,
      columns: inferColumns(table),
    };
  }

  private async findAppByCode(context: TenantContext, code: string) {
    return withTenantTransaction(context, async (tx) => {
      const [app] = await tx.select({ id: apps.id, code: apps.code, name: apps.name })
        .from(apps).where(and(eq(apps.tenantId, context.tenantId), eq(apps.code, code)));
      return app;
    });
  }

  /** Whether an existing application is the product of THIS creation
   * request: same display name and the same created-from-file fields
   * (name + type set). Only then may a digest-derived code collision be
   * read as "the same submission arriving twice". */
  private async matchesCreation(context: TenantContext,
    existing: { id: string; name: string }, input: CreateInput): Promise<boolean> {
    if (existing.name !== input.name) return false;
    const created = await withTenantTransaction(context, async (tx) =>
      tx.select({ code: fields.code, name: fields.name, type: fields.type })
        .from(fields).where(and(eq(fields.tenantId, context.tenantId), eq(fields.appId, existing.id))));
    const signature = (entries: { name: string; type: string }[]) =>
      entries.map((entry) => entry.name + '|' + entry.type).sort();
    const existingSignature = signature(created.filter(({ code }) => /^col_\d+$/.test(code)));
    const requestedSignature = signature(input.columns);
    return existingSignature.length === requestedSignature.length
      && existingSignature.every((entry, index) => entry === requestedSignature[index]);
  }

  private async deduplicatedResult(context: TenantContext, existing: { id: string; code: string; name: string }) {
    const imported = await withTenantTransaction(context, async (tx) => {
      const [row] = await tx.select({ count: sql<number>`count(*)::int` }).from(records)
        .where(and(eq(records.tenantId, context.tenantId), eq(records.appId, existing.id)));
      return row?.count ?? 0;
    });
    return {
      app: { id: existing.id, code: existing.code, name: existing.name },
      import: { imported, failed: 0, remaining: 0, errorReport: [] as { line: number }[] },
      deduplicated: true,
    };
  }

  /** CORE-B3: decide the new application's code (see createInput). A
   * caller-chosen code conflicts loudly; a digest-derived code either
   * resolves to the identical earlier submission (deduplicated) or to
   * the first free suffixed variant when a different app owns the base
   * code. */
  private async resolveCode(context: TenantContext, input: CreateInput):
    Promise<{ value: string } | { existing: Awaited<ReturnType<AppCreationService['deduplicatedResult']>> }> {
    if (input.code) {
      if (await this.findAppByCode(context, input.code)) {
        throw new ConflictException('An application with this code already exists');
      }
      return { value: input.code };
    }
    if (input.requestDigest) {
      const base = 'app-' + input.requestDigest.slice(0, 24);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
        const clash = await this.findAppByCode(context, candidate);
        if (!clash) return { value: candidate };
        if (await this.matchesCreation(context, clash, input)) {
          return { existing: await this.deduplicatedResult(context, clash) };
        }
      }
      throw new ConflictException('Could not assign a unique application code');
    }
    return { value: 'app-' + randomUUID().replace(/-/g, '').slice(0, 24) };
  }

  async create(context: TenantContext, input: CreateInput) {
    const table = await this.parse(context, input);
    const byHeader = new Map(input.columns.map((column) => [column.header, column]));
    if (byHeader.size !== table.headers.length || !table.headers.every((header) => byHeader.has(header))) {
      throw new BadRequestException('The confirmed columns must match the file headers exactly');
    }
    const resolved = await this.resolveCode(context, input);
    if ('existing' in resolved) return resolved.existing;
    let app: Awaited<ReturnType<AppSchemaService['createApp']>>;
    try {
      app = await this.schemas.createApp(context, { name: input.name, code: resolved.value });
    } catch (error) {
      // A concurrent identical submit can win the insert race after the
      // pre-check above; in digest mode that is still the same request,
      // so resolve once more and return the winner instead of failing.
      const code = (error as { code?: string })?.code;
      const text = error instanceof Error ? error.message : '';
      if (input.requestDigest && !input.code && (code === '23505' || /duplicate key/i.test(text))) {
        const again = await this.resolveCode(context, input);
        if ('existing' in again) return again.existing;
      }
      throw error;
    }
    try {
      const fieldIds = new Map<string, string>();
      for (const [index, header] of table.headers.entries()) {
        const column = byHeader.get(header)!;
        const field = await this.schemas.addField(context, app.id, {
          name: column.name, code: 'col_' + (index + 1), type: column.type,
        } as never);
        fieldIds.set(header, (field as { fieldId: string }).fieldId);
      }
      await this.schemas.publish(context, app.id);
      // Internal transfer only: formula escaping belongs at user-facing
      // download boundaries. Escaping here would rewrite values that start
      // with =, +, - or @ (signed numbers would fail, text would mutate).
      const serialized = stringify([table.headers, ...table.rows]);
      if (serialized.length > MAX_CSV_CHARS) {
        throw new BadRequestException('The table is too large to import');
      }
      const mapping = Object.fromEntries(table.headers.map((header) => [header, fieldIds.get(header)!]));
      let summary = await this.csv.preflight(context, app.id, { csv: serialized, mapping });
      let guard = 0;
      while (summary.remaining > 0 && guard++ < 100) {
        summary = await this.csv.apply(context, app.id, summary.id, { offset: summary.imported, size: 50 });
      }
      return {
        app: { id: app.id, code: app.code, name: app.name },
        import: summary,
      };
    } catch (error) {
      // Best effort: never leave a half-built active application behind.
      await this.schemas.changeLifecycle(context, app.id, 'delete').catch(() => undefined);
      throw error;
    }
  }
}

@ApiTags('app-creation')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('app-creation')
export class AppCreationController {
  constructor(private readonly service: AppCreationService) {}

  @Post('preview')
  preview(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.service.preview(context, parseInput(sourceInput, body));
  }

  @Post()
  create(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.service.create(context, parseInput(createInput, body));
  }
}
