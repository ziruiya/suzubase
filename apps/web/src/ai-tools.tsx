// BATCH3-B: the AI tools panel — the user-facing surface of the seven
// 3-B features. App-scoped sections (C7 incremental structure proposals,
// X-AI5 settings review, X-AI1 record Q&A, X-AI2 next-action analysis,
// X-AI4 process proposals) live on the app screen; the app finder
// (N1-12) is tenant-wide; the thread summary box (X-AI3) is exported
// separately and mounted on the space topic view. Proposals render
// through the shared ProposalItems component; adoption lands drafts
// only, via the framework decide endpoint (for process proposals the
// panel first calls prepare-decision with exactly the checked items).
import { useEffect, useState } from 'react';
import { api, json, message, type AppSummary, type Session } from './api';
import { useLanguage } from './i18n';
import { ProposalItems, type ProposalItemView } from './proposal-items';

interface Proposal {
  id: string; kind: string; feature: string; targetAppId: string; title: string;
  status: string; items: ProposalItemView[]; landingNote: string | null;
}
interface ReviewItem {
  source: 'rule-engine' | 'ai'; dimension: string;
  kind: string; title: string; detail: string;
}
interface ReviewRun {
  id: string; items: ReviewItem[];
  stats: { ruleItems: number; aiItemsKept: number; droppedAssertions: number; misreportRate: number };
}
interface AnalysisAction {
  id: string; title: string; rationale: string;
  ruleConfig: Record<string, unknown> | null;
  draftedRuleId: string | null; draftedKind: string | null;
}
interface AnalysisRun {
  id: string; sampleCount: number; report: string; actions: AnalysisAction[];
  aggregates: Record<string, unknown>;
}

function useBusy() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(true); setError('');
    try { return await fn(); }
    catch (e) { setError(message(e)); return undefined; }
    finally { setBusy(false); }
  }
  return { busy, error, run };
}

function ProposalBox({ session, proposal, isProcess, onDecided }: {
  session: Session; proposal: Proposal; isProcess: boolean;
  onDecided: (proposal: Proposal) => void;
}) {
  const { t } = useLanguage();
  const { token } = session;
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const { busy, error, run } = useBusy();
  const [note, setNote] = useState('');
  function toggle(id: string, checked: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id); else next.delete(id);
      return next;
    });
  }
  async function decide() {
    const value = await run(async () => {
      let current = proposal;
      if (isProcess) {
        // Land exactly the checked add items: rewrite the graph item
        // from the checked subset, then adopt the graph item itself.
        const addIds = [...selected].filter((id) => id !== 'graph');
        if (addIds.length) {
          const prepared = await api<{ proposal: Proposal }>(
            '/tenant/ai/features/process-settings/proposals/' + proposal.id + '/prepare-decision',
            token, json('POST', { adoptItemIds: addIds }));
          current = prepared.proposal;
        }
        const adopted = await api<{ proposal: Proposal }>(
          '/tenant/ai/proposals/' + proposal.id + '/decide', token,
          json('POST', { adoptItemIds: ['graph'] }));
        return adopted.proposal;
      }
      const adopted = await api<{ proposal: Proposal }>(
        '/tenant/ai/proposals/' + proposal.id + '/decide', token,
        json('POST', { adoptItemIds: [...selected] }));
      return adopted.proposal;
    });
    if (value) {
      setNote(t('b3bLandedDraft'));
      onDecided(value);
    }
  }
  return (
    <div className="panel stack">
      <strong>{proposal.title}</strong>
      <ProposalItems items={proposal.items} selected={selected} onToggle={toggle} />
      {proposal.status === 'draft' && (
        <div>
          <button type="button" className="primary" disabled={busy || selected.size === 0}
            onClick={() => void decide()}>{t('b3bAdopt')}</button>
        </div>
      )}
      {proposal.landingNote && <p className="muted">{proposal.landingNote}</p>}
      {note && <p role="status">{note}</p>}
      {error && <p role="alert" className="error">{error}</p>}
    </div>
  );
}

export function AiToolsPanel({ session, app }: { session: Session; app: AppSummary }) {
  const { t } = useLanguage();
  const { token } = session;
  const [apps, setApps] = useState<AppSummary[]>([app]);
  useEffect(() => {
    void api<AppSummary[]>('/apps', token).then((rows) => {
      if (rows.length) setApps(rows);
    }).catch(() => undefined);
  }, [token]);

  // ---- finder (N1-12)
  const finder = useBusy();
  const [finderQuery, setFinderQuery] = useState('');
  const [finderResult, setFinderResult] = useState<{
    results: { appId: string; name: string; reason: string }[];
    suggestions: string[]; candidateCount: number; note?: string;
  } | null>(null);
  // ---- record search (X-AI1)
  const search = useBusy();
  const [question, setQuestion] = useState('');
  const [searchApps, setSearchApps] = useState<Set<string>>(new Set([app.id]));
  const [answer, setAnswer] = useState<{
    noEvidence: boolean; answer: string | null;
    citations: { appId: string; recordId: string; appName?: string; recordNo?: string | null; title?: string }[];
    reason?: string;
  } | null>(null);
  // ---- C7
  const c7 = useBusy();
  const [instruction, setInstruction] = useState('');
  const [c7Proposal, setC7Proposal] = useState<Proposal | null>(null);
  const [c7Rejected, setC7Rejected] = useState<{ code: string; reason: string }[]>([]);
  // ---- X-AI5
  const review = useBusy();
  const [reviewRun, setReviewRun] = useState<ReviewRun | null>(null);
  // ---- X-AI2
  const analysis = useBusy();
  const [analysisRun, setAnalysisRun] = useState<AnalysisRun | null>(null);
  const [sampleNote, setSampleNote] = useState('');
  // ---- X-AI4
  const proc = useBusy();
  const [description, setDescription] = useState('');
  const [procProposal, setProcProposal] = useState<Proposal | null>(null);
  const [clarifications, setClarifications] = useState<string[]>([]);

  async function draftAction(action: AnalysisAction, kind: 'automation' | 'reminder') {
    if (!analysisRun) return;
    const value = await analysis.run(() => api<{ ruleId: string }>(
      '/tenant/ai/features/record-analysis/runs/' + analysisRun.id + '/actions/' + action.id + '/draft',
      token, json('POST', { kind })));
    if (value) {
      setAnalysisRun({
        ...analysisRun,
        actions: analysisRun.actions.map((a) => a.id === action.id
          ? { ...a, draftedRuleId: value.ruleId, draftedKind: kind } : a),
      });
    }
  }

  return (
    <div className="stack">
      <h2>{t('b3bTitle')}</h2>

      <section className="panel stack">
        <h3>{t('b3bFinder')}</h3>
        <label>{t('b3bFinderQuery')} <input value={finderQuery}
          onChange={(e) => setFinderQuery(e.target.value)} /></label>
        <div><button type="button" className="primary" disabled={finder.busy || !finderQuery.trim()}
          onClick={() => void finder.run(async () => {
            const value = await api<typeof finderResult>(
              '/tenant/ai/features/app-finder/find', token, json('POST', { query: finderQuery }));
            setFinderResult(value);
          })}>{t('b3bRun')}</button></div>
        {finder.error && <p role="alert" className="error">{finder.error}</p>}
        {finderResult && (finderResult.results.length ? (
          <ul className="stack">
            {finderResult.results.map((r) => (
              <li key={r.appId}><strong>{r.name}</strong><p>{r.reason}</p></li>
            ))}
          </ul>
        ) : <p>{t('b3bFinderNone')}</p>)}
        {finderResult && finderResult.suggestions.length > 0 && (
          <p className="muted">{finderResult.suggestions.join(' / ')}</p>
        )}
      </section>

      <section className="panel stack">
        <h3>{t('b3bRecordSearch')}</h3>
        <fieldset><legend>{t('b3bTargetApps')}</legend>
          {apps.map((candidate) => (
            <label key={candidate.id} className="option">
              <input type="checkbox" checked={searchApps.has(candidate.id)}
                onChange={(e) => setSearchApps((prev) => {
                  const next = new Set(prev);
                  if (e.target.checked) next.add(candidate.id); else next.delete(candidate.id);
                  return next;
                })} /> {candidate.name}
            </label>
          ))}
        </fieldset>
        <label>{t('b3bQuestion')} <input value={question}
          onChange={(e) => setQuestion(e.target.value)} /></label>
        <div><button type="button" className="primary"
          disabled={search.busy || !question.trim() || searchApps.size === 0}
          onClick={() => void search.run(async () => {
            const value = await api<typeof answer>(
              '/tenant/ai/features/record-search/ask', token,
              json('POST', { appIds: [...searchApps], question }));
            setAnswer(value);
          })}>{t('b3bRun')}</button></div>
        {search.error && <p role="alert" className="error">{search.error}</p>}
        {answer && (answer.noEvidence
          ? <p>{t('b3bNoEvidence')}</p>
          : <>
            <p>{answer.answer}</p>
            <ul>
              {answer.citations.map((c) => (
                <li key={c.recordId}>{c.appName} #{c.recordNo ?? ''} {c.title}</li>
              ))}
            </ul>
          </>)}
      </section>

      <section className="panel stack">
        <h3>{t('b3bStructure')}</h3>
        <label>{t('b3bInstruction')} <textarea value={instruction} rows={3}
          onChange={(e) => setInstruction(e.target.value)} /></label>
        <div><button type="button" className="primary" disabled={c7.busy || !instruction.trim()}
          onClick={() => void c7.run(async () => {
            const value = await api<{ proposal: Proposal; rejected: { code: string; reason: string }[] }>(
              '/tenant/ai/features/app-creation/propose', token,
              json('POST', { appId: app.id, instruction }));
            setC7Proposal(value.proposal);
            setC7Rejected(value.rejected);
          })}>{t('b3bPropose')}</button></div>
        {c7.error && <p role="alert" className="error">{c7.error}</p>}
        {c7Rejected.length > 0 && (
          <p className="muted">{t('b3bRejected')}: {c7Rejected.map((r) => `${r.code} (${r.reason})`).join(', ')}</p>
        )}
        {c7Proposal && <ProposalBox session={session} proposal={c7Proposal} isProcess={false}
          onDecided={setC7Proposal} />}
      </section>

      <section className="panel stack">
        <h3>{t('b3bReview')}</h3>
        <div><button type="button" className="primary" disabled={review.busy}
          onClick={() => void review.run(async () => {
            const value = await api<{ run: ReviewRun }>(
              '/tenant/ai/features/app-review/run', token, json('POST', { appId: app.id }));
            setReviewRun(value.run);
          })}>{t('b3bRun')}</button></div>
        {review.error && <p role="alert" className="error">{review.error}</p>}
        {reviewRun && <>
          <p className="muted">
            {t('b3bReviewStats')}: {reviewRun.stats.ruleItems} / {reviewRun.stats.aiItemsKept} / {reviewRun.stats.droppedAssertions}
          </p>
          <ul className="stack">
            {reviewRun.items.map((item, index) => (
              <li key={index}>
                <strong>{item.source === 'rule-engine' ? t('b3bRuleEngine') : 'AI'}</strong>
                {' '}{item.title}
                {item.kind === 'confirm' && <span> — {t('b3bConfirm')}</span>}
                <p>{item.detail}</p>
              </li>
            ))}
          </ul>
        </>}
      </section>

      <section className="panel stack">
        <h3>{t('b3bAnalysis')}</h3>
        <div><button type="button" className="primary" disabled={analysis.busy}
          onClick={() => void analysis.run(async () => {
            const value = await api<{ sampleInsufficient: boolean; sampleCount: number; run: AnalysisRun | null }>(
              '/tenant/ai/features/record-analysis/analyze', token, json('POST', { appId: app.id }));
            if (value.sampleInsufficient || !value.run) {
              setSampleNote(`${t('b3bSampleInsufficient')}: ${value.sampleCount}`);
              setAnalysisRun(null);
            } else {
              setSampleNote('');
              setAnalysisRun(value.run);
            }
          })}>{t('b3bRun')}</button></div>
        {analysis.error && <p role="alert" className="error">{analysis.error}</p>}
        {sampleNote && <p>{sampleNote}</p>}
        {analysisRun && <>
          <p>{analysisRun.report}</p>
          <ul className="stack">
            {analysisRun.actions.map((action) => (
              <li key={action.id}>
                <strong>{action.title}</strong><p>{action.rationale}</p>
                {action.ruleConfig && !action.draftedRuleId && (
                  <>
                    <button type="button" disabled={analysis.busy}
                      onClick={() => void draftAction(action, 'automation')}>{t('b3bDraftRule')}</button>
                    <button type="button" disabled={analysis.busy}
                      onClick={() => void draftAction(action, 'reminder')}>{t('b3bDraftReminder')}</button>
                  </>
                )}
                {action.draftedRuleId && <p className="muted">{t('b3bDrafted')}</p>}
              </li>
            ))}
          </ul>
        </>}
      </section>

      <section className="panel stack">
        <h3>{t('b3bProcess')}</h3>
        <label>{t('b3bDescription')} <textarea value={description} rows={3}
          onChange={(e) => setDescription(e.target.value)} /></label>
        <div><button type="button" className="primary" disabled={proc.busy || !description.trim()}
          onClick={() => void proc.run(async () => {
            setClarifications([]);
            try {
              const value = await api<{ proposal: Proposal }>(
                '/tenant/ai/features/process-settings/propose', token,
                json('POST', { appId: app.id, description }));
              setProcProposal(value.proposal);
            } catch (e) {
              const text = message(e);
              setClarifications([text]);
              throw e;
            }
          })}>{t('b3bPropose')}</button></div>
        {clarifications.length > 0 && (
          <div role="alert"><p>{t('b3bClarify')}</p>
            <ul>{clarifications.map((c, i) => <li key={i}>{c}</li>)}</ul></div>
        )}
        {procProposal && <ProposalBox session={session} proposal={procProposal} isProcess
          onDecided={setProcProposal} />}
      </section>
    </div>
  );
}

// X-AI3: mounted on the space topic view. Shows the current summary and
// its stale state; regeneration is an explicit button press.
export function ThreadSummaryBox({ session, spaceId, topicId }: {
  session: Session; spaceId: string; topicId: string;
}) {
  const { t } = useLanguage();
  const { token } = session;
  const { busy, error, run } = useBusy();
  const [view, setView] = useState<{
    summary: string | null; stale: boolean; postCount?: number;
  } | null>(null);
  useEffect(() => {
    void api<{ summary: string | null; stale: boolean; postCount: number }>(
      '/tenant/ai/features/thread-summary?spaceId=' + spaceId + '&topicId=' + topicId, token,
    ).then(setView).catch(() => undefined);
  }, [token, spaceId, topicId]);
  return (
    <section className="panel stack">
      <h3>{t('b3bThreadSummary')}</h3>
      {view?.summary
        ? <>
          <p>{view.summary}</p>
          {view.stale && <p className="muted">{t('b3bStale')}</p>}
        </>
        : <p className="muted">{t('b3bNoSummary')}</p>}
      <div><button type="button" disabled={busy}
        onClick={() => void run(async () => {
          const value = await api<{ summary: string | null; stale: boolean; postCount: number }>(
            '/tenant/ai/features/thread-summary/summarize', token,
            json('POST', { spaceId, topicId }));
          setView(value);
        })}>{t('b3bSummarize')}</button></div>
      <p className="muted">{t('spSummaryNote')}</p>
      {error && <p role="alert" className="error">{error}</p>}
    </section>
  );
}
