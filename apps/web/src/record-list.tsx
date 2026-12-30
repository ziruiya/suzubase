import { listFilterKind, type ListSummaryMethod, type RecordData, type RecordResponse, type SavedView } from '@suzubase/shared-types';
import { useEffect, useRef, type ReactNode } from 'react';
import type { App, Field, Session } from './api';
import { formatDecimal } from './decimal-format';
import { Checkbox, StatusChip } from './design-system/components';
import { displayValue, formatNumeric, lookupDisplay } from './forms';
import { useLanguage } from './i18n';
import type { SelectorOptions } from './selector-options';
import { AttachmentThumbs } from './thumbs';

type Item = Pick<RecordResponse, 'id' | 'recordNo' | 'data' | 'revision' | 'schemaVersion'> & { status?: string; updatedAt?: string; truncatedFields?: string[] };

export interface ListTotals {
  count: string;
  summaries: { fieldId: string; method: ListSummaryMethod; value: string | null }[];
}
export interface ListPage {
  items: Item[];
  nextCursor: string | null;
  totals?: ListTotals;
}

/**
 * Display title of a record: the value of the app's name field
 * (searchMode 'name'), if the record has one.
 */
export function recordTitle(fields: Field[], data: RecordData): string | undefined {
  const field = fields.find(({ searchMode }) => searchMode === 'name');
  const value = field ? data[field.fieldId] : undefined;
  return value ? value : undefined;
}

/**
 * B4 (D-08): aggregate values follow the FIELD's own number format.
 * When the field defines decimalPlaces, the field formatter (same
 * rounding mode / grouping / unit rules as record values) governs;
 * otherwise the shared aggregate rule (grouped, at most two fraction
 * digits, trimmed) applies and the field's unit is still honoured.
 * Values are never forced through a uniform integer format.
 */
export function formatAggregateValue(field: Field | undefined, value: string | null): string {
  if (value === null || value === undefined) return '—';
  if (field?.attributes?.decimalPlaces !== undefined) return formatNumeric(field, value);
  const base = formatDecimal(value);
  const unit = field?.attributes?.unit;
  if (!unit || base === '—') return base;
  return unit.position === 'prefix' ? unit.symbol + base : base + unit.symbol;
}

/** Column set shared by the table and card renderings (view contract D-06). */
export function listColumns(app: App, selectedView?: Omit<SavedView, 'id'>): Field[] {
  return selectedView?.list || selectedView?.columns.length
    ? selectedView.columns.map(({ fieldId }) => app.fields.find((field) => field.fieldId === fieldId)!).filter(Boolean)
    : (() => {
        // Default cards follow the form layout order (not the raw field list,
        // which arrives code-sorted) and skip related fields: they have no
        // value of their own and would render as a misleading empty dash.
        const order = new Map<string, number>();
        (app.formLayout ?? []).flatMap((row) => row.cells ?? []).forEach((cell, index) => {
          if (!order.has(cell.fieldId)) order.set(cell.fieldId, index);
        });
        return app.fields.filter(({ type }) => type !== 'layout' && type !== 'related')
          .sort((a, b) => (order.get(a.fieldId) ?? 9999) - (order.get(b.fieldId) ?? 9999));
      })();
}

function useValueFor(app: App, session: Session, directory?: SelectorOptions) {
  const { t } = useLanguage();
  return (record: Item, field: Field) => {
    const value = record.data[field.fieldId];
    if (field.table) return value ? value + ' ' + t('viewRows') : '—';
    if (field.lookup) return record.data[field.lookup.localKeyFieldId] ? lookupDisplay(field, record.data) : '—';
    return value ? displayValue(field, value, session.profile.timeZone, directory, session.profile.timeFormat) : '—';
  };
}

export function RecordList({ app, session, view: selectedView, items, directory, totals, onOpen, renderValue }: {
  app: App; session: Session; view?: Omit<SavedView, 'id'>; items: Item[]; directory?: SelectorOptions; totals?: ListTotals;
  onOpen?: (item: Item) => void;
  renderValue?: (item: Item, field: Field, value: ReactNode) => ReactNode;
}) {
  const { t } = useLanguage();
  const valueFor = useValueFor(app, session, directory);
  const columns = listColumns(app, selectedView);
  return <section aria-label={selectedView?.list ? t('viewRecords') : t('r4Records')} className={selectedView?.list ? 'record-grid designed-list' : 'record-grid'}>{items.map((record) =>
        <article className="record-card" key={record.id}>
          <button className="record-link" disabled={!onOpen} onClick={() => onOpen?.(record)}>
            {recordTitle(app.fields, record.data) ?? t('viewRecord') + ' ' + record.recordNo}
          </button>
          {record.status && app.workflowStates.some(({ code }) => code === record.status) &&
            <p>{t('viewWorkflow')}：{app.workflowStates.find(({ code }) => code === record.status)?.name}</p>}
          <dl className={(selectedView?.list || selectedView?.columns.length) ? 'view-columns' : undefined}>{columns.map((field, columnIndex) => <div key={field.fieldId}
            className={selectedView?.freezeFirstColumn && columnIndex === 0 ? 'frozen-column' : undefined}
            style={(selectedView?.list || selectedView?.columns.length) ? { flexBasis: selectedView.columns.find(({ fieldId }) => fieldId === field.fieldId)?.width } : undefined}>
            <dt>{field.attributes?.hideName ? '' : field.name}</dt>
            <dd>{renderValue ? renderValue(record, field, valueFor(record, field)) : <span>{valueFor(record, field)}</span>}
              {field.type === 'attachment' && app.thumbnailsEnabled !== false &&
                <AttachmentThumbs appId={app.id} field={field} value={record.data[field.fieldId]} session={session} />}</dd>
          </div>)}</dl>
        </article>)}
      {!!totals?.summaries.length && <dl aria-label={t('viewSummaries')} className="view-columns list-totals">
        {columns.map((field) => {
          const summary = totals.summaries.find(({ fieldId }) => fieldId === field.fieldId);
          return <div key={field.fieldId} style={{ flexBasis: selectedView?.columns.find(({ fieldId }) => fieldId === field.fieldId)?.width }}>
            {summary && <><dt>{field.name} · {t(summary.method)}</dt><dd>{formatAggregateValue(field, summary.value)}</dd></>}
          </div>;
        })}
      </dl>}
    </section>;
}

/**
 * B4 desktop table (R3 §2.5 / Contract C C-P05): real <table> on the DS
 * .sb-table contract (40px rows, sticky header inside the shell's single
 * scroll container). The title column (or the view's frozen first column)
 * sticks to the left; wide tables keep only the D-28-sanctioned local
 * horizontal scroll. Row click opens the record; the selection checkbox
 * and inline-edit controls stay independent of row navigation.
 */
export function RecordTable({ app, session, view: selectedView, items, directory, onOpen, renderValue, selection }: {
  app: App; session: Session; view?: Omit<SavedView, 'id'>; items: Item[]; directory?: SelectorOptions;
  onOpen?: (item: Item) => void;
  renderValue?: (item: Item, field: Field, value: ReactNode) => ReactNode;
  selection?: { selected: ReadonlySet<string>; onToggle: (id: string, next: boolean) => void; onToggleAll: (next: boolean) => void };
}) {
  const { t } = useLanguage();
  const valueFor = useValueFor(app, session, directory);
  const columns = listColumns(app, selectedView);
  const titleField = app.fields.find(({ searchMode }) => searchMode === 'name');
  const stickyField = selectedView?.freezeFirstColumn ? columns[0] : (titleField && columns.includes(titleField) ? titleField : undefined);
  const hasStatus = app.workflowStates.length > 0;
  // The workflow status rides as its own column right after the title
  // column (Contract C C-P05); workflow states carry no tone data in the
  // product, so the chip stays neutral (dot + text, never colour alone).
  type TableColumn = { field: Field } | { status: true };
  const tableColumns: TableColumn[] = [];
  for (const field of columns) {
    tableColumns.push({ field });
    if (hasStatus && field === titleField) tableColumns.push({ status: true });
  }
  if (hasStatus && !tableColumns.some((column) => 'status' in column)) tableColumns.unshift({ status: true });
  const allSelected = !!selection && items.length > 0 && items.every((item) => selection.selected.has(item.id));
  // An untitled record still needs a scannable label in its title cell:
  // the same record-number fallback the card link and the summary cards
  // use (recordTitle ?? viewRecord + recordNo), never a blank cell.
  const displayValue = (record: Item, field: Field) => {
    const value = valueFor(record, field);
    if (field === titleField && (value === '' || value === undefined)) {
      return recordTitle(app.fields, record.data) ?? t('viewRecord') + ' ' + record.recordNo;
    }
    // C4: a shortened list value is marked as continued, never
    // silently passed off as the full text.
    if (typeof value === 'string' && value && record.truncatedFields?.includes(field.fieldId)) return value + '…';
    return value;
  };
  const stickyLeft = selection ? 38 : 0;
  // The wrap only becomes a horizontal scroll container when the
  // columns actually overflow; otherwise overflow stays visible so the
  // sticky header keeps working against the shell's single scroller.
  const wrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const update = () => {
      const table = wrap.querySelector('table');
      wrap.classList.toggle('sb-rtable-fit', !!table && table.scrollWidth <= wrap.clientWidth + 1);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [items.length, columns.length]);
  return (
    <div className="sb-rtable-wrap" ref={wrapRef}>
      <table className="sb-table sb-rtable">
        <thead><tr>
          {selection && <th className="sb-rtable-check" style={{ left: 0 }}>
            <Checkbox label={t('rlSelectAll')} checked={allSelected}
              onChange={(next) => selection.onToggleAll(next)} />
          </th>}
          {tableColumns.map((column) => 'status' in column
            ? <th key="__status">{t('rlStatusColumn')}</th>
            : (
              <th key={column.field.fieldId}
                className={[listFilterKind(column.field.type) === 'number' ? 'sb-cell-num' : '',
                  column.field === stickyField ? 'sb-rtable-sticky' : ''].filter(Boolean).join(' ') || undefined}
                style={{
                  ...(selectedView?.columns.find(({ fieldId }) => fieldId === column.field.fieldId)?.width !== undefined
                    ? { width: selectedView.columns.find(({ fieldId }) => fieldId === column.field.fieldId)!.width } : {}),
                  ...(column.field === stickyField ? { left: stickyLeft } : {}),
                }}>
                {column.field.attributes?.hideName ? '' : column.field.name}
              </th>
            ))}
        </tr></thead>
        <tbody>{items.map((record) => {
          const state = record.status ? app.workflowStates.find(({ code }) => code === record.status) : undefined;
          return (
            <tr key={record.id} className={selection?.selected.has(record.id) ? 'sb-selected' : undefined}
              onClick={(event) => {
                if ((event.target as HTMLElement).closest('button, input, select, textarea, a, label, [role="checkbox"], [data-inline-armed="true"]')) return;
                onOpen?.(record);
              }}>
              {selection && <td className="sb-rtable-check" style={{ left: 0 }}>
                <Checkbox label={t('rlSelectRecord', { name: recordTitle(app.fields, record.data) ?? t('viewRecord') + ' ' + record.recordNo })}
                  checked={selection.selected.has(record.id)}
                  onChange={(next) => selection.onToggle(record.id, next)} />
              </td>}
              {tableColumns.map((column) => 'status' in column
                ? <td key="__status">{state && <StatusChip tone="neutral">{state.name}</StatusChip>}</td>
                : (
                  <td key={column.field.fieldId}
                    className={[listFilterKind(column.field.type) === 'number' ? 'sb-cell-num' : '',
                      column.field === titleField ? 'sb-cell-title' : '',
                      column.field === stickyField ? 'sb-rtable-sticky' : ''].filter(Boolean).join(' ') || undefined}
                    style={column.field === stickyField ? { left: stickyLeft } : undefined}>
                    {renderValue ? renderValue(record, column.field, displayValue(record, column.field)) : <span>{displayValue(record, column.field)}</span>}
                    {column.field.type === 'attachment' && app.thumbnailsEnabled !== false &&
                      <AttachmentThumbs appId={app.id} field={column.field} value={record.data[column.field.fieldId]} session={session} />}
                  </td>
                ))}
            </tr>
          );
        })}</tbody>
      </table>
    </div>
  );
}

/**
 * B4 mobile summary cards (R3 §2.5, M-38/M-42): title (never repeated in
 * the field rows) + up to three key fields + workflow status chip +
 * updated date. Only for plain lists; configured views keep their own
 * rendering (D-06-R2).
 */
export function RecordSummaryCards({ app, session, view: selectedView, items, directory, onOpen }: {
  app: App; session: Session; view?: Omit<SavedView, 'id'>; items: Item[]; directory?: SelectorOptions;
  onOpen?: (item: Item) => void;
}) {
  const { t } = useLanguage();
  const valueFor = useValueFor(app, session, directory);
  const titleField = app.fields.find(({ searchMode }) => searchMode === 'name');
  const keyFields = listColumns(app, selectedView).filter((field) => field !== titleField).slice(0, 3);
  return (
    <section aria-label={t('r4Records')} className="sb-sumcards">
      {items.map((record) => {
        const state = record.status ? app.workflowStates.find(({ code }) => code === record.status) : undefined;
        const updated = record.updatedAt
          ? new Date(record.updatedAt).toLocaleDateString(undefined, { timeZone: session.profile.timeZone, month: 'numeric', day: 'numeric' })
          : '';
        return (
          <article key={record.id} className="sb-sumcard" onClick={(event) => {
            if ((event.target as HTMLElement).closest('button, input, select, textarea, a, label')) return;
            onOpen?.(record);
          }}>
            <div className="sb-sumcard-head">
              <button type="button" className="record-link sb-sumcard-title" disabled={!onOpen} onClick={() => onOpen?.(record)}>
                {recordTitle(app.fields, record.data) ?? t('viewRecord') + ' ' + record.recordNo}
              </button>
              {state && <StatusChip tone="neutral">{state.name}</StatusChip>}
            </div>
            {keyFields.map((field) => (
              <div key={field.fieldId} className="sb-sumcard-row">
                <span className="sb-sumcard-label">{field.attributes?.hideName ? '' : field.name}</span>
                <span className={listFilterKind(field.type) === 'number' ? 'sb-sumcard-value sb-cell-num' : 'sb-sumcard-value'}>{valueFor(record, field)}</span>
              </div>
            ))}
            {updated && <div className="sb-sumcard-foot">{t('rlUpdatedSuffix', { date: updated })}</div>}
          </article>
        );
      })}
    </section>
  );
}
