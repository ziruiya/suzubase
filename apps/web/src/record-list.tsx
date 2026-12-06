import type { ListSummaryMethod, RecordData, RecordResponse, SavedView } from '@suzubase/shared-types';
import type { ReactNode } from 'react';
import type { App, Field, Session } from './api';
import { formatDecimal } from './decimal-format';
import { displayValue, lookupDisplay } from './forms';
import { useLanguage } from './i18n';
import type { SelectorOptions } from './selector-options';
import { AttachmentThumbs } from './thumbs';

type Item = Pick<RecordResponse, 'id' | 'recordNo' | 'data' | 'revision' | 'schemaVersion'> & { status?: string };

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

export function RecordList({ app, session, view: selectedView, items, directory, totals, onOpen, renderValue }: {
  app: App; session: Session; view?: Omit<SavedView, 'id'>; items: Item[]; directory?: SelectorOptions; totals?: ListTotals;
  onOpen?: (item: Item) => void;
  renderValue?: (item: Item, field: Field, value: ReactNode) => ReactNode;
}) {
  const { t } = useLanguage();
  const columns = selectedView?.list || selectedView?.columns.length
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
  function valueFor(record: Item, field: Field) {
    const value = record.data[field.fieldId];
    if (field.table) return value ? value + ' ' + (selectedView?.list ? t('viewRows') : '行') : '—';
    if (field.lookup) return record.data[field.lookup.localKeyFieldId] ? lookupDisplay(field, record.data) : '—';
    return value ? displayValue(field, value, session.profile.timeZone, directory) : '—';
  }

  return <section aria-label={selectedView?.list ? t('viewRecords') : 'Records'} className={selectedView?.list ? 'record-grid designed-list' : 'record-grid'}>{items.map((record) =>
        <article className="record-card" key={record.id}>
          <button className="record-link" disabled={!onOpen} onClick={() => onOpen?.(record)}>
            {recordTitle(app.fields, record.data) ?? (selectedView?.list ? t('viewRecord') : 'レコード') + ' ' + record.recordNo}
          </button>
          {record.status && app.workflowStates.some(({ code }) => code === record.status) &&
            <p>{selectedView?.list ? t('viewWorkflow') : 'ステータス'}：{app.workflowStates.find(({ code }) => code === record.status)?.name}</p>}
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
            {summary && <><dt>{field.name} · {t(summary.method)}</dt><dd>{formatDecimal(summary.value)}</dd></>}
          </div>;
        })}
      </dl>}
    </section>;
}
