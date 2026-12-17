import { useLanguage } from './i18n';
import { useEffect, useState, type FormEvent } from 'react';
import { api, memberHourCycle, message, type AppSummary, type Session } from './api';
import { EmptyState } from './design-system/components';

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
  const { language, t } = useLanguage();
  const formatDate = (value: string) => new Date(value).toLocaleString(language === 'zh' ? 'zh-CN' : 'ja-JP',
    { timeZone: session.profile.timeZone, hourCycle: memberHourCycle(session.profile.timeFormat) });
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
    if (!query.trim()) { setError(t('f1EnterKeyword')); return; }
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

  // B5 (R3 §2.7 / D-15): grouped presentation. The global search API
  // returns record items only (with field / comment / attachment hit
  // segments), so the レコード group is those items grouped by app and
  // the コメント group is the items whose hits are comments only. The
  // アプリ / スペース groups are name matches over the accessible
  // apps / spaces lists this page already loads for its filters —
  // clicking one applies that filter through the existing API; nothing
  // is presented as a server search result that the API did not return.
  const queryText = q.trim().toLowerCase();
  const appMatches = queryText
    ? apps.filter((app) => app.name.toLowerCase().includes(queryText)).slice(0, 5) : [];
  const spaceMatches = queryText
    ? spaces.filter((space) => space.name.toLowerCase().includes(queryText)).slice(0, 5) : [];
  const isCommentOnly = (item: SearchItem) => item.sources.length > 0
    && item.sources.every((source) => source.kind === 'comment');
  const recordItems = result?.items.filter((item) => !isCommentOnly(item)) ?? [];
  const commentItems = result?.items.filter(isCommentOnly) ?? [];
  const recordGroups: { appId: string; appName: string; items: SearchItem[] }[] = [];
  for (const item of recordItems) {
    const group = recordGroups.find((entry) => entry.appId === item.appId);
    if (group) group.items.push(item);
    else recordGroups.push({ appId: item.appId, appName: item.appName, items: [item] });
  }
  const recentAppIds: string[] = (() => {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(
        `suzubase.recentApps.${session.profile.tenantId}.${session.profile.userId}`) ?? '[]');
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
    } catch { return []; }
  })();
  const recentApps = recentAppIds
    .map((id) => apps.find((app) => app.id === id)).filter((app) => !!app).slice(0, 5);

  function applyFilter(next: { appId?: string; spaceId?: string }) {
    const filters = {
      type, from, to, creator,
      appId: next.appId ?? appId, spaceId: next.spaceId ?? spaceId, sort,
    };
    if (next.appId !== undefined) setAppId(next.appId);
    if (next.spaceId !== undefined) setSpaceId(next.spaceId);
    void run(q, null, filters, [null]);
  }

  function renderItem(item: SearchItem, sources: SearchSource[]) {
    return <article key={item.recordId} className="search-result">
      <button type="button" className="search-result-open" onClick={() => onOpen(item.appId, item.recordId)}>
        <span className="search-result-app">{item.appName}
          {item.spaceId && spaceName(item.spaceId) ? ' · ' + spaceName(item.spaceId) : ''}</span>
        <span className="search-result-title">{item.title}</span>
      </button>
      {sources.map((source, index) => <p key={index} className="search-snippet">
        <span className="search-source">{source.kind === 'comment' ? t('f1Comment') : source.kind === 'attachment' ? (source.fileName || t('f1Attachment')) : source.fieldName}</span>{' '}
        {source.segments.map((segment, segmentIndex) => segment.hit
          ? <mark key={segmentIndex}>{segment.text}</mark>
          : <span key={segmentIndex}>{segment.text}</span>)}
      </p>)}
      <p className="search-meta">{t('f1SearchRecordMeta', {
        number: item.recordNo, created: formatDate(item.createdAt), updated: formatDate(item.updatedAt),
      })}</p>
    </article>;
  }

  return <section className="panel stack">
    <div className="inline spread">
      <h2>{t('f1GlobalSearch')}</h2>
      <button type="button" onClick={back}>{t('f1Back')}</button>
    </div>
    <form className="stack" onSubmit={submit}>
      <div className="search-form">
        <label>{t('f1Keyword')}<input type="search" value={q} onChange={(event) => setQ(event.target.value)}
          placeholder={t('f1GlobalSearchPlaceholder')} /></label>
        <button className="primary" type="submit" disabled={busy}>{t('f1Search')}</button>
      </div>
      <div className="search-form">
        <label>{t('f1SearchType')}<select value={type} onChange={(event) => setType(event.target.value)}>
          <option value="">{t('f1RecordsAndComments')}</option>
          <option value="record">{t('f1RecordFieldsOnly')}</option>
          <option value="comment">{t('f1CommentsOnly')}</option>
        </select></label>
        <label>{t('f1Start')}<input type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
        <label>{t('f1End')}<input type="date" value={to} onChange={(event) => setTo(event.target.value)} /></label>
        <label>{t('f1Author')}<select value={creator} onChange={(event) => setCreator(event.target.value)}>
          <option value="">{t('f1AllAuthors')}</option>
          {users.map((user) => <option key={user.id} value={user.id}>{user.name ?? user.email}</option>)}
        </select></label>
        <label>{t('f1Application')}<select value={appId} onChange={(event) => setAppId(event.target.value)}>
          <option value="">{t('f1AllApps')}</option>
          {apps.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
        </select></label>
        <label>{t('f1Space')}<select value={spaceId} onChange={(event) => setSpaceId(event.target.value)}>
          <option value="">{t('f1AllSpaces')}</option>
          <option value="none">{t('f1NoSpace')}</option>
          {spaces.map((space) => <option key={space.id} value={space.id}>{space.name}</option>)}
        </select></label>
        <label>{t('f1SortOrder')}<select value={sort} onChange={(event) => setSort(event.target.value as 'relevance' | 'created')}>
          <option value="relevance">{t('f1ByRelevance')}</option>
          <option value="created">{t('f1NewestFirst')}</option>
        </select></label>
      </div>
    </form>
    {error && <p role="alert">{error}</p>}
    {result && !result.indexReady && <p role="note">{t('f1SearchIndexing')}</p>}
    {result && result.indexReady && total === 0 && <>
      <EmptyState kind="no-results" title={t('rlNoMatching', { query: q })} />
      {recentApps.length > 0 && <div className="sb-search-group">
        <h3>{t('d5RecentApps')}</h3>
        <div className="inline">{recentApps.map((app) => <button key={app.id} type="button"
          onClick={() => applyFilter({ appId: app.id })}>{app.name}</button>)}</div>
      </div>}
    </>}
    {result && result.indexReady && total > 0 && <>
      <p>{t('f1SearchCount', { count: total })}</p>
      {appMatches.length > 0 && <div className="sb-search-group">
        <h3>{t('d5GroupApps')}</h3>
        <div className="inline">{appMatches.map((app) => <button key={app.id} type="button"
          onClick={() => applyFilter({ appId: app.id })}>{app.name}</button>)}</div>
      </div>}
      {spaceMatches.length > 0 && <div className="sb-search-group">
        <h3>{t('d5GroupSpaces')}</h3>
        <div className="inline">{spaceMatches.map((space) => <button key={space.id} type="button"
          onClick={() => applyFilter({ spaceId: space.id })}>{space.name}</button>)}</div>
      </div>}
      {recordGroups.map((group) => <div key={group.appId} className="sb-search-group">
        <h3>{t('d5GroupRecords')}：{group.appName}</h3>
        <div className="stack">
          {(appId === group.appId ? group.items : group.items.slice(0, 5))
            .map((item) => renderItem(item, item.sources))}
        </div>
        {appId !== group.appId && group.items.length > 5 && <button type="button"
          onClick={() => applyFilter({ appId: group.appId })}>{t('d5SeeAll')}</button>}
      </div>)}
      {commentItems.length > 0 && <div className="sb-search-group">
        <h3>{t('d5GroupComments')}</h3>
        <div className="stack">
          {commentItems.map((item) => renderItem(item, item.sources.filter((source) => source.kind === 'comment')))}
        </div>
      </div>}
      <div className="inline">
        <button type="button" disabled={busy || cursors.length <= 1} onClick={() => move(-1)}>{t('f1Previous')}</button>
        <span>{t('f1SearchPage', { number: cursors.length })}</span>
        <button type="button" disabled={busy || !result.nextCursor} onClick={() => move(1)}>{t('f1Next')}</button>
      </div>
    </>}
  </section>;
}
