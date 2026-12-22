import { useLanguage } from './i18n';
import { useEffect, useState } from 'react';
import { api, json, memberHourCycle, message, type Session } from './api';

interface RecycledRecord {
  id: string;
  recordNo: string;
  revision: number;
  deletedAt: string;
}

export function RecycleBin({ path, session, back }: { path: string; session: Session; back: () => void }) {
  const { t } = useLanguage();
  const [items, setItems] = useState<RecycledRecord[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string>();
  const [purgeConfirm, setPurgeConfirm] = useState<string>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(true);
  async function load(after?: string) {
    const result = await api<{ items: RecycledRecord[]; nextCursor: string | null }>(
      path + '/recycle' + (after ? '?after=' + after : ''), session.token,
    );
    setItems((current) => after ? [...current, ...result.items] : result.items);
    setCursor(result.nextCursor);
  }
  async function run(operation: () => Promise<void>) {
    setBusy(true); setError('');
    try { await operation(); } catch (error) { setError(message(error)); } finally { setBusy(false); }
  }
  useEffect(() => { void run(load); }, [path]);
  return <section className="panel stack">
    <div className="inline spread"><h2>{t('f1Trash')}</h2><button onClick={back}>{t('f1BackToRecords')}</button></div>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!busy && !items.length && <p>{t('f1EmptyTrash')}</p>}
    <ul className="plain stack">{items.map((item) => <li className="inline" key={item.id}>
      <strong>{t('f1RecordNumber', { number: item.recordNo })}</strong>
      <time>{new Date(item.deletedAt).toLocaleString(undefined, { timeZone: session.profile.timeZone, hourCycle: memberHourCycle(session.profile.timeFormat) })}</time>
      {confirm === item.id ? <>
        <button disabled={busy} onClick={() => void run(async () => {
          await api(path + '/' + item.id + '/restore', session.token, json('POST', { revision: item.revision }));
          setNotice(t('f1DeletedRestored', { number: item.recordNo }));
          setConfirm(undefined);
          await load();
        })}>{t('f1ConfirmDeletedRestore', { number: item.recordNo })}</button><button onClick={() => setConfirm(undefined)}>{t('f1Cancel')}</button>
      </> : purgeConfirm === item.id ? <>
        <span>{t('f1ConfirmPurgeRecord', { number: item.recordNo })}</span>
        <button className="danger" disabled={busy} onClick={() => void run(async () => {
          await api(path + '/' + item.id + '/permanent', session.token, json('DELETE', { revision: item.revision }));
          setNotice(t('f1RecordPurged', { number: item.recordNo }));
          setPurgeConfirm(undefined);
          await load();
        })}>{t('f1PurgeRecordSubmit')}</button><button onClick={() => setPurgeConfirm(undefined)}>{t('f1Cancel')}</button>
      </> : <>
        <button onClick={() => setConfirm(item.id)}>{t('f1RestoreDeleted', { number: item.recordNo })}</button>
        <button className="danger" onClick={() => setPurgeConfirm(item.id)}>{t('f1DeletePermanently')}</button>
      </>}
    </li>)}</ul>
    {cursor && <button disabled={busy} onClick={() => void run(() => load(cursor))}>{t('f1MoreDeletedRecords')}</button>}
  </section>;
}
