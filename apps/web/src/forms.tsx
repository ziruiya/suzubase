import { translate as translateMessage, useLanguage, type MessageKey, type Translate } from './i18n';
import { Temporal } from '@js-temporal/polyfill';
import { customizationV1FieldSupport, multiOptionFieldTypes, normalizeCustomizationFieldValue, optionFieldTypes, type CategoryNode, type FormLayout, type FormVariantInterface, type FormVariantLayout, type RecordData, type RecordResponse, type TableField, type TableRow } from '@suzubase/shared-types';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { api, ApiError, appPath, download, json, memberHourCycle, message, type App, type Field, type Session } from './api';
import { directoryType, type SelectorOptions } from './selector-options';
import { LookupPreview, LookupRefresh, ReferenceSelector } from './lookup';
import { RelatedRecords } from './related';
import { FormGrid } from './form-layout';
import { RichTextEditor, RichTextValue, richTextSummary } from './rich-text';
import { draftKey, recoverDraft, removeDrafts, writeDraft, type Draft, type DraftScope } from './drafts';
import { Turnstile, useSampleSiteKey } from './turnstile';
import { AttachmentThumbs } from './thumbs';
import { CustomizationRuntime } from './customization-runtime';

type SaveState = 'editing' | 'local draft saved' | 'submitting' | 'success' | 'failed-retryable' | 'version conflict';
const statusText: Record<SaveState, MessageKey> = {
  editing: 'f1RecordEditing', 'local draft saved': 'f1DraftSavedLocal', submitting: 'f1Submitting',
  success: 'f1RecordSaved', 'failed-retryable': 'f1SaveRetryable', 'version conflict': 'f1VersionConflict',
};

function parseArray(value: string) {
  try {
    const result: unknown = JSON.parse(value || '[]');
    return z.array(z.string()).parse(result);
  } catch {
    return [];
  }
}

class RequiredFieldError extends Error {}

export function normalizeInForm(field: Field, value: string, timeZone: string): string {
  if (field.required && (!value || (field.type === 'richText' && !richTextSummary(value)) || value === '[]' && (multiOptionFieldTypes.has(field.type) || field.type === 'attachment'))) {
    throw new RequiredFieldError(translateMessage('r4Required'));
  }
  if (field.table && value) {
    return JSON.stringify(tableRows(value).map(({ rowId, data }) => ({
      rowId, data: Object.fromEntries(field.table!.fields.filter(({ type }) => type !== 'calculation').map((child) =>
        [child.fieldId, normalizeInForm(runtimeChild(child, true), data[child.fieldId] ?? '', timeZone)])),
    })));
  }
  if (field.type === 'datetime' && value && !value.endsWith('Z')) {
    return Temporal.PlainDateTime.from(value).toZonedDateTime(timeZone, { disambiguation: 'reject' }).toInstant().toString();
  }
  return value;
}

export function dateTimeInputValue(value: string, timeZone: string) {
  return value.endsWith('Z')
    ? Temporal.Instant.from(value).toZonedDateTimeISO(timeZone).toPlainDateTime().toString({ smallestUnit: 'second' })
    : value;
}

function inputValue(field: Field, value: string, timeZone: string) {
  return field.type === 'datetime' ? dateTimeInputValue(value, timeZone) : value;
}

/** R1-00 display formatting for number/calculation values. No attributes = raw stored value (legacy). */
export function formatNumeric(field: Field, value: string): string {
  const attributes = field.attributes;
  if (!attributes) return value;
  const format = field.type === 'calculation' ? attributes.displayFormat : undefined;
  if (format === 'durationHm' || format === 'durationDhm') {
    const seconds = Number(value);
    if (Number.isFinite(seconds)) {
      const total = Math.round(Math.abs(seconds));
      const days = Math.floor(total / 86400); const hours = Math.floor((total % 86400) / 3600); const minutes = Math.floor((total % 3600) / 60);
      const sign = seconds < 0 ? '-' : '';
      return format === 'durationDhm' && days > 0 ? `${sign}${days}d ${hours}h ${minutes}m` : `${sign}${days * 24 + hours}h ${minutes}m`;
    }
    return value;
  }
  if (format === 'date' || format === 'datetime' || format === 'time') {
    // Calculation snapshots in a date/time shape are already stored as ISO text.
    return format === 'date' ? value.slice(0, 10) : format === 'time' ? value.slice(11, 19) || value : value.replace('T', ' ');
  }
  if (!/^-?[0-9]+(\.[0-9]+)?$/.test(value)) return value;
  const negative = value.startsWith('-');
  const [integerRaw, fractionRaw = ''] = (negative ? value.slice(1) : value).split('.');
  let fraction = fractionRaw;
  let integerPart: string;
  if (attributes.decimalPlaces !== undefined) {
    const places = attributes.decimalPlaces;
    const digits = (fractionRaw + '0'.repeat(places + 1)).slice(0, places + 1);
    let rounded = Number(digits.slice(0, places) || '0');
    let integer = BigInt(integerRaw || '0');
    // R7-B (Q8): the field's rounding mode -- stored values are already
    // rounded at write time with the same rule; this keeps legacy values
    // and direct renders consistent with them.
    const mode = attributes.roundingMode ?? 'half-up';
    const anyDropped = /[1-9]/.test(fractionRaw.slice(places));
    const increment = mode === 'floor' ? negative && anyDropped
      : mode === 'ceil' ? !negative && anyDropped
      : Number(digits[places] ?? '0') >= 5;
    if (increment) {
      rounded += 1;
      if (rounded >= 10 ** places) { rounded = 0; integer += 1n; }
    }
    fraction = places === 0 ? '' : String(rounded).padStart(places, '0');
    integerPart = integer.toString();
  } else {
    integerPart = integerRaw.replace(/^0+(?=\d)/, '');
  }
  const grouped = attributes.thousandsSeparator === true || format === 'grouped'
    ? integerPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : integerPart;
  const body = (negative ? '-' : '') + grouped + (fraction ? '.' + fraction : '');
  return attributes.unit ? (attributes.unit.position === 'prefix' ? attributes.unit.symbol + body : body + attributes.unit.symbol) : body;
}

/** R1-00: initial form values for a new record, from field attribute defaults ('$$now' resolved client-side). */
export function defaultRecordValues(fields: Field[], timeZone: string): RecordData {
  const data: RecordData = {};
  for (const field of fields) {
    const value = field.attributes?.defaultValue;
    if (value === undefined || value === null || !field.editable) continue;
    if (Array.isArray(value)) { data[field.fieldId] = JSON.stringify(value); continue; }
    if (value === '$$now') {
      if (field.type === 'date') data[field.fieldId] = Temporal.Now.plainDateISO(timeZone).toString();
      else if (field.type === 'time') data[field.fieldId] = Temporal.Now.plainTimeISO(timeZone).toString({ smallestUnit: 'second' });
      // GPT P1-02: the server accepts only offset-bearing datetimes and
      // normalizes to a UTC instant; the server's own $$now default is the
      // UTC instant too, so the prefill must be the same instant format —
      // a naive local datetime would be rejected on submit.
      else if (field.type === 'datetime') data[field.fieldId] = Temporal.Now.instant().toString({ smallestUnit: 'second' });
      continue;
    }
    data[field.fieldId] = value;
  }
  return data;
}

/** N4 N1-16: render a zoned plain datetime ('YYYY-MM-DDTHH:MM:SS', as
 * produced by inputValue) in the member's effective time format. The
 * 24h rendering is byte-identical to the historical format. */
export function formatZonedDateTime(local: string, timeFormat?: '12h' | '24h'): string {
  const base = local.replace('T', ' ').replace(/^(\d{4})-(\d{2})-(\d{2})/, '$1/$2/$3');
  if (timeFormat !== '12h') return base;
  const match = /^(.* )([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(base);
  if (!match) return base;
  const hour = Number(match[2]);
  const suffix = hour < 12 ? 'AM' : 'PM';
  const hour12 = String(hour % 12 === 0 ? 12 : hour % 12).padStart(2, '0');
  return `${match[1]}${hour12}:${match[3]}${match[4] ? ':' + match[4] : ''} ${suffix}`;
}

/** N4 N1-16: render a stored time-of-day ('HH:MM:SS') in 12h form. */
export function formatTimeOfDay(value: string, timeFormat?: '12h' | '24h'): string {
  if (timeFormat !== '12h') return value;
  const match = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(value);
  if (!match) return value;
  const hour = Number(match[1]);
  const suffix = hour < 12 ? 'AM' : 'PM';
  const hour12 = String(hour % 12 === 0 ? 12 : hour % 12).padStart(2, '0');
  return `${hour12}:${match[2]}${match[3] ? ':' + match[3] : ''} ${suffix}`;
}

export function displayValue(field: Field, value: string, timeZone: string, directory?: SelectorOptions, timeFormat?: '12h' | '24h') {
  if (directoryType(field.type)) {
    const option = directory?.[field.type].find(({ id }) => id === value);
    return option ? option.name + (option.disabled ? translateMessage('f1cInactive') : '') : value;
  }
  if (field.type === 'number' || field.type === 'calculation') return formatNumeric(field, value);
  if (field.type === 'richText') return richTextSummary(value);
  if (optionFieldTypes.has(field.type)) {
    const values = multiOptionFieldTypes.has(field.type) ? parseArray(value) : [value];
    return values.map((id) => {
      const option = field.options.find(({ value }) => value === id);
      return option?.disabled || !option ? (option?.label ?? id) + translateMessage('inactiveOption') : option.label;
    }).join(', ');
  }
  if (field.type === 'date') return value.slice(0, 10).replaceAll('-', '/');
  if (field.type === 'datetime') return formatZonedDateTime(inputValue(field, value, timeZone), timeFormat);
  if (field.type === 'time') return formatTimeOfDay(value, timeFormat);
  if (field.type === 'attachment') return parseArray(value).length ? translateMessage('f1cAttachmentCount', { count: parseArray(value).length }) : '';
  return value;
}

/** J1 signature pad: freehand canvas exported as a PNG file and fed
 * through the exact same upload channel as a picked attachment. */
export function SignaturePad({ disabled, onSave }: {
  disabled: boolean; onSave: (file: File) => void;
}) {
  const { t } = useLanguage();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const last = useRef<{ x: number; y: number } | undefined>(undefined);
  const [hasInk, setHasInk] = useState(false);
  function point(event: React.PointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) * (canvas.width / rect.width),
      y: (event.clientY - rect.top) * (canvas.height / rect.height),
    };
  }
  return <div className="signature-pad stack">
    <canvas ref={canvasRef} width={600} height={200} aria-label={t('variantInterfaceSignature')}
      onPointerDown={(event) => {
        if (disabled) return;
        drawing.current = true;
        last.current = point(event);
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (!drawing.current || disabled) return;
        const canvas = canvasRef.current!;
        const context = canvas.getContext('2d');
        if (!context || !last.current) return;
        const next = point(event);
        context.strokeStyle = '#142638';
        context.lineWidth = 2.5;
        context.lineCap = 'round';
        context.beginPath();
        context.moveTo(last.current.x, last.current.y);
        context.lineTo(next.x, next.y);
        context.stroke();
        last.current = next;
        setHasInk(true);
      }}
      onPointerUp={() => { drawing.current = false; last.current = undefined; }}
      onPointerCancel={() => { drawing.current = false; last.current = undefined; }} />
    <div className="inline">
      <button type="button" disabled={disabled || !hasInk} onClick={() => {
        const canvas = canvasRef.current!;
        canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
        setHasInk(false);
      }}>{t('variantSignatureClear')}</button>
      <button type="button" disabled={disabled || !hasInk} onClick={() => {
        canvasRef.current?.toBlob((blob) => {
          if (blob) onSave(new File([blob], 'signature.png', { type: 'image/png' }));
        }, 'image/png');
      }}>{t('variantSignatureSave')}</button>
    </div>
  </div>;
}

/** Decimal-safe stepper arithmetic (record values are decimal strings). */
function stepDecimal(value: string, delta: number): string {
  const decimals = Math.max((value.split('.')[1] ?? '').length,
    (String(delta).split('.')[1] ?? '').length);
  const scale = 10 ** Math.min(decimals, 10);
  return String((Math.round(Number(value || 0) * scale) + Math.round(delta * scale)) / scale);
}

export function RuntimeField({
  field, value, onChange, session, app, onPending, disabled, directory, controlId, translate, variantUi,
}: {
  field: Field; value: string; onChange: (value: string) => void; session: Session; app: App;
  onPending: (names: string[]) => void; disabled: boolean; directory?: SelectorOptions; controlId?: string; translate?: Translate;
  /** J1: per-cell interface mode, set only on variant forms. */
  variantUi?: FormVariantInterface;
}) {
  const { t } = useLanguage();
  const label = translate ?? t;
  const [pending, setPending] = useState<{ file: File; error?: string }[]>([]);
  const [uploading, setUploading] = useState(false);
  const values = parseArray(value);
  async function upload(files: File[]) {
    if (!files.length) return;
    setUploading(true);
    onPending(files.map(({ name }) => name));
    const next: typeof pending = [];
    const uploaded = [...values];
    for (const file of files) {
      // C6 (U-11): pre-check the size BEFORE uploading -- the user
      // learns the limit and the file's size immediately, not after a
      // failed round trip.
      const limitBytes = app.attachmentMaxBytes ?? 8 * 1024 * 1024;
      if (file.size > limitBytes) {
        next.push({ file, error: t('f1FileTooLarge', { limit: limitBytes, size: file.size }) });
        continue;
      }
      try {
        const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
        const type = file.type || {
          pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', md: 'text/markdown',
          docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        }[extension] || '';
        const path = appPath(app.id) + '/files?' + new URLSearchParams({ name: file.name, type });
        const { id } = await api<{ id: string }>(path, session.token, {
          method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' },
        });
        uploaded.push(id);
      } catch (error) {
        next.push({ file, error: message(error) });
      }
    }
    onChange(JSON.stringify(uploaded));
    setPending(next);
    setUploading(false);
    onPending(next.map(({ file }) => file.name));
  }
  const id = controlId ?? 'field-' + field.fieldId;
  if (!field.editable) return <output id={id}>{value ? displayValue(field, value, session.profile.timeZone, directory, session.profile.timeFormat) : '—'}
    {field.type === 'attachment' && app.thumbnailsEnabled !== false &&
      <AttachmentThumbs appId={app.id} field={field} value={value} session={session} />}</output>;
  if (directoryType(field.type)) {
    const options = directory?.byField?.[field.fieldId] ?? directory?.[field.type];
    return <select id={id} value={value} disabled={disabled || !options} onChange={(event) => onChange(event.target.value)}>
      <option value="">{options ? label('chooseOption') : label('loadingOptions')}</option>
      {value && !options?.some(({ id }) => id === value) && <option value={value}>{value}</option>}
      {options?.map(({ id, name, disabled }) => <option key={id} value={id} disabled={disabled}>
        {name}{disabled ? label('inactiveOption') : ''}
      </option>)}
    </select>;
  }
  if (variantUi?.kind === 'large-choice' && (field.type === 'radio' || field.type === 'select')) {
    return <div id={id} role="radiogroup" aria-labelledby={id + '-label'} className="choice-cards">{field.options.map((option) =>
      <button type="button" key={option.value} className="choice-card" aria-pressed={value === option.value}
        disabled={disabled || option.disabled} onClick={() => onChange(option.value)}>
        {option.label}{option.disabled ? label('inactiveOption') : ''}
      </button>)}</div>;
  }
  if (variantUi?.kind === 'large-choice' && multiOptionFieldTypes.has(field.type)) {
    return <div id={id} role="group" aria-labelledby={id + '-label'} className="choice-cards">{field.options.map((option) =>
      <button type="button" key={option.value} className="choice-card" aria-pressed={values.includes(option.value)}
        disabled={disabled || option.disabled}
        onClick={() => onChange(JSON.stringify(values.includes(option.value)
          ? values.filter((entry) => entry !== option.value) : [...values, option.value]))}>
        {option.label}{option.disabled ? label('inactiveOption') : ''}
      </button>)}</div>;
  }
  if (variantUi?.kind === 'count' && field.type === 'number') {
    const step = variantUi.step ?? 1;
    return <div className="count-stepper inline">
      <button type="button" aria-label={label('variantCountDown')} disabled={disabled}
        onClick={() => onChange(stepDecimal(value, -step))}>−</button>
      <input id={id} type="text" inputMode="decimal" value={value} disabled={disabled}
        onChange={(event) => onChange(event.target.value)} />
      <button type="button" aria-label={label('variantCountUp')} disabled={disabled}
        onClick={() => onChange(stepDecimal(value, step))}>＋</button>
    </div>;
  }
  if (field.type === 'richText') return <RichTextEditor id={id} html={value} disabled={disabled} onChange={onChange} translate={label} />;
  if (field.type === 'multiline') return <textarea id={id} rows={5} value={value} onChange={(event) => onChange(event.target.value)} disabled={disabled} />;
  if (multiOptionFieldTypes.has(field.type)) {
    return <div id={id} role="group" aria-labelledby={id + '-label'} style={field.attributes?.arrangement === 'vertical' ? { display: 'grid', justifyItems: 'start' } : undefined}>{field.options.map((option) =>
      <label className="option" key={option.value}>
        <input type="checkbox" checked={values.includes(option.value)} disabled={disabled || option.disabled}
          onChange={(event) => onChange(JSON.stringify(event.target.checked
            ? [...values, option.value] : values.filter((id) => id !== option.value)))} /> {option.label}
        {option.disabled ? label('inactiveOption') : ''}
      </label>)}</div>;
  }
  if (field.type === 'radio') {
    return <div id={id} role="group" aria-labelledby={id + '-label'} style={field.attributes?.arrangement === 'vertical' ? { display: 'grid', justifyItems: 'start' } : undefined}>{field.options.map((option) =>
      <label className="option" key={option.value}>
        <input type="radio" name={id} checked={value === option.value} disabled={disabled || option.disabled}
          onChange={() => onChange(option.value)} /> {option.label}{option.disabled ? label('inactiveOption') : ''}
      </label>)}</div>;
  }
  if (field.type === 'select') {
    return <select id={id} value={value} onChange={(event) => onChange(event.target.value)} disabled={disabled}>
      <option value="">{label('chooseOption')}</option>
      {field.options.map((option) => <option key={option.value} value={option.value} disabled={option.disabled}>
        {option.label}{option.disabled ? label('inactiveOption') : ''}
      </option>)}
    </select>;
  }
  if (field.type === 'attachment') {
    return <div className="attachment">
      <input id={id} type="file" multiple accept="image/png,image/jpeg,application/pdf,.docx,.xlsx,.pptx,.txt,.csv,.md,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.openxmlformats-officedocument.presentationml.presentation,text/plain,text/csv,text/markdown" disabled={uploading || disabled}
        onChange={(event) => { void upload(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
      <label htmlFor={id + '-camera'}>{label('camera')}</label>
      <input id={id + '-camera'} type="file" accept="image/*" capture="environment" disabled={uploading || disabled}
        onChange={(event) => { void upload(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
      {values.map((fileId, index) => <div key={fileId} className="inline">
        <span>{t('f1Attachment')} {index + 1}</span>
        <button type="button" disabled={uploading || disabled}
          onClick={() => onChange(JSON.stringify(values.filter((id) => id !== fileId)))}>{t('f1Delete')}</button>
      </div>)}
      {uploading && <p role="status">{t('f1Uploading')}</p>}
      {pending.map(({ file, error }, index) => <p key={index} role="alert">{file.name} · {error}</p>)}
      {pending.length > 0 && <div className="inline">
        <button type="button" disabled={uploading || disabled} onClick={() => void upload(pending.map(({ file }) => file))}>{t('f1RetryUpload')}</button>
        <button type="button" disabled={uploading || disabled} onClick={() => { setPending([]); onPending([]); }}>{t('f1DiscardFailedUpload')}</button>
      </div>}
      {variantUi?.kind === 'signature' && <SignaturePad disabled={uploading || disabled}
        onSave={(file) => void upload([file])} />}
    </div>;
  }
  const type = ({
    date: 'date', time: 'time', datetime: 'datetime-local', email: 'email', url: 'url', phone: 'tel',
  } as Record<string, string>)[field.type] ?? 'text';
  return <input id={id} type={type} value={inputValue(field, value, session.profile.timeZone)} disabled={disabled}
    step={type === 'time' || type === 'datetime-local' ? 1 : undefined}
    inputMode={field.type === 'number' ? 'decimal' : undefined}
    onChange={(event) => onChange(event.target.value)} />;
}

function tableRows(value: string): TableRow[] {
  try {
    const rows = JSON.parse(value || '[]');
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

function runtimeChild(child: TableField, editable: boolean): Field {
  return { ...child, editable: editable && child.type !== 'calculation', layoutElement: null, searchMode: null, autoNumber: null };
}

export function Subtable({ field, value, session, app, directory, disabled, creating, onChange, emptyLabel }: {
  field: Field; value: string; session: Session; app: App; directory?: SelectorOptions;
  disabled?: boolean; creating?: boolean; onChange?: (value: string) => void; emptyLabel?: string;
}) {
  const { t } = useLanguage();
  const table = field.table!;
  const rows = tableRows(value);
  const canEdit = field.editable && !!onChange && !disabled;
  function move(index: number, offset: number) {
    const copy = [...rows];
    [copy[index], copy[index + offset]] = [copy[index + offset], copy[index]];
    onChange?.(JSON.stringify(copy));
  }
  return <div className="stack">
    {rows.length === 0 && <p>{emptyLabel ?? t('emptyTable')}</p>}
    {rows.map((row, index) => <details className="panel" key={row.rowId}>
      <summary>{t('f1Row')} {index + 1}</summary>
      <div className="stack">
        {table.fields.map((child) => {
          const id = 'row-' + row.rowId + '-field-' + child.fieldId;
          return <div className="form-field" key={child.fieldId}>
            <label htmlFor={id} id={id + '-label'}>{child.name}{child.required && <span className="sb-required">{t('d5Required')}</span>}</label>
            <RuntimeField controlId={id} field={runtimeChild(child, field.editable && !!onChange)} value={row.data[child.fieldId] ?? ''}
              session={session} app={app} directory={directory} disabled={!!disabled} translate={t} onPending={() => undefined}
              onChange={(next) => onChange?.(JSON.stringify(rows.map((item) => item.rowId === row.rowId
                ? { ...item, data: { ...item.data, [child.fieldId]: next } } : item)))} />
          </div>;
        })}
        {canEdit && <div className="inline">
          {(creating || table.reorderRows) && <>
            <button type="button" disabled={index === 0} onClick={() => move(index, -1)}>{t('f1RowUp')}</button>
            <button type="button" disabled={index === rows.length - 1} onClick={() => move(index, 1)}>{t('f1RowDown')}</button>
          </>}
          {(creating || table.deleteRows) && <button type="button" disabled={rows.length <= table.minRows}
            onClick={() => onChange?.(JSON.stringify(rows.filter(({ rowId }) => rowId !== row.rowId)))}>{t('f1RemoveRow')}</button>}
        </div>}
      </div>
    </details>)}
    {canEdit && (creating || table.addRows) && <button type="button" disabled={rows.length >= table.maxRows}
      onClick={() => onChange?.(JSON.stringify([...rows, { rowId: crypto.randomUUID(), data: {} }]))}>{t('f1AddRow')}</button>}
  </div>;
}

/** Lookup fields show their key together with the copied snapshot values (e.g. 2001（株式会社北星食品）). */
export function lookupDisplay(field: Field, data: RecordData): string {
  const key = data[field.lookup!.localKeyFieldId] ?? '—';
  const copies = (field.lookup!.copies ?? []).map((copy) => data[copy.targetFieldId]).filter(Boolean);
  return copies.length ? translateMessage('f1cLookupDisplay', { key, copies: copies.join(translateMessage('f1cLookupSep')) }) : key;
}

export function RecordValues({ fields, layout, record, session, app, directory, onRefresh }: { onRefresh?: (record: RecordResponse) => void; directory?: SelectorOptions; fields: Field[]; layout: FormLayout; record: RecordResponse; session: Session; app: App }) {
  const { t } = useLanguage();
  const [error, setError] = useState('');
  const formatMeta = (value: string) => new Date(value).toLocaleString(undefined, {
    timeZone: session.profile.timeZone, hourCycle: memberHourCycle(session.profile.timeFormat),
  });
  // B5 (R3 §2.6): in the no-layout fallback the 詳細 section closes with
  // the record's own registration / update timestamps, as in the frozen
  // visual稿. With a configured layout the designer's structure is
  // authoritative and no meta row is injected.
  const metaTrailing = <div className="layout-row">
    <div className="layout-cell" style={{ '--field-width': 6 } as CSSProperties}>
      <dl className="value-row"><dt>{t('d5RegisteredAt')}</dt><dd>{formatMeta(record.createdAt)}</dd></dl>
    </div>
    <div className="layout-cell" style={{ '--field-width': 6 } as CSSProperties}>
      <dl className="value-row"><dt>{t('d5UpdatedAt')}</dt><dd>{formatMeta(record.updatedAt)}</dd></dl>
    </div>
  </div>;
  return <div className="record-values sb-record-values">
    <FormGrid fields={fields} layout={layout}
      fallbackSections={{ basic: t('d5BasicInfo'), detail: t('d5DetailInfo') }}
      fallbackTrailing={metaTrailing}
      render={(field) => <dl className="value-row">
      <dt>{field.attributes?.hideName ? '' : field.name}{field.attributes?.helpText && <small className="sb-field-help">{field.attributes.helpText}</small>}</dt>
      <dd>{field.table ? <Subtable field={field} value={record.data[field.fieldId] ?? ''} session={session} app={app} directory={directory} />
        : field.related ? <RelatedRecords token={session.token} appId={app.id} recordId={record.id} fieldId={field.fieldId} /> : field.lookup ? <>
        {lookupDisplay(field, record.data)}
        {onRefresh && fields.some((key) => key.fieldId === field.lookup!.localKeyFieldId && key.editable) &&
          record.data[field.lookup.localKeyFieldId] && <LookupRefresh token={session.token} onSaved={onRefresh}
            path={appPath(app.id) + '/records/' + record.id + '/lookups/' + field.fieldId + '/refresh'} />}
      </> : field.type === 'attachment'
        ? <>{parseArray(record.data[field.fieldId]).map((id, index) => <button key={id} type="button"
          onClick={() => void download(appPath(app.id) + '/files/' + id, session.token, 'attachment-' + (index + 1))
            .catch((error) => setError(message(error)))}>{t('f1DownloadAttachment', { number: index + 1 })}</button>)}
          {app.thumbnailsEnabled !== false &&
            <AttachmentThumbs appId={app.id} field={field} value={record.data[field.fieldId]} session={session} />}</>
        : field.type === 'richText' && record.data[field.fieldId]
          ? <RichTextValue html={record.data[field.fieldId]} />
          : (record.data[field.fieldId] ? displayValue(field, record.data[field.fieldId], session.profile.timeZone, directory) : '—')}</dd>
    </dl>} />
    {error && <div role="alert">{error}</div>}
  </div>;
}

export function RecordEditor({
  session, app, fields, layout, record, onSaved, onCancel, directory, initialData, desktopSupported = true, variant,
  leaveSignal, onRegisterGuard, narrow,
}: {
  session: Session; app: App; fields: Field[]; layout: FormLayout; directory?: SelectorOptions; record?: RecordResponse;
  initialData?: RecordData;
  desktopSupported?: boolean;
  /** J1: set when the fields/layout above are a resolved form variant. */
  variant?: { name: string; color?: string | null };
  onSaved: (record: RecordResponse) => void; onCancel: () => void;
  /** B5 (R3 §2.6): incremented by the host when a shell-level leave
   * (breadcrumb / back) is attempted; the editor answers with its
   * discard confirmation instead of navigating away silently. */
  leaveSignal?: number;
  /** B5: the host registers the editor's leave guard so shell-level
   * navigation can ask before discarding unsaved changes. The guard
   * returns true when leaving is safe (not dirty, or already saved). */
  onRegisterGuard?: (guard: (() => boolean) | null) => void;
  /** B5: on narrow widths the action bar moves to the end of the form
   * as a sticky bottom bar (contract C-P06); on desktop it sits in the
   * sticky header. Exactly one instance renders at any width. */
  narrow?: boolean;
}) {
  const { t } = useLanguage();
  const newId = useRef('new:' + crypto.randomUUID());
  const replayKey = useRef(crypto.randomUUID());
  const pending = useRef(new Map<string, string[]>());
  const activeDraft = useRef<Draft | undefined>(undefined);
  const [baseline, setBaseline] = useState(record);
  const [latest, setLatest] = useState<RecordResponse>();
  const [recovery, setRecovery] = useState<Draft>();
  const [reselect, setReselect] = useState<string[]>([]);
  const [state, setState] = useState<SaveState>('editing');
  const [error, setError] = useState('');
  const { profile, token } = session;
  const guest = profile.sampleGuest === true;
  const siteKey = useSampleSiteKey(guest);
  const turnstileToken = useRef<string | null>(null);
  const [turnstileReset, setTurnstileReset] = useState(0);
  const allowDraft = profile.localDrafts && app.localDrafts;
  const scope: DraftScope = [profile.tenantId, profile.userId, app.id, record?.id ?? newId.current, app.schemaVersion];
  const form = useForm<RecordData>({ defaultValues: record?.data ?? { ...defaultRecordValues(fields, profile.timeZone), ...initialData } });
  const [focusInset, setFocusInset] = useState(0);
  useEffect(() => {
    const viewport = window.visualViewport;
    const resize = () => setFocusInset(viewport ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0);
    viewport?.addEventListener('resize', resize);
    viewport?.addEventListener('scroll', resize);
    return () => {
      viewport?.removeEventListener('resize', resize);
      viewport?.removeEventListener('scroll', resize);
    };
  }, []);

  useEffect(() => {
    if (!allowDraft) return;
    void recoverDraft(scope).then(setRecovery).catch(() => undefined);
  }, [allowDraft, app.id, app.schemaVersion, record?.id, profile.tenantId, profile.userId]);

  const [selecting, setSelecting] = useState<Field>();
  const [categoryIds, setCategoryIds] = useState<string[]>(record?.categoryIds ?? []);
  const watchedValues = useWatch({ control: form.control });
  // CORE-B6 (F5): live calculation preview. While the user types, the
  // current values go to the same shadow engine the designer test-run
  // uses (POST records/calculate-preview, zero writes) and formula
  // fields update in place instead of staying blank until save. Guests
  // keep the previous behavior (the endpoint is member-only).
  const hasFormulaFields = fields.some((field) => field.formula);
  const [calcPreview, setCalcPreview] = useState<Record<string, string>>({});
  const previewSeq = useRef(0);
  useEffect(() => {
    if (guest || !hasFormulaFields) return;
    const handle = setTimeout(() => {
      const seq = ++previewSeq.current;
      const values = Object.fromEntries(Object.entries(watchedValues ?? {})
        .map(([key, value]) => [key, typeof value === 'string' ? value : '']));
      void api<{ values: Record<string, string> }>(appPath(app.id) + '/records/calculate-preview', token, json('POST', { values }))
        .then((result) => { if (previewSeq.current === seq) setCalcPreview(result.values); })
        .catch(() => undefined);
    }, 300);
    return () => clearTimeout(handle);
    // watchedValues is a fresh object per change; app/token/guest are stable per editor instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchedValues]);
  const uiByField = new Map((layout as FormVariantLayout).flatMap((row) => row.cells)
    .filter((cell) => cell.ui).map((cell) => [cell.fieldId, cell.ui!] as const));
  function editableValues(values: RecordData): RecordData {
    return Object.fromEntries(fields.filter(({ editable, fieldId }) => editable && Object.hasOwn(values, fieldId))
      .map(({ fieldId }) => [fieldId, values[fieldId]]));
  }

  function ownDraft(draft: Draft) {
    return draft.scope[0] === scope[0] && draft.scope[1] === scope[1] && draft.scope[2] === scope[2] &&
      (draft.scope[3] === scope[3] || draft.key === activeDraft.current?.key);
  }

  async function saveDraft() {
    setError('');
    const savedAt = Date.now();
    const values = editableValues(form.getValues());
    const draft = {
      key: draftKey(scope), scope, revision: baseline?.revision ?? null, values,
      changedFields: Object.keys(values).filter((id) => values[id] !== (baseline?.data[id] ?? '')),
      pendingFiles: [...pending.current].flatMap(([fieldId, names]) => names.map((name) => ({ fieldId, name }))),
      savedAt, expiresAt: savedAt + profile.draftExpiryHours * 3600000,
    };
    try {
      const previous = activeDraft.current;
      await writeDraft(draft, () => session.draftAllowed.current && allowDraft);
      if (previous && previous.key !== draft.key) await removeDrafts((entry) => entry.key === previous.key);
      activeDraft.current = draft;
      setState('local draft saved');
    } catch (error) {
      const transactionAborted = error instanceof Error && error.message === 'Draft transaction aborted';
      setError(transactionAborted ? t('f1ApiRequestFailed') : message(error));
    }
  }

  async function submit(values: RecordData) {
    setError('');
    form.clearErrors();
    if (guest && !turnstileToken.current) {
      setError(t('f1CompleteVerification'));
      return;
    }
    if ([...pending.current.values()].some((names) => names.length) || reselect.length) {
      setError(t('f1PendingAttachment'));
      return;
    }
    const data: RecordData = {};
    let invalid = false;
    for (const field of fields.filter(({ editable }) => editable)) {
      try {
        const normalized = normalizeInForm(field, values[field.fieldId] ?? '', profile.timeZone);
        if (normalized || baseline && normalized === '') data[field.fieldId] = normalized;
      } catch (error) {
        form.setError(field.fieldId, { message: error instanceof RequiredFieldError ? t('r4Required') : message(error) });
        invalid = true;
      }
    }
    if (invalid) return;
    setState('submitting');
    const path = appPath(app.id) + '/records';
    const categories = app.categories?.enabled ? { categoryIds } : {};
    try {
      const guestHeaders: Record<string, string> = guest ? { 'x-turnstile-token': turnstileToken.current! } : {};
      const saved = baseline
        ? await api<RecordResponse>(path + '/' + baseline.id, token, { ...json('PUT', { revision: baseline.revision, data, ...categories }), headers: guestHeaders })
        : await api<RecordResponse>(path, token, { ...json('POST', { data, ...categories }), headers: { 'Idempotency-Key': replayKey.current, ...guestHeaders } });
      if (guest) { turnstileToken.current = null; setTurnstileReset((n) => n + 1); }
      setState('success');
      if (allowDraft) await removeDrafts(ownDraft).catch(() => undefined);
      onSaved(saved);
    } catch (error) {
      if (error instanceof ApiError && error.body.code === 'REVISION_CONFLICT') {
        setLatest(error.body.current as RecordResponse);
        setState('version conflict');
        return;
      }
      if (error instanceof ApiError && Array.isArray(error.body.message)) {
        for (const item of error.body.message) {
          if (fields.some(({ fieldId }) => fieldId === item?.field)) form.setError(item.field, { message: item.message });
        }
      }
      setError(message(error));
      setState('failed-retryable');
    }
  }
  const busy = state === 'submitting';
  // B5 (R3 §2.6): unsaved-changes guard. Dirty = form values diverged,
  // the category selection changed, or files are staged for upload.
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const dirty = form.formState.isDirty
    || categoryIds.join(',') !== (record?.categoryIds ?? []).join(',')
    || [...pending.current.values()].some((names) => names.length > 0)
    || reselect.length > 0;
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty && state !== 'success';
  useEffect(() => {
    if (!onRegisterGuard) return;
    onRegisterGuard(() => !dirtyRef.current);
    return () => onRegisterGuard(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onRegisterGuard]);
  useEffect(() => {
    if (leaveSignal && dirtyRef.current) setConfirmDiscard(true);
  }, [leaveSignal]);
  useEffect(() => {
    if (!dirty) return;
    const handler = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);
  const requestCancel = () => {
    if (dirtyRef.current) setConfirmDiscard(true);
    else onCancel();
  };
  const jumpToField = (fieldId: string) => {
    const el = document.getElementById('field-' + fieldId);
    el?.scrollIntoView({ block: 'center' });
    if (el instanceof HTMLElement) el.focus({ preventScroll: true });
  };
  const errorFields = fields.filter((field) => form.formState.errors[field.fieldId]);
  const customizationPayload = {
    recordId: record?.id ?? null,
    recordNo: record?.recordNo ?? null,
    mode: record ? 'edit' : 'create',
    revision: baseline?.revision ?? null,
  };
  const orderedCategories: { node: CategoryNode; depth: number }[] = [];
  if (app.categories) {
    const walk = (parentId: string | null, depth: number) => {
      for (const node of app.categories.nodes.filter((entry) => entry.parentId === parentId)
        .sort((a, b) => a.sortOrder - b.sortOrder)) {
        orderedCategories.push({ node, depth });
        walk(node.id, depth + 1);
      }
    };
    walk(null, 0);
  }
  const titleField = fields.find(({ searchMode }) => searchMode === 'name');
  const recordTitle = record && titleField ? record.data[titleField.fieldId] : undefined;
  const actionBar = (
    <div className="save-bar sb-editor-actions" style={{ bottom: focusInset }}>
      {allowDraft && <button type="button" disabled={busy} onClick={() => void saveDraft()}>{t('f1SaveDraft')}</button>}
      <button type="button" onClick={requestCancel} disabled={busy}>{t('f1Cancel')}</button>
      <button className="primary" disabled={busy || Boolean(latest)} type="submit">{t('f1SaveRecord')}</button>
    </div>
  );
  return <form className={variant ? 'editor stack variant-form' : 'editor stack'} onSubmit={form.handleSubmit(submit)} noValidate>
    <CustomizationRuntime
      appId={app.id}
      session={session}
      event={state === 'success' ? 'record.edit.submit.success'
        : busy ? 'record.edit.submit'
        : 'record.edit.show'}
      payload={customizationPayload}
      desktopSupported={desktopSupported}
      onFieldSet={(fieldId, value) => {
        const field = fields.find((entry) => entry.fieldId === fieldId);
        if (!field) return { ok: false, reason: 'field-not-editable' };
        const normalized = normalizeCustomizationFieldValue(field, value);
        if (!normalized.ok) return normalized;
        if (customizationV1FieldSupport[field.type] !== 'SUPPORTED'
          || !field.editable || state === 'success' || state === 'submitting') {
          return { ok: false, reason: 'field-not-editable' };
        }
        form.setValue(fieldId, normalized.value, { shouldDirty: true, shouldValidate: true });
        return normalized;
      }}
      onSubmitRequest={() => {
        if (busy || state === 'success') return false;
        void form.handleSubmit(submit)();
        return true;
      }}
    />
    <div className="inline spread sb-editor-head"><h2>{record ? (recordTitle ? t('f1cEditRecordNamed', { title: recordTitle }) : t('f1cEditRecord')) : t('f1cNewRecord')}</h2>
      {!narrow && actionBar}
    </div>
    {confirmDiscard && <section className="notice" aria-label={t('d5DiscardTitle')}>
      <p><strong>{t('d5DiscardTitle')}</strong></p>
      <p>{t('d5DiscardBody')}</p>
      <div className="inline">
        <button type="button" onClick={() => setConfirmDiscard(false)}>{t('d5KeepEditing')}</button>
        <button type="button" className="danger" onClick={onCancel}>{t('d5DiscardConfirm')}</button>
      </div>
    </section>}
    <p role="status">{t(statusText[state])}</p>
    {variant && <p className="variant-banner"><span className="variant-dot"
      style={variant.color ? { background: variant.color } : undefined} />{variant.name}</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {errorFields.length > 0 && <div className="sb-error-summary" role="alert">
      <p>{t('d5ErrorSummary')}</p>
      <ul>{errorFields.map((field) => <li key={field.fieldId}>
        <button type="button" onClick={() => jumpToField(field.fieldId)}>{field.name}</button>
      </li>)}</ul>
    </div>}
    {recovery && <section className="notice" aria-label={t('f1RecoverDraft')}>
      <p>{recovery.scope[4] === scope[4] ? t('f1DraftAvailable') :
        t('f1DraftFormChanged')}</p>
      <div className="inline">
        <button type="button" onClick={() => {
          const changedOnServer = baseline && recovery.revision !== baseline.revision;
          for (const [id, value] of Object.entries(editableValues(recovery.values))) {
            if (!changedOnServer || recovery.changedFields?.includes(id)) form.setValue(id, value);
          }
          if (changedOnServer) {
            setLatest(baseline);
            setState('version conflict');
          }
          setReselect(recovery.pendingFiles.map(({ name }) => name));
          activeDraft.current = recovery;
          setRecovery(undefined);
        }}>{t('f1RestoreDraft')}</button>
        <button type="button" onClick={() => {
          void removeDrafts((draft) => draft.key === recovery.key).catch(() => undefined);
          setRecovery(undefined);
        }}>{t('f1DiscardDraft')}</button>
      </div>
    </section>}
    {reselect.length > 0 && <div className="notice">
      <p>{t('f1ReselectFiles')}{reselect.join(', ')}</p>
      <button type="button" onClick={() => setReselect([])}>{t('f1ConfirmReselectFiles')}</button>
    </div>}
    {latest && <section className="notice" aria-label={t('f1RecordConflict')}>
      <h3>{t('f1ServerRevision', { revision: latest.revision })}</h3>
      <dl className="conflict">
        {fields.filter(({ fieldId }) => (latest.data[fieldId] ?? '') !== (form.getValues(fieldId) ?? '')).map((field) =>
          <div key={field.fieldId}><dt>{field.name}</dt><dd>{t('f1cServerValue')} · {latest.data[field.fieldId] || '—'}</dd>
            <dd>{t('f1cEditingValue')} · {form.getValues(field.fieldId) || '—'}</dd></div>)}
      </dl>
      <button type="button" onClick={() => {
        const values = editableValues(form.getValues());
        const changed = Object.fromEntries(Object.entries(values).filter(([id, value]) => (baseline?.data[id] ?? '') !== value));
        form.reset({ ...latest.data, ...changed });
        setBaseline(latest);
        setLatest(undefined);
        setState('editing');
      }}>{t('f1CopyMyChanges')}</button>
    </section>}
    <FormGrid fields={fields} layout={layout}
      fallbackSections={{ basic: t('d5BasicInfo'), detail: t('d5DetailInfo') }}
      render={(field) => <div className="form-field">
      <label htmlFor={'field-' + field.fieldId} id={'field-' + field.fieldId + '-label'}>{field.attributes?.hideName ? '' : field.name}{field.required && <span className="sb-required">{t('d5Required')}</span>}</label>
      {field.attributes?.helpText && <small className="sb-field-help">{field.attributes.helpText}</small>}
      {field.table ? <Controller name={field.fieldId} control={form.control} defaultValue="" render={({ field: input, fieldState }) => <>
        <Subtable field={field} value={input.value ?? ''} session={session} app={app} directory={directory} disabled={busy} creating={!record}
          onChange={(value) => { input.onChange(value); if (!latest) setState('editing'); }} />
        {fieldState.error && <p role="alert">{fieldState.error.message}</p>}
      </>} /> : field.related ? record && <RelatedRecords token={token} appId={app.id} recordId={record.id} fieldId={field.fieldId} /> : field.lookup ? <>
      <LookupPreview token={token} fieldId={field.fieldId} recordId={record?.id}
        path={appPath(app.id) + '/records/lookup-preview'} disabled={busy}
        value={watchedValues[field.lookup.localKeyFieldId] ?? ''} />
      {fields.some((key) => key.fieldId === field.lookup!.localKeyFieldId && key.editable) &&
        <button type="button" disabled={busy} onClick={() => setSelecting(field)}>{t('f1ChooseReference')}</button>}
      </> :
      <Controller name={field.fieldId} control={form.control} defaultValue="" render={({ field: input, fieldState }) => <>
        <RuntimeField field={field} value={!field.editable && field.formula ? calcPreview[field.fieldId] ?? input.value ?? '' : input.value ?? ''} session={session} app={app} disabled={busy} directory={directory}
          translate={t} variantUi={uiByField.get(field.fieldId)}
          onChange={(value) => { input.onChange(value); if (!latest) setState('editing'); }}
          onPending={(names) => pending.current.set(field.fieldId, names)} />
        {fieldState.error && <p role="alert" className="error">{fieldState.error.message}</p>}
      </>} />}
    </div>} />
    {selecting?.lookup && <ReferenceSelector token={token} fieldId={selecting.fieldId} recordId={record?.id}
      keyFieldId={selecting.lookup.keyFieldId} path={appPath(app.id) + '/records/reference-search'}
      close={() => setSelecting(undefined)} select={(key) => {
        form.setValue(selecting.lookup!.localKeyFieldId, key, { shouldDirty: true });
        setState('editing');
        setSelecting(undefined);
      }} />}
    {app.categories?.enabled && orderedCategories.length > 0 && <fieldset className="stack">
      <legend>{t('f1Category')}</legend>
      {orderedCategories.map(({ node, depth }) => <label className="option" key={node.id} style={{ marginLeft: depth * 20 }}>
        <input type="checkbox" checked={categoryIds.includes(node.id)} disabled={busy}
          onChange={(event) => setCategoryIds((previous) => event.target.checked
            ? [...previous, node.id] : previous.filter((id) => id !== node.id))} /> {node.name}
      </label>)}
    </fieldset>}
    <p className="muted">{t('f1RecordTimeZone', { zone: profile.timeZone })}</p>
    {allowDraft ? <details><summary>{t('f1AboutDrafts')}</summary>
      <p>{t('f1DraftExpiry', { days: profile.draftExpiryHours / 24 })}</p>
    </details> : <p className="muted">{t('f1LocalDraftsDisabled')}</p>}
    {guest && <div className="stack">
      <p className="muted">{t('f1SampleEditHelp')}</p>
      {siteKey && <Turnstile siteKey={siteKey} resetSignal={turnstileReset}
        onToken={(token) => { turnstileToken.current = token; }} />}
    </div>}
    {narrow && actionBar}
  </form>;
}
