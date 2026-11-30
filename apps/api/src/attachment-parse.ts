import { Unzip, UnzipInflate, unzipSync } from 'fflate';
import { decode as decodeEntities } from 'he';

/**
 * Pure parsers for the R5 gate 2 attachment pipeline. This module has no
 * database or framework imports on purpose: it runs inside a dedicated
 * worker thread (see parse-worker.ts) so untrusted document parsing is
 * isolated from the API/worker processes -- the parent enforces a hard
 * wall-clock timeout with worker.terminate() and a V8 heap cap via
 * resourceLimits, neither of which an in-process Promise.race can offer.
 *
 * Budgets enforced here, during expansion (not after the fact):
 * - archive entry count, per-entry and total *declared* sizes (pass 1);
 * - per-entry and total *actual* inflated bytes, counted chunk by chunk
 *   while streaming (pass 2) -- a lying size declaration cannot smuggle
 *   an oversized expansion past the counter, and crossing a cap aborts
 *   the unzip immediately instead of materialising the content first;
 * - PDF page count; extracted text length.
 */
export const MAX_ARCHIVE_ENTRIES = 2000;
export const MAX_ARCHIVE_ENTRY_BYTES = 64 * 1024 * 1024;
export const MAX_ARCHIVE_TOTAL_BYTES = 128 * 1024 * 1024;
export const MAX_PDF_PAGES = 1000;
export const MAX_EXTRACTED_TEXT_CHARS = 2_000_000;

export type ParseStatus = 'done' | 'failed' | 'unsupported';
export type ParseReason =
  | 'file_too_large' | 'storage_read_failed' | 'format_unsupported' | 'text_decode_failed'
  | 'parse_error' | 'parse_timeout' | 'too_many_pages' | 'archive_too_large';

export interface ParseOutcome {
  status: ParseStatus;
  reasonCode: ParseReason | null;
  text: string;
  truncated: boolean;
}

export function parseFailed(reasonCode: ParseReason): ParseOutcome {
  return { status: 'failed', reasonCode, text: '', truncated: false };
}
export function parseUnsupported(): ParseOutcome {
  return { status: 'unsupported', reasonCode: 'format_unsupported', text: '', truncated: false };
}
export function parseDone(text: string): ParseOutcome {
  const truncated = text.length > MAX_EXTRACTED_TEXT_CHARS;
  return {
    status: 'done', reasonCode: null,
    text: truncated ? text.slice(0, MAX_EXTRACTED_TEXT_CHARS) : text, truncated,
  };
}

export function decodeTextBytes(data: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    try {
      return new TextDecoder('shift_jis', { fatal: true }).decode(data);
    } catch {
      return null;
    }
  }
}

function xmlRuns(xml: string, pattern: RegExp): string {
  const parts: string[] = [];
  for (const match of xml.matchAll(pattern)) parts.push(decodeEntities(match[1]));
  return parts.join('');
}

const W_T = /<(?:w|a):t[^>]*>([^<]*)<\/(?:w|a):t>/g;
const PLAIN_T = /<t[^>]*>([^<]*)<\/t>/g;

class ArchiveBudgetError extends Error {}

/**
 * Streaming pass 2: inflate only the wanted text parts, counting every
 * inflated byte of every entry as it arrives. Crossing the per-entry or
 * total cap throws ArchiveBudgetError out of the chunk callback, which
 * aborts the unzip mid-expansion -- the oversized content is never fully
 * materialised. (The worker heap cap is the backstop if a hostile stream
 * somehow outruns the counter.)
 */
function inflateTextParts(
  data: Buffer,
  wanted: (name: string) => boolean,
): Map<string, Uint8Array[]> {
  const collected = new Map<string, Uint8Array[]>();
  const perEntry = new Map<string, number>();
  let total = 0;
  const unzip = new Unzip((stream) => {
    stream.ondata = (error, chunk, _chunkFinal) => {
      if (error) throw error;
      total += chunk.byteLength;
      const entryBytes = (perEntry.get(stream.name) ?? 0) + chunk.byteLength;
      perEntry.set(stream.name, entryBytes);
      if (entryBytes > MAX_ARCHIVE_ENTRY_BYTES || total > MAX_ARCHIVE_TOTAL_BYTES) {
        throw new ArchiveBudgetError(stream.name);
      }
      if (wanted(stream.name)) {
        const list = collected.get(stream.name) ?? [];
        list.push(chunk);
        collected.set(stream.name, list);
      }
    };
    stream.start();
  });
  unzip.register(UnzipInflate);
  // Feed the archive in small slices: fflate emits inflated output per
  // push, so slicing bounds one emission to a small quantum and the byte
  // counter can abort within a few MB of a cap instead of after a whole
  // entry has been materialised.
  const SLICE_BYTES = 16 * 1024;
  const bytes = new Uint8Array(data);
  for (let offset = 0; offset < bytes.length; offset += SLICE_BYTES) {
    unzip.push(
      bytes.subarray(offset, Math.min(offset + SLICE_BYTES, bytes.length)),
      offset + SLICE_BYTES >= bytes.length,
    );
  }
  return collected;
}

/** OOXML text extraction, classified by marker entries. Bounded per M-03. */
export function extractOoxml(data: Buffer): ParseOutcome {
  const metas: { name: string; originalSize: number }[] = [];
  try {
    unzipSync(data, {
      filter: (file) => {
        metas.push({ name: file.name, originalSize: file.originalSize });
        return false;
      },
    });
  } catch {
    return parseFailed('parse_error');
  }
  if (metas.length > MAX_ARCHIVE_ENTRIES) return parseFailed('archive_too_large');
  let declaredTotal = 0;
  for (const meta of metas) {
    if (meta.originalSize > MAX_ARCHIVE_ENTRY_BYTES) return parseFailed('archive_too_large');
    declaredTotal += meta.originalSize;
    if (declaredTotal > MAX_ARCHIVE_TOTAL_BYTES) return parseFailed('archive_too_large');
  }
  const names = new Set(metas.map(({ name }) => name));
  const kind = names.has('word/document.xml') ? 'docx'
    : names.has('xl/workbook.xml') ? 'xlsx'
    : names.has('ppt/presentation.xml') ? 'pptx' : null;
  if (!kind) return parseUnsupported();
  const wanted = kind === 'docx'
    ? (name: string) => /^word\/(document|header\d+|footer\d+|footnotes|endnotes)\.xml$/.test(name)
    : kind === 'xlsx'
      ? (name: string) => name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(name)
      : (name: string) => /^ppt\/slides\/slide\d+\.xml$/.test(name);
  let parts: Map<string, Uint8Array[]>;
  try {
    parts = inflateTextParts(data, wanted);
  } catch (error) {
    if (error instanceof ArchiveBudgetError) return parseFailed('archive_too_large');
    return parseFailed('parse_error');
  }
  let text = '';
  for (const [name, chunks] of parts) {
    const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
    const xml = new TextDecoder('utf-8').decode(bytes);
    text += xmlRuns(xml, name === 'xl/sharedStrings.xml' || name.startsWith('xl/worksheets/') ? PLAIN_T : W_T);
  }
  return parseDone(text);
}

/**
 * PDF text extraction. Runs inside the parse worker: the parent owns the
 * timeout (worker.terminate()), so this function simply parses; if it
 * blocks, the worker is killed and the parent records parse_timeout.
 */
export async function extractPdf(data: Buffer): Promise<ParseOutcome> {
  const { PDFParse } = await import('pdf-parse');
  const parser = new PDFParse({ data: new Uint8Array(data) });
  try {
    const info = await parser.getInfo();
    if (info.total > MAX_PDF_PAGES) return parseFailed('too_many_pages');
    const parsed = await parser.getText();
    return parseDone(parsed.text ?? '');
  } catch {
    return parseFailed('parse_error');
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}
