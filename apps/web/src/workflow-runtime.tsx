import { useLanguage } from './i18n';
import { useEffect, useRef, useState } from 'react';
import type { RecordResponse } from '@suzubase/shared-types';
import { api, appPath, json, message, type AppSummary, type Session } from './api';
import type { SelectorOptions } from './selector-options';
import { WorkflowDiagram } from './workflow-diagram';

type State = { id: string; code: string; name: string; terminal: boolean; instructions?: string };
type Choice = {
  id: string; name: string; instructions?: string; target: State; reason: string | null;
  commentMode: 'optional' | 'required' | 'disabled'; buttonHidden: boolean;
};
type Member = { id: string; name: string; disabled: boolean };
type Runtime = {
  version: number; state: State; actions: Choice[]; canReassign: boolean; canManage: boolean; repairStates: State[]; attentionReason: string | null;
  assignees: Member[];
  countersign?: { instanceId: string; actionId: string; actionName: string; agreed: Member[]; pending: Member[] }[];
  graph: {
    version: number;
    states: (State & { initial: boolean })[];
    actions: { id: string; name: string; fromStateId: string; toStateId: string; eventType: 'transitioned' | 'rejected' }[];
  };
};
type WorkflowEvent = {
  eventId: string; kind: string; occurredAt: string; actor: string; action: string | null; from: string | null;
  to: string; reason: string | null;
  comment: { id: string; body: string | null; redacted: boolean } | null;
};
type ApprovalComment = {
  id: string; authorId: string; author: string; body: string | null; redacted: boolean;
  createdAt: string; actionName: string | null; eventId: string | null;
  correctionOf: string | null; correctionReason: string | null;
};
type Task = { appId: string; appName: string; recordId: string; recordNo: string; state: string; stateName: string };
type TaskPage = { items: Task[]; next: string | null };

export function WorkflowDetail({ record, session, refresh }: { record: RecordResponse; session: Session; refresh: () => void }) {
  const { t } = useLanguage();
  const [workflow, setWorkflow] = useState<Runtime>();
  const [choice, setChoice] = useState<Choice>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [directory, setDirectory] = useState<SelectorOptions>();
  const [assignees, setAssignees] = useState<string[]>();
  const [repairing, setRepairing] = useState(false);
  const [history, setHistory] = useState<WorkflowEvent[]>();
  const [comments, setComments] = useState<ApprovalComment[]>();
  const [commentDraft, setCommentDraft] = useState('');
  const [correcting, setCorrecting] = useState<string>();
  const [notice, setNotice] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const { token } = session;
  const path = appPath(record.appId) + '/records/' + record.id + '/workflow';

  useEffect(() => {
    const abort = new AbortController();
    void api<{ workflow: Runtime | null }>(path, token, { signal: abort.signal }).then(({ workflow }) => {
      if (!abort.signal.aborted) setWorkflow(workflow ?? undefined);
    }).catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    return () => abort.abort();
  }, [path, token, record.revision, reloadTick]);
  useEffect(() => {
    const abort = new AbortController();
    void api<ApprovalComment[]>(path + '/comments', token, { signal: abort.signal })
      .then((rows) => { if (!abort.signal.aborted) setComments(rows); })
      .catch(() => { /* the comments panel is auxiliary to the runtime panel */ });
    return () => abort.abort();
  }, [path, token, record.revision, reloadTick]);
  useEffect(() => { if (choice) { setCommentDraft(''); dialog.current?.showModal(); } }, [choice]);

  async function submit(suffix: string, data: Record<string, unknown>) {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const result = await api<{ countersign?: { status: string; agreed: string[]; pending: string[] } }>(
        path + suffix, token, json('POST', { revision: record.revision, ...data }));
      setChoice(undefined);
      setAssignees(undefined);
      setRepairing(false);
      if (result.countersign?.status === 'open') {
        // K6: this vote was recorded; the record advances only when every
        // frozen executor has agreed.
        setNotice(t('f1cCountersignVoteRecorded', {
          agreed: result.countersign.agreed.length,
          pending: result.countersign.pending.length,
        }));
        setReloadTick((value) => value + 1);
      } else {
        refresh();
      }
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }

  if (!workflow) return error ? <p role="alert">{error}</p> : null;
  // B2-F X-W9: actions whose button is hidden for this (action x
  // pre-execution state) pair are not rendered as buttons at all.
  const visibleActions = workflow.actions.filter((action) => !action.buttonHidden);
  // When every action is blocked for the same reason, show it once above the
  // buttons instead of repeating it under each button.
  const sharedReason = visibleActions.length > 1 && visibleActions[0].reason
    && visibleActions.every((action) => action.reason === visibleActions[0].reason)
    ? visibleActions[0].reason : null;
  return <section className="stack" aria-label={t('f1TabWorkflow')}>
    <h2>{workflow.state.name}</h2>
    {workflow.graph.states.length > 0 && <WorkflowDiagram
      states={workflow.graph.states} actions={workflow.graph.actions}
      currentStateId={workflow.state.id} label={t('f1cWorkflowDiagram')} />}
    {workflow.state.instructions && <p style={{ whiteSpace: 'pre-wrap' }}>{workflow.state.instructions}</p>}
    {workflow.attentionReason && <p role="status" className="notice">{workflow.attentionReason}</p>}
    <p>{t('f1AssigneeLabel')}{workflow.assignees.map(({ name, disabled }) => name + (disabled ? t('f1cInactive') : '')).join('、') || t('f1cNone')}</p>
    {notice && <p role="status" className="notice">{notice}</p>}
    {workflow.countersign?.map((instance) => <div className="notice stack" key={instance.instanceId}>
      <p><strong>{t('f1CountersignPending')} {instance.actionName}</strong></p>
      <p>{t('f1Agreed')} {instance.agreed.map(({ name }) => name).join('、') || t('f1cNoneYet')}</p>
      <p>{t('f1WaitingResponses')} {instance.pending.map(({ name }) => name).join('、') || '—'}</p>
    </div>)}
    {error && !choice && <p role="alert">{error}</p>}
    {sharedReason && <p className="notice">{sharedReason}</p>}
    {visibleActions.length > 0 && <div className="workflow-actions inline">
      {visibleActions.map((action) => <div key={action.id} className="stack">
        <button className="primary" type="button" disabled={!!action.reason || busy} onClick={() => {
          setError('');
          setChoice(action);
        }}>{action.name}</button>
        {action.reason && action.reason !== sharedReason && <small>{action.reason}</small>}
      </div>)}
    </div>}
    {workflow.canReassign && assignees === undefined && <button type="button" disabled={busy} onClick={() => {
      setError('');
      void api<SelectorOptions>(appPath(record.appId) + '/workflow/directory', token).then((options) => {
        setDirectory(options);
        setAssignees(workflow.assignees.filter(({ disabled }) => !disabled).map(({ id }) => id));
      }).catch((error) => setError(message(error)));
    }}>{t('f1ChangeAssignee')}</button>}
    {assignees && <fieldset className="stack">
      <legend>{t('f1cReassignRecordTitle', { recordNo: record.recordNo })}</legend>
      <label>{t('f1Assignees')}<select multiple value={assignees} onChange={(event) =>
        setAssignees(Array.from(event.target.selectedOptions, ({ value }) => value))}>
        {directory?.user.filter(({ disabled }) => !disabled).map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <div className="inline">
        <button type="button" disabled={busy || !assignees.length} onClick={() => void submit('/reassign', { userIds: assignees })}>{t('f1SaveAssignees')}</button>
        <button type="button" disabled={busy} onClick={() => setAssignees(undefined)}>{t('f1Cancel')}</button>
      </div>
    </fieldset>}
    {workflow.repairStates.length > 0 && !repairing && <button type="button" disabled={busy} onClick={() => {
      setError('');
      void api<SelectorOptions>(appPath(record.appId) + '/workflow/directory', token).then((options) => {
        setDirectory(options);
        setRepairing(true);
      }).catch((error) => setError(message(error)));
    }}>{t('f1RepairWorkflow')}</button>}
    {repairing && <form className="notice stack" onSubmit={(event) => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const users = values.getAll('assignees');
      void submit('/repair', { stateId: values.get('state'), reason: values.get('reason'),
        ...(users.length > 0 && { userIds: users }) });
    }}>
      <h3>{t('f1cRepairRecordTitle', { recordNo: record.recordNo })}</h3>
      <p>{t('f1CurrentStateColon')}{workflow.state.name}</p>
      <label>{t('f1TargetState')}<select name="state" required defaultValue="">
        <option value="">{t('f1ChooseState')}</option>
        {workflow.repairStates.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>{t('f1OptionalAssignee')} <select name="assignees" multiple>
        {directory?.user.filter(({ disabled }) => !disabled).map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <p className="muted">{t('f1RepairAssigneesHelp')}</p>
      <label>{t('f1Reason')}<textarea name="reason" required maxLength={2000} /></label>
      <div className="inline">
        <button type="submit" className="danger" disabled={busy}>{t('f1ConfirmRepair')}</button>
        <button type="button" disabled={busy} onClick={() => setRepairing(false)}>{t('f1Cancel')}</button>
      </div>
    </form>}
    <button type="button" aria-expanded={history !== undefined} onClick={() => {
      if (history) { setHistory(undefined); return; }
      void api<WorkflowEvent[]>(path + '/history', token).then(setHistory).catch((error) => setError(message(error)));
    }}>{history ? t('f1cHideWorkflowHistory') : t('f1cShowWorkflowHistory')}</button>
    {history && <ol className="history" aria-label={t('f1WorkflowHistory')}>{history.map((event) => <li key={event.eventId}>
      <strong>{event.kind === 'WORKFLOW_REPAIR' ? t('f1cHistoryRepair') : event.action ??
        (event.kind === 'workflow-reassigned' ? t('f1cHistoryReassign') : event.kind === 'workflow-pool' ? t('f1cHistoryPool') : t('f1cHistoryStart'))}</strong> · {event.actor}
      <time>{new Date(event.occurredAt).toLocaleString(undefined, { timeZone: session.profile.timeZone })}</time>
      <div>{event.from ? event.from + ' → ' : ''}{event.to}</div>
      {event.reason && <p>{event.reason}</p>}
      {event.comment && <p className="workflow-comment">{event.comment.redacted ? t('f1cCommentRedacted') : event.comment.body}</p>}
    </li>)}</ol>}
    {!!comments?.length && <div className="stack">
      <h3>{t('f1cApprovalComments')}</h3>
      <ol className="history" aria-label={t('f1cApprovalComments')}>{comments.map((comment) => <li key={comment.id}>
        <strong>{comment.actionName ?? t('f1cApprovalComment')}</strong> · {comment.author}
        <time>{new Date(comment.createdAt).toLocaleString(undefined, { timeZone: session.profile.timeZone })}</time>
        {comment.correctionOf && <div className="muted">{t('f1cCorrectionOf')}</div>}
        <p className="workflow-comment">{comment.redacted ? t('f1cCommentRedacted') : comment.body}</p>
        {comment.correctionReason && <p className="muted">{t('f1cCorrectionReason')}：{comment.correctionReason}</p>}
        {!comment.redacted && (comment.authorId === session.profile.userId || workflow.canManage) && correcting !== comment.id &&
          <button type="button" disabled={busy} onClick={() => setCorrecting(comment.id)}>{t('f1cCorrectComment')}</button>}
        {!comment.redacted && workflow.canManage &&
          <button type="button" disabled={busy} onClick={() => {
            const reason = window.prompt(t('f1cRedactReasonPrompt'));
            if (!reason?.trim()) return;
            setBusy(true);
            void api(path + '/comments/' + comment.id + '/redact', token, json('POST', { reason: reason.trim() }))
              .then(() => setReloadTick((value) => value + 1))
              .catch((error) => setError(message(error)))
              .finally(() => setBusy(false));
          }}>{t('f1cRedactComment')}</button>}
        {correcting === comment.id && <form className="stack" onSubmit={(event) => {
          event.preventDefault();
          const values = new FormData(event.currentTarget);
          const body = String(values.get('body') ?? '').trim();
          const reason = String(values.get('reason') ?? '').trim();
          if (!body || !reason) return;
          setBusy(true);
          void api(path + '/comments/' + comment.id + '/corrections', token, json('POST', { body, reason }))
            .then(() => { setCorrecting(undefined); setReloadTick((value) => value + 1); })
            .catch((error) => setError(message(error)))
            .finally(() => setBusy(false));
        }}>
          <label>{t('f1cCorrectionBody')}<textarea name="body" required maxLength={2000} /></label>
          <label>{t('f1cCorrectionReason')}<textarea name="reason" required maxLength={2000} /></label>
          <div className="inline">
            <button type="submit" disabled={busy}>{t('f1cAppendCorrection')}</button>
            <button type="button" disabled={busy} onClick={() => setCorrecting(undefined)}>{t('f1Cancel')}</button>
          </div>
        </form>}
      </li>)}</ol>
    </div>}
    {choice && <dialog className="workflow-confirm" aria-label={t('f1ConfirmWorkflowAction')} ref={dialog} onCancel={(event) => {
      event.preventDefault();
      if (!busy) setChoice(undefined);
    }}>
      <div className="stack">
        <h2>{choice.name}</h2>
        {choice.instructions && <p style={{ whiteSpace: 'pre-wrap' }}>{choice.instructions}</p>}
        <p>{t('f1cConfirmRecordTransition', { recordNo: record.recordNo, from: workflow.state.name, to: choice.target.name })}</p>
        {choice.commentMode !== 'disabled' && <label>{t('f1cApprovalComment')}
          {choice.commentMode === 'required' && <span aria-hidden="true"> *</span>}
          <textarea value={commentDraft} maxLength={2000} required={choice.commentMode === 'required'}
            onChange={(event) => setCommentDraft(event.target.value)} /></label>}
        {error && <p role="alert">{error}</p>}
        <div className="inline">
          <button type="button" disabled={busy} onClick={() => setChoice(undefined)}>{t('f1Cancel')}</button>
          <button type="button" className="primary" disabled={busy || (choice.commentMode === 'required' && !commentDraft.trim())} onClick={() =>
            void submit('/actions', { action_id: choice.id, ...(commentDraft.trim() && { comment: commentDraft.trim() }) })}>{t('f1cConfirmAction', { action: choice.name })}</button>
        </div>
      </div>
    </dialog>}
  </section>;
}

export function Tasks({ token, apps, appId, unassigned, open }: {
  token: string; apps?: AppSummary[]; appId?: string; unassigned?: boolean; open: (appId: string, recordId: string) => void;
}) {
  const { t } = useLanguage();
  const [filterApp, setFilterApp] = useState('');
  const [state, setState] = useState('');
  const [after, setAfter] = useState<string>();
  const [page, setPage] = useState<TaskPage>();
  const [error, setError] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    const params = new URLSearchParams();
    if (filterApp || appId) params.set('appId', filterApp || appId!);
    if (state) params.set('state', state);
    if (after) params.set('after', after);
    const route = unassigned ? 'unassigned' : 'tasks';
    setError('');
    setPage(undefined);
    void api<TaskPage>('/workflow/' + route + '?' + params, token, { signal: abort.signal })
      .then((result) => { if (!abort.signal.aborted) setPage(result); })
      .catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    return () => abort.abort();
  }, [token, appId, unassigned, filterApp, state, after]);
  return <section className="stack" aria-label={unassigned ? t('f1UnassignedRecords') : t('f1MyTasks')}>
    <h2>{unassigned ? t('f1UnassignedRecords') : t('f1MyTasks')}</h2>
    <div className="inline">
      {apps && <label>{t('f1Application')}<select value={filterApp} onChange={(event) => {
        setAfter(undefined);
        setFilterApp(event.target.value);
      }}><option value="">{t('f1AllApps')}</option>{apps.map(({ id, name }) =>
        <option value={id} key={id}>{name}</option>)}</select></label>}
      <form className="inline" onSubmit={(event) => {
        event.preventDefault();
        setAfter(undefined);
        setState(String(new FormData(event.currentTarget).get('state')));
      }}>
        <label>{t('f1StateIdentifier')}<input name="state" pattern="[a-z][a-z0-9_\-]{0,63}" maxLength={64} /></label>
        <button type="submit">{t('viewFilters')}</button>
      </form>
    </div>
    {error ? <p role="alert">{error}</p>  : !page ? <p role="status">{t('f1Loading')}</p> : <>
      {!page.items.length && <p>{t('f1NoRecords')}</p>}
      <ul className="plain stack">{page.items.map((item) => <li key={item.recordId}>
        <button type="button" onClick={() => open(item.appId, item.recordId)}>
          {appId ? '' : item.appName + ' · '}{t('viewRecord')} {item.recordNo} · {item.stateName}
        </button>
      </li>)}</ul>
      {after && <button type="button" onClick={() => setAfter(undefined)}>{t('f1FirstPage')}</button>}
      {page.next && <button type="button" onClick={() => setAfter(page.next!)}>{t('f1NextPage')}</button>}
    </>}
  </section>;
}
