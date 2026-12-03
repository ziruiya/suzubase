import { useEffect, useState, type FormEvent } from 'react';
import { api, message, type AppSummary, type Session } from './api';

interface SearchSegment { text: string; hit: boolean }
interface SearchSource {
  kind: 'field' | 'comment' | 'attachment';
  fieldId?: string;
  fieldName?: string;
  commentId?: string;
  fileId?: string;
  fileName?: string;
  segments: SearchSegment[];
}
interface SearchItem {
  recordId: string;
  recordNo: string;
  appId: string;
  appName: string;
  spaceId: string | null;
  title: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  sources: SearchSource[];
}
interface SearchResult {
  count: string;
  pageSize: number;
  indexReady: boolean;
  generation: number;
  nextCursor: string | null;
  items: SearchItem[];
}
interface SpaceOption { id: string; name: string }
interface DirectoryUsers { users: { id: string; email: string; name?: string }[] }

export function GlobalSearchPage({ session, initial, onOpen, back }: {
  session: Session;
  initial: { q: string; appId?: string };
  onOpen: (appId: string, recordId: string) => void;
  back: () => void;
}) {
  const token = session.token;
  const [q, setQ] = useState(initial.q);
  const [type, setType] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [creator, setCreator] = useState('');
  const [appId, setAppId] = useState(initial.appId ?? '');
  const [spaceId, setSpaceId] = useState('');
  const [sort, setSort] = useState<'relevance' | 'created'>('relevance');
  // Cursor stack: cursors[k] is the keyset cursor that loads page k+1
  // (null loads the first page). Previous = pop, Next = push nextCursor.
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [result, setResult] = useState<SearchResult>();
  const [apps, setApps] = useState<(AppSummary & { spaceId?: string | null })[]>([]);
  const [spaces, setSpaces] = useState<SpaceOption[]>([]);
  const [users, setUsers] = useState<{ id: string; email: string; name?: string }[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api<(AppSummary & { spaceId?: string | null })[]>('/apps', token).then(setApps).catch(() => undefined);
    void api<SpaceOption[]>('/spaces', token).then(setSpaces).catch(() => undefined);
    void api<DirectoryUsers>('/spaces/directory', token).then((data) => setUsers(data.users)).catch(() => undefined);
    if (initial.q) void run(initial.q, null, {
      type: '', from: '', to: '', creator: '', appId: initial.appId ?? '', spaceId: '', sort: 'relevance',
    }, [null]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function run(query: string, cursor: string | null, filters: {
    type: string; from: string; to: string; creator: string; appId: string; spaceId: string;
    sort: 'relevance' | 'created';
  }, stack: (string | null)[]) {
    if (!query.trim()) { setError('検索キーワードを入力してください。'); return; }
    setBusy(true); setError('');
    const params = new URLSearchParams({ q: query, sort: filters.sort });
    if (cursor) params.set('cursor', cursor);
    if (filters.type) params.set('type', filters.type);
    if (filters.from) params.set('from', filters.from);
    if (filters.to) params.set('to', filters.to);
    if (filters.creator) params.set('creator', filters.creator);
    if (filters.appId) params.set('appId', filters.appId);
    if (filters.spaceId) params.set('spaceId', filters.spaceId);
    try {
      const output = await api<SearchResult>('/search/global?' + params.toString(), token);
      setResult(output);
      setCursors(stack);
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(q, null, { type, from, to, creator, appId, spaceId, sort }, [null]);
  }

  function move(delta: number) {
    if (delta > 0 && result?.nextCursor) {
      void run(q, result.nextCursor, { type, from, to, creator, appId, spaceId, sort },
        [...cursors, result.nextCursor]);
    } else if (delta < 0 && cursors.length > 1) {
      const stack = cursors.slice(0, -1);
      void run(q, stack[stack.length - 1], { type, from, to, creator, appId, spaceId, sort }, stack);
    }
  }

  const total = result ? Number(result.count) : 0;
  const spaceName = (id: string | null) => id ? spaces.find((space) => space.id === id)?.name ?? '' : '';

  return <section className="panel stack">
    <div className="inline spread">
      <h2>全体検索</h2>
      <button type="button" onClick={back}>戻る</button>
    </div>
    <form className="stack" onSubmit={submit}>
      <div className="search-form">
        <label>キーワード<input type="search" value={q} onChange={(event) => setQ(event.target.value)}
          placeholder="すべてのアプリとコメントを検索" /></label>
        <button className="primary" type="submit" disabled={busy}>検索</button>
      </div>
      <div className="search-form">
        <label>種別<select value={type} onChange={(event) => setType(event.target.value)}>
          <option value="">レコードとコメント</option>
          <option value="record">レコードの項目のみ</option>
          <option value="comment">コメントのみ</option>
        </select></label>
        <label>開始<input type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
        <label>終了<input type="date" value={to} onChange={(event) => setTo(event.target.value)} /></label>
        <label>作成者<select value={creator} onChange={(event) => setCreator(event.target.value)}>
          <option value="">すべての作成者</option>
          {users.map((user) => <option key={user.id} value={user.id}>{user.name ?? user.email}</option>)}
        </select></label>
        <label>アプリ<select value={appId} onChange={(event) => setAppId(event.target.value)}>
          <option value="">すべてのアプリ</option>
          {apps.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
        </select></label>
        <label>スペース<select value={spaceId} onChange={(event) => setSpaceId(event.target.value)}>
          <option value="">すべてのスペース</option>
          <option value="none">スペースなし</option>
          {spaces.map((space) => <option key={space.id} value={space.id}>{space.name}</option>)}
        </select></label>
        <label>並び順<select value={sort} onChange={(event) => setSort(event.target.value as 'relevance' | 'created')}>
          <option value="relevance">関連度順</option>
          <option value="created">新しい順</option>
        </select></label>
      </div>
    </form>
    {error && <p role="alert">{error}</p>}
    {result && !result.indexReady && <p role="note">検索インデックスを作成中です。まもなく結果が表示されます。</p>}
    {result && result.indexReady && <>
      <p>検索結果 {total} 件</p>
      <div className="stack">
        {result.items.map((item) => <article key={item.recordId} className="search-result">
          <button type="button" className="search-result-open" onClick={() => onOpen(item.appId, item.recordId)}>
            <span className="search-result-app">{item.appName}
              {item.spaceId && spaceName(item.spaceId) ? ' · ' + spaceName(item.spaceId) : ''}</span>
            <span className="search-result-title">{item.title}</span>
          </button>
          {item.sources.map((source, index) => <p key={index} className="search-snippet">
            <span className="search-source">{source.kind === 'comment' ? 'コメント' : source.kind === 'attachment' ? (source.fileName || '添付ファイル') : source.fieldName}</span>{' '}
            {source.segments.map((segment, segmentIndex) => segment.hit
              ? <mark key={segmentIndex}>{segment.text}</mark>
              : <span key={segmentIndex}>{segment.text}</span>)}
          </p>)}
          <p className="search-meta">レコード #{item.recordNo} · 作成 {new Date(item.createdAt).toLocaleString('ja-JP', { timeZone: session.profile.timeZone })}
            {' '}· 更新 {new Date(item.updatedAt).toLocaleString('ja-JP', { timeZone: session.profile.timeZone })}</p>
        </article>)}
      </div>
      <div className="inline">
        <button type="button" disabled={busy || cursors.length <= 1} onClick={() => move(-1)}>前へ</button>
        <span>{cursors.length} ページ</span>
        <button type="button" disabled={busy || !result.nextCursor} onClick={() => move(1)}>次へ</button>
      </div>
    </>}
  </section>;
}
