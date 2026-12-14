import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { api } from './api';
import { useLanguage } from './i18n';
import { WorkflowDiagram } from './workflow-diagram';

interface OverviewState { id: string; code: string; name: string; initial: boolean; terminal: boolean; count: number }
interface OverviewAction { id: string; name: string; fromStateId: string; toStateId: string; eventType: 'transitioned' | 'rejected' }
interface Overview { version: number; states: OverviewState[]; actions: OverviewAction[] }

export function WorkflowOverviewPanel({ base, token, refresh, statusFilter, setStatusFilter }: {
  base: string;
  token: string;
  refresh: number;
  statusFilter?: string;
  setStatusFilter: Dispatch<SetStateAction<string | undefined>>;
}) {
  const { t } = useLanguage();
  const [overview, setOverview] = useState<Overview>();
  useEffect(() => {
    const request = new AbortController();
    void api<Overview>(base + '/workflow/overview', token, { signal: request.signal })
      .then((result) => {
        if (request.signal.aborted) return;
        setOverview(result);
        setStatusFilter((code) => result.states.some((state) => state.code === code) ? code : undefined);
      })
      .catch(() => {
        if (request.signal.aborted) return;
        setOverview(undefined);
        setStatusFilter(undefined);
      });
    return () => request.abort();
  }, [base, token, refresh, setStatusFilter]);
  if (!overview) return null;
  const counts = new Map(overview.states.map((state) => [state.id, state.count]));
  const selected = overview.states.find(({ code }) => code === statusFilter);
  return <section className="workflow-overview stack" aria-label={t('xw10OverviewTitle')}>
    <div className="inline">
      <h2>{t('xw10OverviewTitle')}</h2>
      {selected && <button type="button" onClick={() => setStatusFilter(undefined)}>{t('f1ClearFilter')}</button>}
    </div>
    {overview.states.length === 0
      ? <p className="muted">{t('xw10OverviewEmpty')}</p>
      : <WorkflowDiagram states={overview.states} actions={overview.actions} label={t('xw10OverviewTitle')}
          counts={counts} selectedStateId={selected?.id} legend
          onStateClick={(state) => {
            const full = overview.states.find(({ id }) => id === state.id);
            if (full) setStatusFilter((code) => code === full.code ? undefined : full.code);
          }} />}
  </section>;
}
