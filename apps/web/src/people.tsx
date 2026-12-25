import { useCallback, useEffect, useRef, useState } from 'react';
import { formatMemberTimestamp, api, download, json, type Session } from './api';
import { useLanguage } from './i18n';
import { ProfileCustomFields } from './profile-fields';

// Batch 4 X-C1/X-C2: the People surface. One screen with the member
// index on the left and the selected member's page on the right; a
// direct-message thread replaces the page when opened. Everything is
// member-only on the API side (guests and deactivated members never
// appear), and the whole surface disappears when the tenant switches
// the xc-people-messages gate off (the API answers 404, which this
// screen renders as unavailable).

type Member = {
  userId: string; displayName: string | null; email: string;
  organizationName: string | null; following: boolean;
  spaces: { id: string; name: string }[];
};
type Mention = { userId: string; displayName: string | null; email: string };
type CommentView = {
  id: string; authorId: string; authorName: string; body: string;
  createdAt: string; mentions: Mention[];
};
type PostView = {
  id: string; authorId: string; authorName: string; body: string;
  createdAt: string; mentions: Mention[]; likeCount: number; likedByMe: boolean;
  comments: CommentView[];
};
type PageView = {
  profile: Member; isSelf: boolean; following: boolean;
  posts: PostView[]; next: string | null;
};
type AttachmentView = { fileId: string; name: string; contentType: string; bytes: number };
type MessageView = {
  id: string; senderId: string; body: string; createdAt: string;
  attachments: AttachmentView[];
};
type ThreadView = {
  peer: Member; canSend: boolean; conversationId: string | null;
  messages: MessageView[]; next: string | null;
};

export type PeopleTarget = { userId?: string; threadWith?: string };

export function PeoplePage({ session, initialTarget, back }: {
  session: Session;
  initialTarget?: PeopleTarget;
  back: () => void;
}) {
  const { t } = useLanguage();
  const token = session.token;
  const selfId = session.profile.userId;
  const [unavailable, setUnavailable] = useState(false);
  const [members, setMembers] = useState<Member[]>([]);
  const [membersNext, setMembersNext] = useState<string | null>(null);
  const [selected, setSelected] = useState<string>(initialTarget?.userId ?? selfId);
  const [page, setPage] = useState<PageView>();
  const [threadWith, setThreadWith] = useState<string | undefined>(initialTarget?.threadWith);
  const [error, setError] = useState('');
  // B5 (R3 §2.8): member directory search. The members endpoint has no
  // query parameter, so filtering is client-side over the loaded
  // pages; while a query is active the remaining pages are pulled in
  // automatically (bounded) so matches beyond page one are found.
  const [memberQuery, setMemberQuery] = useState('');
  const memberPagesPulled = useRef(0);

  const loadMembers = useCallback(async (after?: string) => {
    try {
      const result = await api<{ members: Member[]; next: string | null }>(
        '/people/members' + (after ? '?after=' + after : ''), token);
      setMembers((current) => after ? [...current, ...result.members] : result.members);
      setMembersNext(result.next);
    } catch {
      setUnavailable(true);
    }
  }, [token]);

  const loadPage = useCallback(async (userId: string, after?: string) => {
    try {
      const result = await api<PageView>(
        '/people/users/' + userId + (after ? '?after=' + after : ''), token);
      setPage((current) => after && current
        ? { ...result, posts: [...current.posts, ...result.posts] }
        : result);
    } catch {
      setError(t('xcUnavailable'));
    }
  }, [token, t]);

  useEffect(() => { void loadMembers(); }, [loadMembers]);
  const memberNeedle = memberQuery.trim().toLowerCase();
  useEffect(() => {
    if (memberNeedle && membersNext && memberPagesPulled.current < 20) {
      memberPagesPulled.current += 1;
      void loadMembers(membersNext);
    }
    if (!memberNeedle) memberPagesPulled.current = 0;
  }, [memberNeedle, membersNext, loadMembers]);
  const visibleMembers = memberNeedle ? members.filter((member) =>
    (member.displayName ?? '').toLowerCase().includes(memberNeedle)
    || member.email.toLowerCase().includes(memberNeedle)
    || (member.organizationName ?? '').toLowerCase().includes(memberNeedle)) : members;
  useEffect(() => {
    if (!threadWith) void loadPage(selected);
  }, [selected, threadWith, loadPage]);

  if (unavailable) {
    return <div className="stack">
      <p role="alert">{t('xcUnavailable')}</p>
      <button type="button" onClick={back}>{t('xcBack')}</button>
    </div>;
  }

  return <div className="stack">
    <div className="inline spread">
      <h2>{t('shMembers')}</h2>
      <button type="button" onClick={back}>{t('xcBack')}</button>
    </div>
    <p className="muted">{t('d5MembersIntro')}</p>
    {error && <p role="alert">{error}</p>}
    {threadWith ? <Thread session={session} peerId={threadWith}
      close={() => { setThreadWith(undefined); void loadPage(selected); }} />
    : <div className="inline" style={{ alignItems: 'flex-start', gap: '1rem' }}>
      <div className="stack" style={{ minWidth: '14rem' }}>
        <h3>{t('xcMembers')}</h3>
        <label className="sb-member-search">
          <span className="sr-only">{t('d5MemberSearchPlaceholder')}</span>
          <input type="search" value={memberQuery} placeholder={t('d5MemberSearchPlaceholder')}
            onChange={(event) => setMemberQuery(event.target.value)} />
        </label>
        <ul className="plain stack">
          {visibleMembers.map((member) => <li key={member.userId}>
            <button type="button" aria-current={member.userId === selected}
              onClick={() => setSelected(member.userId)}>
              {member.displayName ?? member.email}
              {member.userId === selfId && <small> ({t('xcSelf')})</small>}
              {member.following && <small> · {t('xcFollowing')}</small>}
              {[member.organizationName, member.displayName ? member.email : null]
                .filter(Boolean).length > 0 && <small className="sb-member-sub">
                {[member.organizationName, member.displayName ? member.email : null]
                  .filter(Boolean).join(' · ')}</small>}
              {member.spaces.length > 0 && <small className="sb-member-sub">
                {t('b9MemberSpaces')}: {member.spaces.map((space) => space.name).join(' · ')}</small>}
            </button>
          </li>)}
        </ul>
        {memberNeedle && !visibleMembers.length && <p className="muted">{t('d5NoMemberMatch')}</p>}
        {membersNext && !memberNeedle && <button type="button"
          onClick={() => void loadMembers(membersNext)}>{t('xcLoadMore')}</button>}
      </div>
      {page && <MemberPage session={session} page={page} members={members}
        reload={() => void loadPage(selected)}
        loadMore={() => page.next && void loadPage(selected, page.next)}
        openThread={(userId) => setThreadWith(userId)} />}
    </div>}
  </div>;
}

function MemberPage({ session, page, members, reload, loadMore, openThread }: {
  session: Session; page: PageView; members: Member[];
  reload: () => void; loadMore: () => void; openThread: (userId: string) => void;
}) {
  const { t } = useLanguage();
  const token = session.token;
  const [draft, setDraft] = useState('');
  const [mentions, setMentions] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const profile = page.profile;

  async function publish() {
    setBusy(true);
    try {
      await api('/people/posts', token, json('POST', { body: draft, mentionUserIds: mentions }));
      setDraft(''); setMentions([]);
      reload();
    } finally { setBusy(false); }
  }

  async function toggleFollow() {
    await api('/people/follows/' + profile.userId, token,
      json(page.following ? 'DELETE' : 'PUT'));
    reload();
  }

  return <div className="stack" style={{ flex: 1 }}>
    <div className="panel stack">
      <strong>{profile.displayName ?? profile.email}</strong>
      <small>{profile.email}</small>
      {profile.organizationName && <small>{t('xcOrganization')}: {profile.organizationName}</small>}
      {profile.spaces.length > 0 && <small>{t('b9MemberSpaces')}: {profile.spaces.map((space) => space.name).join(' · ')}</small>}
    </div>
    <ProfileCustomFields session={session} userId={profile.userId} isSelf={page.isSelf} />
    <div className="panel stack">
      {!page.isSelf && <div className="inline">
        <button type="button" onClick={() => void toggleFollow()}>
          {page.following ? t('xcUnfollow') : t('xcFollow')}</button>
        <button type="button" onClick={() => openThread(profile.userId)}>{t('xcMessage')}</button>
      </div>}
    </div>
    {page.isSelf && <form className="panel stack" onSubmit={(event) => {
      event.preventDefault(); void publish();
    }}>
      <label>{t('xcPost')}
        <textarea value={draft} onChange={(event) => setDraft(event.target.value)}
          placeholder={t('xcPostPlaceholder')} maxLength={4000} required /></label>
      <label>{t('xcMention')}
        <select multiple size={4} value={mentions}
          onChange={(event) => setMentions(
            Array.from(event.target.selectedOptions).map((option) => option.value))}>
          {members.filter((member) => member.userId !== profile.userId)
            .map((member) => <option key={member.userId} value={member.userId}>
              {member.displayName ?? member.email}</option>)}
        </select></label>
      <button type="submit" disabled={busy || !draft.trim()}>{t('xcPost')}</button>
    </form>}
    <h3>{t('xcPosts')}</h3>
    {!page.posts.length && <p>{t('xcNoPosts')}</p>}
    <ul className="plain stack">
      {page.posts.map((post) => <PostCard key={post.id} session={session}
        post={post} members={members} reload={reload} />)}
    </ul>
    {page.next && <button type="button" onClick={loadMore}>{t('xcLoadMore')}</button>}
  </div>;
}

function PostCard({ session, post, members, reload }: {
  session: Session; post: PostView; members: Member[]; reload: () => void;
}) {
  const { t } = useLanguage();
  const token = session.token;
  const selfId = session.profile.userId;
  const [commentDraft, setCommentDraft] = useState('');
  const [commentMentions, setCommentMentions] = useState<string[]>([]);
  const [likers, setLikers] = useState<Mention[]>();

  async function toggleLike() {
    await api('/people/posts/' + post.id + '/like', token, json(post.likedByMe ? 'DELETE' : 'PUT'));
    reload();
  }

  async function showLikers() {
    if (likers) { setLikers(undefined); return; }
    const result = await api<{ likes: Mention[] }>('/people/posts/' + post.id + '/likes', token);
    setLikers(result.likes);
  }

  async function comment() {
    await api('/people/posts/' + post.id + '/comments', token,
      json('POST', { body: commentDraft, mentionUserIds: commentMentions }));
    setCommentDraft(''); setCommentMentions([]);
    reload();
  }

  return <li className="panel stack">
    <div className="inline"><strong>{post.authorName}</strong>
      <small>{formatMemberTimestamp(post.createdAt, session.profile)}</small>
      {post.authorId === selfId && <button type="button" onClick={() => void (async () => {
        await api('/people/posts/' + post.id, token, json('DELETE'));
        reload();
      })()}>{t('xcDelete')}</button>}
    </div>
    <p className="comment-body">{post.body}</p>
    {post.mentions.length > 0 && <small>{t('xcMention')}: {post.mentions
      .map((mention) => mention.displayName ?? mention.email).join(', ')}</small>}
    <div className="inline">
      <button type="button" aria-pressed={post.likedByMe} onClick={() => void toggleLike()}>
        {t('xcLike')} ({post.likeCount})</button>
      <button type="button" onClick={() => void showLikers()}>{t('xcLikedBy')}</button>
    </div>
    {likers && <ul className="plain">
      {likers.map((liker) => <li key={liker.userId}>{liker.displayName ?? liker.email}</li>)}
    </ul>}
    <ul className="plain stack">
      {post.comments.map((entry) => <li key={entry.id} className="inline">
        <strong>{entry.authorName}</strong>
        <span className="comment-body">{entry.body}</span>
        {entry.authorId === selfId && <button type="button" onClick={() => void (async () => {
          await api('/people/posts/' + post.id + '/comments/' + entry.id, token, json('DELETE'));
          reload();
        })()}>{t('xcDelete')}</button>}
      </li>)}
    </ul>
    <form className="inline" onSubmit={(event) => { event.preventDefault(); void comment(); }}>
      <input value={commentDraft} onChange={(event) => setCommentDraft(event.target.value)}
        placeholder={t('xcCommentPlaceholder')} maxLength={4000} required />
      <select multiple size={2} value={commentMentions} aria-label={t('xcMention')}
        onChange={(event) => setCommentMentions(
          Array.from(event.target.selectedOptions).map((option) => option.value))}>
        {members.filter((member) => member.userId !== session.profile.userId)
          .map((member) => <option key={member.userId} value={member.userId}>
            {member.displayName ?? member.email}</option>)}
      </select>
      <button type="submit" disabled={!commentDraft.trim()}>{t('xcComment')}</button>
    </form>
  </li>;
}

function Thread({ session, peerId, close }: {
  session: Session; peerId: string; close: () => void;
}) {
  const { t } = useLanguage();
  const token = session.token;
  const [thread, setThread] = useState<ThreadView>();
  const [draft, setDraft] = useState('');
  const [staged, setStaged] = useState<{ id: string; name: string }[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const result = await api<ThreadView>('/people/messages/' + peerId, token);
    setThread(result);
  }, [peerId, token]);
  useEffect(() => { void load(); }, [load]);

  async function upload(file: File) {
    setBusy(true);
    try {
      const result = await api<{ id: string; name: string }>(
        '/people/files?name=' + encodeURIComponent(file.name)
          + '&type=' + encodeURIComponent(file.type || 'text/plain'),
        token, { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } });
      setStaged((current) => [...current, { id: result.id, name: result.name }]);
    } finally { setBusy(false); }
  }

  async function send() {
    setBusy(true);
    try {
      await api('/people/messages/' + peerId, token, json('POST', {
        body: draft, attachmentFileIds: staged.map((file) => file.id),
      }));
      setDraft(''); setStaged([]);
      await load();
    } finally { setBusy(false); }
  }

  async function hide() {
    await api('/people/messages/' + peerId, token, json('DELETE'));
    close();
  }

  if (!thread) return <p>{t('xcMessage')}</p>;
  const chronological = [...thread.messages].reverse();
  return <div className="stack" style={{ flex: 1 }}>
    <div className="inline spread">
      <strong>{thread.peer.displayName ?? thread.peer.email}</strong>
      <span className="inline">
        <button type="button" onClick={() => void hide()}>{t('xcDeleteThread')}</button>
        <button type="button" onClick={close}>{t('xcBack')}</button>
      </span>
    </div>
    {!thread.canSend && <p role="note">{t('xcPeerDeactivated')}</p>}
    <ul className="plain stack">
      {chronological.map((entry) => <li key={entry.id} className="panel stack">
        <small>{entry.senderId === session.profile.userId ? t('xcSelf') : (thread.peer.displayName ?? thread.peer.email)}
          {' · '}{formatMemberTimestamp(entry.createdAt, session.profile)}</small>
        <p className="comment-body">{entry.body}</p>
        {entry.attachments.map((attachment) => <small key={attachment.fileId}>
          <button type="button" onClick={() => void download(
            '/people/files/' + attachment.fileId, token, attachment.name)}>
            {attachment.name}</button> ({attachment.bytes})</small>)}
      </li>)}
    </ul>
    {staged.length > 0 && <small>{t('xcAttach')}: {staged.map((file) => file.name).join(', ')}</small>}
    <form className="inline" onSubmit={(event) => { event.preventDefault(); void send(); }}>
      <input value={draft} onChange={(event) => setDraft(event.target.value)}
        placeholder={t('xcMessagePlaceholder')} maxLength={4000}
        disabled={!thread.canSend} required />
      <label>{t('xcAttach')}
        <input type="file" disabled={!thread.canSend || busy}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void upload(file);
          }} /></label>
      <button type="submit" disabled={!thread.canSend || busy || !draft.trim()}>{t('xcSend')}</button>
    </form>
  </div>;
}
