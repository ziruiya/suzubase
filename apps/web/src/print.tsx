import { useLanguage } from './i18n';
import type { FormLayout, RecordResponse } from '@suzubase/shared-types';
import { useEffect, useState } from 'react';
import { api, appPath, memberHourCycle, message, type App, type Field, type Session } from './api';
import { displayValue, RecordValues } from './forms';
import type { SelectorOptions } from './selector-options';

/**
 * R7 wave 1 (R7-A printing: P3 record print, P4 list print, G7 entry).
 *
 * Print views introduce NO new data path (prefreeze M-02): the record
 * print renders exactly the authorized /form payload the detail screen
 * already holds, and the list print pages through the same authorized
 * list/search endpoints as the interactive list, with the same view,
 * category and search parameters. Field/record/space authorization is
 * therefore the live EffectiveAccess by construction — nothing is
 * rendered from raw HTML, hidden columns or a cache.
 *
 * B7 (R3 §3.7): sample-guest sessions print the fixed demo footer mark
 * ("SuzuBase 公開デモ出力") on both views -- the one sample marker that
 * is deliberately NOT converged into the banner, so demo printouts can
 * never pass as real documents.
 *
 * P3 scope notes: system fields are not printed as fields (the record
 * number appears in the title only), and comments are NOT part of the
 * printout (kintone-side behaviour unconfirmed; excluded deliberately
 * and stated on the page). The workflow status overview is opt-in
 * (default off), per the frozen brief.
 */

type Item = Pick<RecordResponse, 'id' | 'recordNo' | 'data' | 'revision' | 'schemaVersion'> & { status?: string };
type HistoryEvent = {
  kind: string; actorLabel: string; occurredAt: string;
  workflow?: { action: string | null; from: string | null; to: string | null; reason: string | null } | null;
};

export function RecordPrint({ app, session, record, fields, layout, directory, back }: {
  app: App; session: Session; record: RecordResponse; fields: Field[]; layout: FormLayout;
  directory?: SelectorOptions; back: () => void;
}) {
  const { t } = useLanguage();
  const [withStatus, setWithStatus] = useState(false);
  const [events, setEvents] = useState<HistoryEvent[]>();
  const state = record.status ? app.workflowStates.find(({ code }) => code === record.status) : undefined;
  useEffect(() => {
    if (!withStatus || events) return;
    let cancelled = false;
    void api<{ events: HistoryEvent[] }>(appPath(app.id) + '/records/' + record.id + '/history', session.token)
      .then((output) => { if (!cancelled) setEvents(output.events); })
      .catch(() => { if (!cancelled) setEvents([]); });
    return () => { cancelled = true; };
  }, [withStatus]);
  const transitions = (events ?? []).filter((event) => event.workflow);
  return <section className="print-page stack">
    <div className="inline no-print">
      <button onClick={back}>{t('f1BackToRecord')}</button>
      <button className="primary" onClick={() => window.print()}>{t('f1Print')}</button>
      <label className="option"><input type="checkbox" checked={withStatus}
        onChange={(event) => setWithStatus(event.target.checked)} /> {t('f1IncludeWorkflowSummary')}</label>
    </div>
    <header className="stack">
      <h1>{app.name} · {t('f1RecordNumber', { number: record.recordNo })}</h1>
      <p className="muted">{t('f1PrintDate', { date: new Date().toLocaleString(undefined, { timeZone: session.profile.timeZone, hourCycle: memberHourCycle(session.profile.timeFormat) }) })}</p>
    </header>
    <RecordValues fields={fields} layout={layout} record={record} session={session} app={app} directory={directory} />
    {withStatus && <section aria-label={t('f1WorkflowSummary')} className="stack">
      <h2>{t('f1WorkflowSummary')}</h2>
      <p>{t('f1CurrentState')} {state ? state.name : '—'}</p>
      {events === undefined ? <p role="status">{t('f1Loading')}</p>
        : transitions.length === 0 ? <p className="muted">{t('f1NoWorkflowTransitions')}</p>
        : <table className="print-table"><thead><tr><th>{t('f1WorkflowAction')}</th><th>{t('f1WorkflowFrom')}</th><th>{t('f1WorkflowTo')}</th><th>{t('f1Actor')}</th><th>{t('f1ActionTime')}</th></tr></thead>
          <tbody>{transitions.map((event, index) => <tr key={index}>
            <td>{event.workflow!.action ?? event.kind}</td>
            <td>{app.workflowStates.find(({ code }) => code === event.workflow!.from)?.name ?? event.workflow!.from ?? '—'}</td>
            <td>{app.workflowStates.find(({ code }) => code === event.workflow!.to)?.name ?? event.workflow!.to ?? '—'}</td>
            <td>{event.actorLabel}</td>
            <td>{new Date(event.occurredAt).toLocaleString(undefined, { timeZone: session.profile.timeZone, hourCycle: memberHourCycle(session.profile.timeFormat) })}</td>
          </tr>)}</tbody></table>}
    </section>}
    <p className="muted">{t('f1PrintOmitsComments')}</p>
    {session.profile.sampleGuest && <p className="print-demo-footer">{t('f1PrintDemoFooter')}</p>}
  </section>;
}

// Same ceiling as the CSV export path (csv.ts: 10,000 rows), per the
// frozen brief: print everything the current filter selects, up to the
// export cap, and say so when truncated.
const listPrintCap = 10000;

export function ListPrint({ app, session, viewId, category, search, directory, back }: {
  app: App; session: Session; viewId?: string; category?: string;
  search?: { field: string; mode: string; query: string };
  directory?: SelectorOptions; back: () => void;
}) {
  const { t } = useLanguage();
  const [items, setItems] = useState<Item[]>();
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState('');
  const root = appPath(app.id) + '/records';
  const view = app.views.find(({ id }) => id === viewId);
  const columns = view?.columns.length
    ? view.columns.map(({ fieldId }) => app.fields.find((field) => field.fieldId === fieldId)!).filter(Boolean)
    : app.fields.filter(({ type }) => type !== 'layout');

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        if (search) {
          // W1-CODE-03: the search endpoint answers one window at a time
          // (server cap offset+limit <= 10000); traverse every window so
          // the printout holds all matches up to the cap, and derive the
          // truncation notice from the reported total, not the cap alone.
          const pageSize = 200;
          const collected: Item[] = [];
          let total = 0n;
          // The search endpoint answers 503 when its statement budget is
          // exceeded under load; a window fetch is idempotent, so retry
          // it a bounded number of times before giving up the printout.
          const fetchWindow = async (offset: number) => {
            let lastError: unknown;
            for (let attempt = 0; attempt < 3; attempt += 1) {
              try {
                return await api<{ items: Item[]; count: string }>(root + '/search?' + new URLSearchParams({
                  ...search, ...(viewId && { view: viewId }), ...(category && { category }),
                  limit: String(pageSize), offset: String(offset),
                }), session.token);
              } catch (error) { lastError = error; }
            }
            throw lastError;
          };
          for (let offset = 0; offset < listPrintCap; offset += pageSize) {
            const output = await fetchWindow(offset);
            total = BigInt(output.count);
            collected.push(...output.items);
            if (output.items.length < pageSize || BigInt(collected.length) >= total) break;
          }
          if (!cancelled) {
            setItems(collected.slice(0, listPrintCap));
            setTruncated(total > BigInt(Math.min(collected.length, listPrintCap)));
          }
          return;
        }
        const collected: Item[] = [];
        let after: string | undefined;
        let more = false;
        while (collected.length < listPrintCap) {
          const params = new URLSearchParams(viewId ? { view: viewId } : {});
          if (category) params.set('category', category);
          if (after) params.set('after', after);
          const result = await api<{ items: Item[]; nextCursor: string | null }>(root + '?' + params, session.token);
          collected.push(...result.items);
          if (!result.nextCursor) break;
          after = result.nextCursor;
          if (collected.length >= listPrintCap) more = true;
        }
        if (!cancelled) {
          setItems(collected.slice(0, listPrintCap));
          setTruncated(more);
        }
      } catch (reason) {
        if (!cancelled) setError(message(reason));
      }
    })();
    return () => { cancelled = true; };
  }, [app.id]);

  return <section className="print-page stack">
    <div className="inline no-print">
      <button onClick={back}>{t('f1BackToRecords')}</button>
      <button className="primary" onClick={() => window.print()}>{t('f1Print')}</button>
    </div>
    <header className="stack">
      <h1>{app.name}</h1>
      <p>{view ? t('f1PrintView', { name: view.name }) : t('viewAllRecords')}
        {search && t('r4PrintSearch', {
          field: app.fields.find(({ fieldId }) => fieldId === search.field)?.name ?? search.field,
          query: search.query,
        })}
        {items && t('r4PrintRecordCount', { count: items.length })}
        {truncated && t('r4PrintTruncated', { limit: listPrintCap })}</p>
      <p className="muted">{t('f1PrintDate', { date: new Date().toLocaleString(undefined, { timeZone: session.profile.timeZone, hourCycle: memberHourCycle(session.profile.timeFormat) }) })}</p>
    </header>
    {error && <p role="alert" className="error">{error}</p>}
    {!items && !error && <p role="status">{t('f1Loading')}</p>}
    {items && <table className="print-table">
      <thead><tr><th>{t('viewRecord')}</th>{columns.map((field) => <th key={field.fieldId}>{field.name}</th>)}</tr></thead>
      <tbody>{items.map((record) => <tr key={record.id}>
        <td>{record.recordNo}</td>
        {columns.map((field) => <td key={field.fieldId}>{field.table
          ? record.data[field.fieldId] ? t('f1RowCount', { count: record.data[field.fieldId] }) : '—'
          : record.data[field.fieldId]
            ? displayValue(field, record.data[field.fieldId], session.profile.timeZone, directory, session.profile.timeFormat)
            : field.lookup ? record.data[field.lookup.localKeyFieldId] ?? '—' : '—'}</td>)}
      </tr>)}</tbody>
    </table>}
    {session.profile.sampleGuest && <p className="print-demo-footer">{t('f1PrintDemoFooter')}</p>}
  </section>;
}
