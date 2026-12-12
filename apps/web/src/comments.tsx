import { useLanguage } from './i18n';
import { useEffect, useId, useState } from 'react';
import { api, appPath, json, memberHourCycle, message, type Session } from './api';
import { RichTextEditor, RichTextValue, richTextSummary } from './rich-text';

type Part = { kind: 'text'; text: string } | { kind: 'formatted'; html: string } | { kind: 'mention'; userId: string; name: string };
type Comment = { id: string; parentId: string | null; author: string; createdAt: string; deleted: boolean; canDelete: boolean; parts: Part[]; migration?: { importJobId: string; sourceActorId: string | null; sourceTimestamp: string | null } };
type Page = { items: Comment[]; next: string | null };

function CommentParts({ parts }: { parts: Part[] }) {
  return <>{parts.map((part, index) => {
    if (part.kind === 'formatted') return <RichTextValue key={index} html={part.html} />;
    if (part.kind === 'text') return <span key={index}>{part.text}</span>;
    return <mark key={index}>@{part.name}</mark>;
  })}</>;
}

function threadComments(items: Comment[]) {
  const ids = new Set(items.map(({ id }) => id));
  const children = new Map<string | null, Comment[]>();
  for (const item of items) {
    const key = ids.has(item.parentId ?? '') ? item.parentId : null;
    const siblings = children.get(key) ?? [];
    siblings.push(item);
    children.set(key, siblings);
  }
  const ordered: { item: Comment; depth: number }[] = [];
  const pending = (children.get(null) ?? []).map((item) => ({ item, depth: item.parentId ? 1 : 0 })).reverse();
  while (pending.length) {
    const entry = pending.pop()!;
    ordered.push(entry);
    const replies = children.get(entry.item.id) ?? [];
    for (let index = replies.length - 1; index >= 0; index--) {
      pending.push({ item: replies[index], depth: entry.depth + 1 });
    }
  }
  return ordered;
}

export function Comments({ appId, recordId, session, archived, refresh }: {
  appId: string; recordId: string; session: Session; archived: boolean; refresh: () => void;
}) {
  const { t } = useLanguage();
  const path = appPath(appId) + '/records/' + recordId + '/comments';
  const { token } = session;
  const [page, setPage] = useState<Page>();
  const [after, setAfter] = useState<string>();
  const [parts, setParts] = useState<Part[]>([]);
  const [html, setHtml] = useState('');
  const [replyTo, setReplyTo] = useState<Comment>();
  const editorId = useId();
  const hasText = Boolean(richTextSummary(html));
  const [mentions, setMentions] = useState<{ id: string; name: string }[]>();
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<string>();

  useEffect(() => {
    const abort = new AbortController();
    void api<Page>(path + (after ? '?after=' + after : ''), token, { signal: abort.signal })
      .then((result) => {
        if (abort.signal.aborted) return;
        setPage((previous) => after && previous ? { ...result, items: [...previous.items, ...result.items] } : result);
      })
      .catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    return () => abort.abort();
  }, [path, token, after]);

  async function mutate(suffix: string, method: 'POST' | 'DELETE', body?: unknown) {
    setBusy(true);
    setError('');
    try {
      await api(path + suffix, token, json(method, body));
      setDeleting(undefined);
      if (method === 'POST') {
        setParts([]);
        setHtml('');
        setReplyTo(undefined);
        setMentions(undefined);
        setSelected('');
      } else if (suffix === '/' + replyTo?.id) {
        setReplyTo(undefined);
      }
      if (after) setAfter(undefined);
      else setPage(await api<Page>(path, token));
      refresh();
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }

  return <section className="stack" aria-label={t('f1Comment')}>
    <h2>{t('f1Comment')}</h2>
    {error && <p role="alert">{error}</p>}
    {!archived && !session.profile.sampleGuest && <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      const payload = [...parts, ...(hasText ? [{ kind: 'formatted' as const, html }] : [])].map((part) =>
        part.kind === 'mention' ? { kind: 'mention', userId: part.userId } : part);
      void mutate('', 'POST', { parentId: replyTo?.id, parts: payload });
    }}>
      {replyTo && <div className="inline">
        <span>{t('r4ReplyingTo', { author: replyTo.author })}</span>
        <button type="button" onClick={() => setReplyTo(undefined)}>{t('f1CancelReply')}</button>
      </div>}
      {parts.length > 0 && <div className="stack">
        <div className="comment-body"><CommentParts parts={parts} /></div>
        <button type="button" onClick={() => {
          setParts(parts.map((part) => part.kind === 'mention' ? { kind: 'text', text: '@' + part.name } : part));
        }} disabled={!parts.some(({ kind }) => kind === 'mention')}>{t('f1MentionAsText')}</button>
      </div>}
      <span id={editorId + '-label'}>{replyTo ? t('f1Reply') : t('f1Comment')}</span>
      <RichTextEditor id={editorId} html={html} disabled={busy} onChange={setHtml} translate={t} />
      {mentions ? <div className="inline">
        <label>{t('f1MentionTarget')} <select value={selected} onChange={(event) => setSelected(event.target.value)}>
          <option value="">{t('f1ChooseMember')}</option>{mentions.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <button type="button" disabled={!selected || busy} onClick={() => {
          const member = mentions.find(({ id }) => id === selected);
          if (!member) return;
          setParts([...parts, ...(hasText ? [{ kind: 'formatted' as const, html }] : []), { kind: 'mention', userId: member.id, name: member.name }]);
          setHtml('');
          setSelected('');
          setMentions(undefined);
        }}>{t('f1InsertMention')}</button>
        <button type="button" onClick={() => setMentions(undefined)}>{t('f1CancelMention')}</button>
      </div> : <button type="button" disabled={busy} onClick={() => void api<{ id: string; name: string }[]>(path + '/mention-options', token)
        .then(setMentions).catch((error) => setError(message(error)))}>{t('f1MentionMember')}</button>}
      <button type="submit" className="primary" disabled={busy || !(parts.length || hasText)}>{replyTo ? t('f1cPostReply') : t('f1cPostComment')}</button>
    </form>}
    {page && <>
      {!page.items.length && <p>{t('f1NoComments')}</p>}
      <ol className="plain stack">{threadComments(page.items).map(({ item, depth }) => <li key={item.id} className="panel"
        style={{ marginInlineStart: Math.min(depth, 4) * 1.25 + 'rem' }}>
        <strong>{item.author}</strong> · <time>{new Date(item.createdAt).toLocaleString(undefined, { timeZone: session.profile.timeZone, hourCycle: memberHourCycle(session.profile.timeFormat) })}</time>
        {item.migration && <span> {t('f1MigratedComment')}</span>}
        <div className="comment-body">{item.deleted ? t('f1cCommentDeleted') : <CommentParts parts={item.parts} />}</div>
        {!item.deleted && !archived && !session.profile.sampleGuest && <button type="button" disabled={busy} onClick={() => {
          setReplyTo(item);
          document.getElementById(editorId)?.focus();
        }}>{t('f1Reply')}</button>}
        {item.canDelete && (deleting === item.id ? <div className="inline">
          <button className="danger" type="button" disabled={busy} onClick={() => void mutate('/' + item.id, 'DELETE')}>{t('f1ConfirmDeleteComment')}</button>
          <button type="button" onClick={() => setDeleting(undefined)}>{t('f1Cancel')}</button>
        </div> : <button type="button" onClick={() => setDeleting(item.id)}>{t('f1DeleteComment')}</button>)}
      </li>)}</ol>
      <div className="inline">
        {after && <button type="button" onClick={() => setAfter(undefined)}>{t('f1LatestComments')}</button>}
        {page.next && <button type="button" onClick={() => setAfter(page.next!)}>{t('f1OlderComments')}</button>}
      </div>
    </>}
  </section>;
}
