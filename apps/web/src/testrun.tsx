import { useEffect, useMemo, useState } from 'react';
import { isRecordInput, type FormLayout } from '@suzubase/shared-types';
import { api, appPath, json, message, type App, type Field, type Session } from './api';
import { RuntimeField } from './forms';
import { useLanguage } from './i18n';

// TRACK-T: preset-role test run (試してみる). The whole view talks only to
// /apps/:appId/testrun/* — shadow data that never lands in formal records,
// notifications or webhooks. Roles are simulated labels, never a real
// account sign-in.

type TestrunRole = 'submitter' | 'approver';

interface TestrunRecord {
  id: string; appId: string; data: Record<string, unknown>; status: string; createdByRole: string;
}
interface TestrunAction {
  id: string; recordId: string | null; kind: string; summary: Record<string, any>; executed: boolean;
  fidelity?: 'simulated' | 'potential' | 'indeterminate';
}
interface TestrunPayload {
  session: { id: string; appId: string; role: TestrunRole; status: string };
  records: TestrunRecord[];
  actions: TestrunAction[];
}

const STATUS_LABEL: Record<string, string> = {
  draft: '下書き（試し用）', submitted: '承認待ち（試し用）', approved: '承認済み（試し用）', completed: '完了（試し用）',
};
const KIND_LABEL: Record<string, string> = {
  create_record: '他のアプリに記録を追加', notify: '通知を送る', webhook: 'Webhookを呼ぶ',
  update_fields: '項目を更新', advance_workflow: 'フローを進める', workflow: 'フローの担当', other: 'その他の動作',
};
// R2 TRACK-B (B-M05): the three honesty states of a shadow result.
const FIDELITY_LABEL: Record<string, string> = {
  simulated: '実際のルールで模擬しました',
  potential: '潜在的な動作の表示のみ（未検証）',
  indeterminate: '判定できません（未検証）',
};
// R2 TRACK-B (B-M06): field types whose real runtime component can reach
// formal services (file upload, subtable editing, rich text, live related
// records) are never mounted in the test run; they render inert instead.
const ISOLATED_TYPES = new Set(['attachment', 'table', 'related', 'richText']);

export function TestrunView({ app, session, definitions, layout, onClose }: {
  app: App; session: Session; definitions: Field[]; layout: FormLayout; onClose: () => void;
}) {
  const { token } = session;
  const { language } = useLanguage();
  const path = appPath(app.id) + '/testrun';
  const [payload, setPayload] = useState<TestrunPayload>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [lookupRefs, setLookupRefs] = useState<Record<string, { id: string; label: string | null }[]>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const role: TestrunRole = payload?.session.role ?? 'submitter';

  const orderedFields = useMemo(() => {
    const byId = new Map(definitions.map((field) => [field.fieldId, field]));
    const ordered: Field[] = [];
    for (const row of layout ?? []) {
      for (const cell of row.cells ?? []) {
        const field = byId.get(cell.fieldId);
        if (field) { ordered.push(field); byId.delete(cell.fieldId); }
      }
    }
    return [...ordered, ...byId.values()];
  }, [definitions, layout]);

  const lookupCopyTargets = useMemo(
    () => new Set(definitions.flatMap(({ lookup }) => lookup?.copies.map(({ targetFieldId }) => targetFieldId) ?? [])),
    [definitions]);

  async function load(next?: TestrunPayload) {
    const data = next ?? await api(path + '/session', token, json('POST', { role: 'submitter' })) as TestrunPayload;
    setPayload(data);
    return data;
  }

  useEffect(() => {
    void (async () => {
      try {
        const data = await load();
        const refs: Record<string, { id: string; label: string | null }[]> = {};
        for (const field of definitions) {
          if (field.type !== 'lookup' || !field.lookup) continue;
          try {
            const result = await api(path + '/lookup-refs?fieldId=' + field.fieldId, token) as { items: { id: string; label: string | null }[] };
            refs[field.fieldId] = result.items;
          } catch { refs[field.fieldId] = []; }
        }
        setLookupRefs(refs);
        void data;
      } catch (err) { setError(message(err)); }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.id]);

  async function run(action: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('');
    try { await action(); } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }

  async function switchRole(next: TestrunRole) {
    await run(async () => {
      setPayload(await api(path + '/session/role', token, json('PUT', { role: next })) as TestrunPayload);
    });
  }

  async function submitRecord() {
    await run(async () => {
      await api(path + '/records', token, json('POST', { data: values }));
      setValues({});
      setPayload(await api(path + '/session', token) as TestrunPayload);
      setNotice('試し用の記録として保存しました（正式データには入っていません）');
    });
  }

  async function transition(record: TestrunRecord, to: string) {
    await run(async () => {
      await api(path + '/records/' + record.id + '/transition', token, json('POST', { to }));
      setPayload(await api(path + '/session', token) as TestrunPayload);
    });
  }

  const ownRecords = (payload?.records ?? []).filter((record) => record.appId === app.id);
  const pendingApproval = ownRecords.filter((record) => record.status === 'submitted');

  return <section className="stack" lang={language} aria-label="試してみる">
    <div role="note" style={{ background: '#1e40af', color: '#fff', padding: '10px 14px', borderRadius: 6, fontWeight: 600 }}>
      これは試し用です。ここで入れた内容は正式なデータに残りません。
    </div>
    <header className="inline spread">
      <h2>試してみる</h2>
      <button type="button" onClick={onClose}>設計に戻る</button>
    </header>
    <p>試し用の記録は公開しても正式データにはなりません。</p>
    <div className="inline" role="group" aria-label="試す役割">
      <button type="button" className={role === 'submitter' ? 'primary' : ''} disabled={busy || role === 'submitter'}
        onClick={() => void switchRole('submitter')}>普通填报者として試す</button>
      <button type="button" className={role === 'approver' ? 'primary' : ''} disabled={busy || role === 'approver'}
        onClick={() => void switchRole('approver')}>テスト承認者として試す</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}

    <form className="stack" onSubmit={(event) => { event.preventDefault(); void submitRecord(); }}>
      {orderedFields.filter((field) => field.type !== 'layout').map((field) => {
        if (field.type === 'lookup') {
          return <label key={field.fieldId} className="stack">
            <span>{field.name} <span style={{ color: '#1e40af' }}>正式データ（読み取り専用）</span></span>
            <select value={values[field.fieldId] ?? ''} disabled={busy}
              onChange={(event) => setValues((prev) => ({ ...prev, [field.fieldId]: event.target.value }))}>
              <option value="">選んでください</option>
              {(lookupRefs[field.fieldId] ?? []).map((item) => <option key={item.id} value={item.id}>{item.label ?? '（表示名は権限のため非表示）'}</option>)}
            </select>
            <small>正式データは見る・選ぶだけです。ここでは変えられません。選択は記録そのものを指します（同名でも区別できます）。</small>
          </label>;
        }
        if (ISOLATED_TYPES.has(field.type)) {
          return <div key={field.fieldId} className="stack" data-testid="testrun-isolated-field">
            <span>{field.name}</span>
            <output>試し用では操作できません（正式データに触れないため無効化しています）</output>
          </div>;
        }
        // R2 TRACK-B (B-M06): designer definitions carry no `editable`
        // flag (the draft endpoint returns raw field definitions), so
        // RuntimeField would render every input as a read-only <output>
        // and the test-run form could never be filled in. Compute the
        // flag exactly like the form canvas does; the value only ever
        // reaches shadow records, never formal data.
        return <RuntimeField key={field.fieldId} session={session} app={app}
          field={{ ...field, editable: isRecordInput(field.type) && !field.formula && !lookupCopyTargets.has(field.fieldId) }}
          value={values[field.fieldId] ?? ''} disabled={busy} onPending={() => undefined}
          onChange={(value) => setValues((prev) => ({ ...prev, [field.fieldId]: value }))} />;
      })}
      <button type="submit" className="primary" disabled={busy}>試し用の記録として保存する</button>
    </form>

    <h3>試し用の記録</h3>
    {role === 'approver' && <p>承認待ちは {pendingApproval.length} 件です（試し用スペースの中だけです）。</p>}
    <ul className="stack">
      {ownRecords.map((record) => <li key={record.id} className="inline spread">
        <span>{Object.values(record.data).map(String).join(' / ') || '（無題）'} — {STATUS_LABEL[record.status] ?? record.status}</span>
        {record.status === 'draft' && role === 'submitter' &&
          <button type="button" disabled={busy} onClick={() => void transition(record, 'submitted')}>提出する</button>}
        {record.status === 'submitted' && role === 'approver' &&
          <button type="button" disabled={busy} onClick={() => void transition(record, 'approved')}>承認する</button>}
        {record.status === 'approved' && role === 'approver' &&
          <button type="button" disabled={busy} onClick={() => void transition(record, 'completed')}>完了する</button>}
      </li>)}
      {!ownRecords.length && <li>まだ試し用の記録はありません。</li>}
    </ul>

    <h3>試し用で確認できた動作（模擬）</h3>
    <ul className="stack">
      {(payload?.actions ?? []).map((action) => <li key={action.id}>
        <strong>{KIND_LABEL[action.kind] ?? action.kind}</strong>
        <span data-fidelity={action.fidelity ?? action.summary.fidelity ?? 'potential'}> — {FIDELITY_LABEL[action.fidelity ?? action.summary.fidelity ?? 'potential']}</span>
        {action.kind === 'create_record' && <span> — 書く先のアプリ：{String(action.summary.targetAppId ?? '')}（試し用スペースの中でだけ作成しました）</span>}
        {action.kind === 'notify' && <span> — 宛先：{(action.summary.recipients ?? []).map((r: { name?: string }) => r.name ?? '').join('、')}
          ／件名：{String(action.summary.title ?? '')}／内容：{String(action.summary.body ?? '')}</span>}
        {action.kind === 'webhook' && <span> — 送信先：{String(action.summary.endpointUrl ?? '')}
          ／ペイロードの要約：{JSON.stringify(action.summary.payloadSummary ?? {})}</span>}
        {action.kind === 'workflow' && <span> — {String(action.summary.from ?? '')} → {String(action.summary.to ?? '')}（担当：{String(action.summary.assignee ?? '')}）</span>}
        <span style={{ color: '#b91c1c', fontWeight: 600 }}> 実際には送っていません／書いていません</span>
      </li>)}
      {!(payload?.actions ?? []).length && <li>まだ動作はありません。</li>}
    </ul>
  </section>;
}
