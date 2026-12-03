import { useEffect, useRef, useState } from 'react';
import type { RecordResponse } from '@suzubase/shared-types';
import { api, appPath, json, message, type AppSummary, type Session } from './api';
import type { SelectorOptions } from './selector-options';

type State = { id: string; code: string; name: string; terminal: boolean; instructions?: string };
type Choice = { id: string; name: string; instructions?: string; target: State; reason: string | null };
type Member = { id: string; name: string; disabled: boolean };
type Runtime = {
  version: number; state: State; actions: Choice[]; canReassign: boolean; repairStates: State[]; attentionReason: string | null;
  assignees: Member[];
  countersign?: { instanceId: string; actionId: string; actionName: string; agreed: Member[]; pending: Member[] }[];
};
type WorkflowEvent = {
  eventId: string; kind: string; occurredAt: string; actor: string; action: string | null; from: string | null;
  to: string; reason: string | null;
};
type Task = { appId: string; appName: string; recordId: string; recordNo: string; state: string; stateName: string };
type TaskPage = { items: Task[]; next: string | null };

export function WorkflowDetail({ record, session, refresh }: { record: RecordResponse; session: Session; refresh: () => void }) {
  const [workflow, setWorkflow] = useState<Runtime>();
  const [choice, setChoice] = useState<Choice>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [directory, setDirectory] = useState<SelectorOptions>();
  const [assignees, setAssignees] = useState<string[]>();
  const [repairing, setRepairing] = useState(false);
  const [history, setHistory] = useState<WorkflowEvent[]>();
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
  useEffect(() => { if (choice) dialog.current?.showModal(); }, [choice]);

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
        setNotice(`合議の投票を記録しました（合意 ${result.countersign.agreed.length} 名、未回答 ${result.countersign.pending.length} 名）。全員の合意が揃うまでレコードは進みません。`);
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
  // When every action is blocked for the same reason, show it once above the
  // buttons instead of repeating it under each button.
  const sharedReason = workflow.actions.length > 1 && workflow.actions[0].reason
    && workflow.actions.every((action) => action.reason === workflow.actions[0].reason)
    ? workflow.actions[0].reason : null;
  return <section className="stack" aria-label="Workflow">
    <h2>{workflow.state.name}</h2>
    {workflow.state.instructions && <p style={{ whiteSpace: 'pre-wrap' }}>{workflow.state.instructions}</p>}
    {workflow.attentionReason && <p role="status" className="notice">{workflow.attentionReason}</p>}
    <p>担当者：{workflow.assignees.map(({ name, disabled }) => name + (disabled ? '（利用停止）' : '')).join('、') || 'なし'}</p>
    {notice && <p role="status" className="notice">{notice}</p>}
    {workflow.countersign?.map((instance) => <div className="notice stack" key={instance.instanceId}>
      <p><strong>合議中 · {instance.actionName}</strong></p>
      <p>合意 · {instance.agreed.map(({ name }) => name).join('、') || 'まだいません'}</p>
      <p>回答待ち · {instance.pending.map(({ name }) => name).join('、') || '—'}</p>
    </div>)}
    {error && !choice && <p role="alert">{error}</p>}
    {sharedReason && <p className="notice">{sharedReason}</p>}
    {workflow.actions.length > 0 && <div className="workflow-actions inline">
      {workflow.actions.map((action) => <div key={action.id} className="stack">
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
    }}>担当者を変更</button>}
    {assignees && <fieldset className="stack">
      <legend>レコード {record.recordNo} の担当者変更</legend>
      <label>担当者<select multiple value={assignees} onChange={(event) =>
        setAssignees(Array.from(event.target.selectedOptions, ({ value }) => value))}>
        {directory?.user.filter(({ disabled }) => !disabled).map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <div className="inline">
        <button type="button" disabled={busy || !assignees.length} onClick={() => void submit('/reassign', { userIds: assignees })}>担当者を保存</button>
        <button type="button" disabled={busy} onClick={() => setAssignees(undefined)}>キャンセル</button>
      </div>
    </fieldset>}
    {workflow.repairStates.length > 0 && !repairing && <button type="button" disabled={busy} onClick={() => {
      setError('');
      void api<SelectorOptions>(appPath(record.appId) + '/workflow/directory', token).then((options) => {
        setDirectory(options);
        setRepairing(true);
      }).catch((error) => setError(message(error)));
    }}>プロセスを修復</button>}
    {repairing && <form className="notice stack" onSubmit={(event) => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const users = values.getAll('assignees');
      void submit('/repair', { stateId: values.get('state'), reason: values.get('reason'),
        ...(users.length > 0 && { userIds: users }) });
    }}>
      <h3>レコード {record.recordNo} の修復</h3>
      <p>現在のステータス：{workflow.state.name}</p>
      <label>移動先のステータス<select name="state" required defaultValue="">
        <option value="">ステータスを選択</option>
        {workflow.repairStates.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>担当者（任意） <select name="assignees" multiple>
        {directory?.user.filter(({ disabled }) => !disabled).map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <p className="muted">担当者を空欄にすると、移動先ステータスのルールに従います。</p>
      <label>理由<textarea name="reason" required maxLength={2000} /></label>
      <div className="inline">
        <button type="submit" className="danger" disabled={busy}>修復の確認</button>
        <button type="button" disabled={busy} onClick={() => setRepairing(false)}>キャンセル</button>
      </div>
    </form>}
    <button type="button" aria-expanded={history !== undefined} onClick={() => {
      if (history) { setHistory(undefined); return; }
      void api<WorkflowEvent[]>(path + '/history', token).then(setHistory).catch((error) => setError(message(error)));
    }}>{history ? 'ワークフロー履歴を隠す' : 'ワークフロー履歴を表示'}</button>
    {history && <ol className="history" aria-label="Workflow history">{history.map((event) => <li key={event.eventId}>
      <strong>{event.kind === 'WORKFLOW_REPAIR' ? 'ワークフロー修復' : event.action ??
        (event.kind === 'workflow-reassigned' ? '担当者変更' : event.kind === 'workflow-pool' ? '管理者レビュー' : 'ワークフロー開始')}</strong> · {event.actor}
      <time>{new Date(event.occurredAt).toLocaleString(undefined, { timeZone: session.profile.timeZone })}</time>
      <div>{event.from ? event.from + ' → ' : ''}{event.to}</div>
      {event.reason && <p>{event.reason}</p>}
    </li>)}</ol>}
    {choice && <dialog className="workflow-confirm" aria-label="Confirm workflow action" ref={dialog} onCancel={(event) => {
      event.preventDefault();
      if (!busy) setChoice(undefined);
    }}>
      <div className="stack">
        <h2>{choice.name}</h2>
        {choice.instructions && <p style={{ whiteSpace: 'pre-wrap' }}>{choice.instructions}</p>}
        <p>レコード {record.recordNo} · {workflow.state.name} → {choice.target.name}</p>
        {error && <p role="alert">{error}</p>}
        <div className="inline">
          <button type="button" disabled={busy} onClick={() => setChoice(undefined)}>キャンセル</button>
          <button type="button" className="primary" disabled={busy} onClick={() =>
            void submit('/actions', { action_id: choice.id })}>{choice.name} を確定</button>
        </div>
      </div>
    </dialog>}
  </section>;
}

export function Tasks({ token, apps, appId, unassigned, open }: {
  token: string; apps?: AppSummary[]; appId?: string; unassigned?: boolean; open: (appId: string, recordId: string) => void;
}) {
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
  return <section className="stack" aria-label={unassigned ? '担当者がいないレコード' : '自分のタスク'}>
    <h2>{unassigned ? '担当者がいないレコード' : '自分のタスク'}</h2>
    <div className="inline">
      {apps && <label>アプリ<select value={filterApp} onChange={(event) => {
        setAfter(undefined);
        setFilterApp(event.target.value);
      }}><option value="">すべてのアプリ</option>{apps.map(({ id, name }) =>
        <option value={id} key={id}>{name}</option>)}</select></label>}
      <form className="inline" onSubmit={(event) => {
        event.preventDefault();
        setAfter(undefined);
        setState(String(new FormData(event.currentTarget).get('state')));
      }}>
        <label>ステータスコード<input name="state" pattern="[a-z][a-z0-9_\-]{0,63}" maxLength={64} /></label>
        <button type="submit">絞り込み</button>
      </form>
    </div>
    {error ? <p role="alert">{error}</p>  : !page ? <p role="status">読み込み中…</p> : <>
      {!page.items.length && <p>レコードはありません</p>}
      <ul className="plain stack">{page.items.map((item) => <li key={item.recordId}>
        <button type="button" onClick={() => open(item.appId, item.recordId)}>
          {appId ? '' : item.appName + ' · '}レコード {item.recordNo} · {item.stateName}
        </button>
      </li>)}</ul>
      {after && <button type="button" onClick={() => setAfter(undefined)}>最初のページ</button>}
      {page.next && <button type="button" onClick={() => setAfter(page.next!)}>次のページ</button>}
    </>}
  </section>;
}
