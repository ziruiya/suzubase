import { useCallback, useEffect, useState } from 'react';
import { api, download, json, type Session } from './api';
import { useLanguage } from './i18n';

// J4 X-O1: the mail sharing surface. Left: mail applications and
// folders. Center: the thread processing list. Right (or below): the
// selected thread with its messages and the processing form. Compose,
// reply, drafts with staged attachments, transfer into records and the
// administration tabs (accounts / folders / items / sort rules /
// grants / transfer configs / tenant settings / pull logs) live here
// too. The surface disappears when the tenant's j4-mail-sharing gate
// is not usable (the API answers 404, rendered as unavailable).
//
// HTML bodies are stored by the API and returned to API clients; this
// surface renders the text part (the htmlAllowed application setting
// governs API consumers), which keeps untrusted mail HTML out of the
// page DOM.

type MailAddress = { address: string; name?: string };
type Application = {
  id: string; name: string; description: string; customStatuses: string[];
  htmlAllowed: boolean; attachmentsAllowed: boolean; keepAttachments: boolean; level: number;
};
type Account = {
  id: string; address: string; displayName: string; imapHost: string; imapPort: number;
  imapEncryption: string; smtpHost: string; smtpPort: number; smtpEncryption: string;
  imapPasswordConfigured: boolean; smtpPasswordConfigured: boolean;
  lastPullAt: string | null; lastPullStatus: string | null; failStreak: number;
};
type Folder = { id: string; kind: string; systemKey: string | null; name: string; threadCount: number };
type ItemDef = { id: string; name: string; type: string; options: string[] };
type Thread = {
  id: string; applicationId: string; accountId: string; folderId: string; subject: string;
  status: string; assigneeUserId: string | null; confirmerUserId: string | null;
  urgency: number; warningAt: string | null; memo: string;
  itemValues: Record<string, string | string[] | null>;
  firstAt: string; lastAt: string; messageCount: number;
};
type MessageFile = { id: string; name: string; contentType: string; bytes: number; state: string };
type Message = {
  id: string; threadId: string; accountId: string; direction: string;
  from: MailAddress; to: MailAddress[]; cc: MailAddress[];
  subject: string; bodyText: string; sentAt: string | null; receivedAt: string | null;
  files: MessageFile[];
};
type ThreadDetail = Thread & { messages: Message[] };
type Member = { userId: string; displayName: string | null; email: string };

export type MailTarget = { applicationId?: string; threadId?: string; composeTo?: string };

const BUILTIN_STATUSES = ['unprocessed', 'in_progress', 'waiting', 'completed'];

function addressText(entry: MailAddress) {
  return entry.name ? `${entry.name} <${entry.address}>` : entry.address;
}

export function MailPage({ session, initialTarget, back }: {
  session: Session;
  initialTarget?: MailTarget;
  back: () => void;
}) {
  const { t } = useLanguage();
  const token = session.token;
  const [unavailable, setUnavailable] = useState(false);
  const [applications, setApplications] = useState<Application[]>([]);
  const [applicationId, setApplicationId] = useState<string | undefined>(initialTarget?.applicationId);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [folderId, setFolderId] = useState<string | undefined>();
  const [itemDefs, setItemDefs] = useState<ItemDef[]>([]);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [detail, setDetail] = useState<ThreadDetail>();
  const [members, setMembers] = useState<Member[]>([]);
  const [tab, setTab] = useState<'mail' | 'compose' | 'admin'>(
    initialTarget?.composeTo ? 'compose' : 'mail');
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [search, setSearch] = useState('');
  const [checked, setChecked] = useState<Set<string>>(new Set());

  const application = applications.find((entry) => entry.id === applicationId);
  const canEdit = (application?.level ?? 0) & 2;
  const canDelete = (application?.level ?? 0) & 4;
  const canSend = (application?.level ?? 0) & 8;

  const loadApplications = useCallback(async () => {
    try {
      const result = await api<{ applications: Application[] }>('/mail/applications', token);
      setApplications(result.applications);
      setApplicationId((current) => current ?? result.applications[0]?.id);
    } catch {
      setUnavailable(true);
    }
  }, [token]);

  useEffect(() => { void loadApplications(); }, [loadApplications]);

  useEffect(() => {
    void api<{ members?: Member[] }>('/people/members', token)
      .then((result) => setMembers(result.members ?? []))
      .catch(() => setMembers([]));
  }, [token]);

  const loadThreads = useCallback(async () => {
    if (!applicationId) return;
    const query = new URLSearchParams();
    if (folderId) query.set('folderId', folderId);
    if (search) query.set('q', search);
    const result = await api<{ threads: Thread[] }>(
      `/mail/applications/${applicationId}/threads?${query}`, token);
    setThreads(result.threads);
  }, [token, applicationId, folderId, search]);

  useEffect(() => {
    if (!applicationId) return;
    void (async () => {
      const [folderResult, accountResult, itemResult] = await Promise.all([
        api<{ folders: Folder[] }>(`/mail/applications/${applicationId}/folders`, token),
        api<{ accounts: Account[] }>(`/mail/applications/${applicationId}/accounts`, token),
        api<{ itemDefs: ItemDef[] }>(`/mail/applications/${applicationId}/item-defs`, token),
      ]);
      setFolders(folderResult.folders);
      setAccounts(accountResult.accounts);
      setItemDefs(itemResult.itemDefs);
      setFolderId((current) => current && folderResult.folders.some((folder) => folder.id === current)
        ? current : folderResult.folders.find((folder) => folder.systemKey === 'inbox')?.id);
    })().catch((error) => setError(String(error)));
  }, [token, applicationId]);

  useEffect(() => { void loadThreads().catch((error) => setError(String(error))); }, [loadThreads]);

  const openThread = useCallback(async (threadId: string) => {
    if (!applicationId) return;
    const result = await api<ThreadDetail>(`/mail/applications/${applicationId}/threads/${threadId}`, token);
    setDetail(result);
  }, [token, applicationId]);

  useEffect(() => {
    if (initialTarget?.threadId && applicationId) void openThread(initialTarget.threadId);
  }, [initialTarget, applicationId, openThread]);

  async function patchThread(threadId: string, body: Record<string, unknown>) {
    const updated = await api<Thread>(`/mail/applications/${applicationId}/threads/${threadId}`, token,
      json('PATCH', body));
    setDetail((current) => current && current.id === threadId ? { ...current, ...updated } : current);
    await loadThreads();
    setFeedback(t('j4Saved'));
  }

  async function bulk(body: Record<string, unknown>, path = 'bulk') {
    await api(`/mail/applications/${applicationId}/threads/${path}`, token,
      json('POST', { threadIds: [...checked], ...body }));
    setChecked(new Set());
    await loadThreads();
    setFeedback(t('j4Saved'));
  }

  if (unavailable) {
    return <section className="stack"><h2>{t('j4Mail')}</h2>
      <p>{t('j4Unavailable')}</p>
      <button type="button" onClick={back}>{t('j4Back')}</button></section>;
  }

  return <section className="stack" aria-label={t('j4Mail')}>
    <div className="inline spread">
      <h2>{t('j4Mail')}</h2>
      <div className="inline">
        <button type="button" onClick={() => setTab('mail')}>{t('j4Threads')}</button>
        {canSend ? <button type="button" onClick={() => setTab('compose')}>{t('j4Compose')}</button> : null}
        <button type="button" onClick={() => setTab('admin')}>{t('j4Admin')}</button>
        <button type="button" onClick={back}>{t('j4Back')}</button>
      </div>
    </div>
    {error && <p role="alert">{error}</p>}
    {feedback && <p>{feedback}</p>}
    <div className="inline">
      <label>{t('j4Application')}
        <select value={applicationId ?? ''} onChange={(event) => {
          setApplicationId(event.target.value); setFolderId(undefined); setDetail(undefined);
        }}>
          {applications.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select></label>
      {tab === 'mail' && <>
        <label>{t('j4Folder')}
          <select value={folderId ?? ''} onChange={(event) => setFolderId(event.target.value)}>
            {folders.map((folder) => <option key={folder.id} value={folder.id}>
              {folder.name} ({folder.threadCount})</option>)}
          </select></label>
        <label>{t('j4Search')}
          <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
        {applicationId && <button type="button" onClick={() => {
          void download(`/mail/applications/${applicationId}/export.csv`, token, 'mail-export.csv')
            .catch((error) => setError(String(error)));
        }}>{t('j4Csv')}</button>}
      </>}
    </div>

    {tab === 'mail' && applicationId && <>
      {canEdit && checked.size > 0 && <div className="inline">
        <span>{checked.size} {t('j4Selected')}</span>
        <button type="button" onClick={() => void bulk({ status: 'completed' })}>{t('j4BulkComplete')}</button>
        {canDelete && <button type="button" onClick={() => void bulk({}, 'trash')}>{t('j4Trash')}</button>}
        <button type="button" onClick={() => void bulk({}, 'restore')}>{t('j4Restore')}</button>
      </div>}
      <ul className="plain stack">
        {threads.map((thread) => <li key={thread.id} className="panel stack">
          <div className="inline spread">
            <span className="inline">
              {canEdit && <input type="checkbox" checked={checked.has(thread.id)} onChange={(event) => {
                setChecked((current) => {
                  const next = new Set(current);
                  if (event.target.checked) next.add(thread.id); else next.delete(thread.id);
                  return next;
                });
              }} />}
              <button type="button" onClick={() => void openThread(thread.id)}>
                <strong>{thread.subject || t('j4NoSubject')}</strong></button>
            </span>
            <small>{new Date(thread.lastAt).toLocaleString()} · {thread.messageCount}</small>
          </div>
          <small>{t('j4Status')}: {thread.status} · {t('j4Urgency')}: {thread.urgency}
            {thread.warningAt ? ` · ⚠ ${new Date(thread.warningAt).toLocaleString()}` : ''}</small>
        </li>)}
        {!threads.length && <li>{t('j4NoThreads')}</li>}
      </ul>
      {detail && <ThreadDetailView detail={detail} application={application} itemDefs={itemDefs}
        members={members} accounts={accounts} token={token} canEdit={!!canEdit} canSend={!!canSend}
        onPatch={(body) => void patchThread(detail.id, body).catch((error) => setError(String(error)))}
        onTransfer={async (messageId, targetAppId, mapping) => {
          const result = await api<{ logs: { status: string; error: string | null }[] }>(
            `/mail/applications/${applicationId}/transfers`, token,
            json('POST', { messageId, targets: [{ appId: targetAppId, fieldMapping: mapping }] }));
          setFeedback(result.logs.map((log) => log.status + (log.error ? `: ${log.error}` : '')).join(', '));
        }} />}
    </>}

    {tab === 'compose' && applicationId && <ComposeView accounts={accounts} token={token}
      applicationId={applicationId} initialTo={initialTarget?.composeTo}
      onDone={() => { setTab('mail'); void loadThreads(); }} />}

    {tab === 'admin' && <MailAdmin session={session} applications={applications}
      application={application} accounts={accounts} folders={folders} itemDefs={itemDefs}
      reload={async () => { await loadApplications(); if (applicationId) {
        const folderResult = await api<{ folders: Folder[] }>(`/mail/applications/${applicationId}/folders`, token);
        setFolders(folderResult.folders);
        const accountResult = await api<{ accounts: Account[] }>(`/mail/applications/${applicationId}/accounts`, token);
        setAccounts(accountResult.accounts);
        const itemResult = await api<{ itemDefs: ItemDef[] }>(`/mail/applications/${applicationId}/item-defs`, token);
        setItemDefs(itemResult.itemDefs);
      } }} />}
  </section>;
}

function ThreadDetailView({ detail, application, itemDefs, members, accounts, token, canEdit, canSend, onPatch, onTransfer }: {
  detail: ThreadDetail;
  application?: Application;
  itemDefs: ItemDef[];
  members: Member[];
  accounts: Account[];
  token: string;
  canEdit: boolean;
  canSend: boolean;
  onPatch: (body: Record<string, unknown>) => void;
  onTransfer: (messageId: string, targetAppId: string, mapping: unknown) => Promise<void>;
}) {
  const { t } = useLanguage();
  const [status, setStatus] = useState(detail.status);
  const [assignee, setAssignee] = useState(detail.assigneeUserId ?? '');
  const [confirmer, setConfirmer] = useState(detail.confirmerUserId ?? '');
  const [urgency, setUrgency] = useState(detail.urgency);
  const [warningAt, setWarningAt] = useState(detail.warningAt ? detail.warningAt.slice(0, 16) : '');
  const [memo, setMemo] = useState(detail.memo);
  const [items, setItems] = useState<Record<string, string>>(Object.fromEntries(
    Object.entries(detail.itemValues).map(([key, value]) => [key,
      Array.isArray(value) ? value.join(',') : value ?? ''])));
  const [replyTo, setReplyTo] = useState('');
  const [replyBody, setReplyBody] = useState('');
  const [transferApp, setTransferApp] = useState('');
  const [transferMapping, setTransferMapping] = useState('[{"source":"subject","targetFieldId":""}]');
  const [transferMessage, setTransferMessage] = useState(detail.messages[0]?.id ?? '');
  const statuses = [...BUILTIN_STATUSES, ...(application?.customStatuses ?? [])];
  const memberOptions = (value: string) => <>
    <option value="">{t('j4None')}</option>
    {members.map((member) => <option key={member.userId} value={member.userId}>
      {member.displayName ?? member.email}</option>)}
    {value && !members.some((member) => member.userId === value) && <option value={value}>{value}</option>}
  </>;

  return <section className="panel stack" aria-label={detail.subject}>
    <h3>{detail.subject || t('j4NoSubject')}</h3>
    {detail.messages.map((message) => <article key={message.id} className="stack">
      <small>{message.direction} · {addressText(message.from)} → {message.to.map(addressText).join(', ')}
        {' · '}{(message.receivedAt ?? message.sentAt ?? '') && new Date((message.receivedAt ?? message.sentAt) as string).toLocaleString()}</small>
      <p className="comment-body" style={{ whiteSpace: 'pre-wrap' }}>{message.bodyText}</p>
      {message.files.filter((file) => file.state === 'READY').map((file) => <span key={file.id}>
        <button type="button" onClick={() => {
          void download(`/mail/applications/${detail.applicationId}/files/${file.id}`,
            token, file.name);
        }}>{file.name} ({file.bytes})</button></span>)}
    </article>)}
    {canEdit && <div className="stack">
      <div className="inline">
        <label>{t('j4Status')}<select value={status} onChange={(event) => setStatus(event.target.value)}>
          {statuses.map((entry) => <option key={entry} value={entry}>{entry}</option>)}</select></label>
        <label>{t('j4Assignee')}<select value={assignee} onChange={(event) => setAssignee(event.target.value)}>
          {memberOptions(assignee)}</select></label>
        <label>{t('j4Confirmer')}<select value={confirmer} onChange={(event) => setConfirmer(event.target.value)}>
          {memberOptions(confirmer)}</select></label>
        <label>{t('j4Urgency')}<select value={urgency} onChange={(event) => setUrgency(Number(event.target.value))}>
          <option value={1}>1</option><option value={2}>2</option><option value={3}>3</option></select></label>
        <label>{t('j4WarningAt')}<input type="datetime-local" value={warningAt}
          onChange={(event) => setWarningAt(event.target.value)} /></label>
      </div>
      <label>{t('j4Memo')}<textarea value={memo} onChange={(event) => setMemo(event.target.value)} /></label>
      {itemDefs.map((def) => <label key={def.id}>{def.name}
        {def.type === 'choice'
          ? <select value={items[def.id] ?? ''} onChange={(event) => setItems({ ...items, [def.id]: event.target.value })}>
              <option value=""></option>
              {def.options.map((option) => <option key={option} value={option}>{option}</option>)}</select>
          : def.type === 'member'
            ? <select value={items[def.id] ?? ''} onChange={(event) => setItems({ ...items, [def.id]: event.target.value })}>
                {memberOptions(items[def.id] ?? '')}</select>
            : <input value={items[def.id] ?? ''} onChange={(event) => setItems({ ...items, [def.id]: event.target.value })} />}
      </label>)}
      <button type="button" className="primary" onClick={() => onPatch({
        status, assigneeUserId: assignee || null, confirmerUserId: confirmer || null,
        urgency, warningAt: warningAt ? new Date(warningAt).toISOString() : null, memo,
        itemValues: Object.fromEntries(itemDefs.map((def) => [def.id,
          items[def.id] ? (def.type === 'text' ? items[def.id] : items[def.id].split(',').map((value) => value.trim()).filter(Boolean)) : null])),
      })}>{t('j4Save')}</button>
    </div>}
    {canSend && <div className="stack">
      <h4>{t('j4Reply')}</h4>
      <label>{t('j4To')}<input value={replyTo} onChange={(event) => setReplyTo(event.target.value)}
        placeholder="alice@example.test" /></label>
      <label>{t('j4Body')}<textarea value={replyBody} onChange={(event) => setReplyBody(event.target.value)} /></label>
      <button type="button" onClick={() => {
        const original = detail.messages[0];
        const accountId = detail.accountId;
        void api(`/mail/applications/${detail.applicationId}/messages/${original.id}/reply`, token,
          json('POST', {
            accountId, to: [{ address: replyTo }], subject: `Re: ${detail.subject}`,
            bodyText: replyBody,
          })).then(() => setReplyBody(''));
      }}>{t('j4SendReply')}</button>
    </div>}
    {canEdit && <div className="stack">
      <h4>{t('j4Transfer')}</h4>
      <label>{t('j4TransferMessage')}<select value={transferMessage}
        onChange={(event) => setTransferMessage(event.target.value)}>
        {detail.messages.map((message) => <option key={message.id} value={message.id}>
          {message.subject} ({message.direction})</option>)}</select></label>
      <label>{t('j4TargetApp')}<input value={transferApp} onChange={(event) => setTransferApp(event.target.value)} /></label>
      <label>{t('j4Mapping')}<textarea value={transferMapping}
        onChange={(event) => setTransferMapping(event.target.value)} /></label>
      <button type="button" onClick={() => {
        void onTransfer(transferMessage, transferApp, JSON.parse(transferMapping));
      }}>{t('j4TransferRun')}</button>
      <small>{accounts.length ? '' : ''}</small>
    </div>}
  </section>;
}

function ComposeView({ accounts, token, applicationId, initialTo, onDone }: {
  accounts: Account[]; token: string; applicationId: string; initialTo?: string; onDone: () => void;
}) {
  const { t } = useLanguage();
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? '');
  const [to, setTo] = useState(initialTo ?? '');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [draftId, setDraftId] = useState<string>();
  const [error, setError] = useState('');
  const payload = () => ({
    accountId, subject, bodyText: body,
    to: to.split(',').map((value) => value.trim()).filter(Boolean).map((address) => ({ address })),
  });
  return <div className="stack">
    {error && <p role="alert">{error}</p>}
    <label>{t('j4Account')}<select value={accountId} onChange={(event) => setAccountId(event.target.value)}>
      {accounts.map((account) => <option key={account.id} value={account.id}>{account.address}</option>)}</select></label>
    <label>{t('j4To')}<input value={to} onChange={(event) => setTo(event.target.value)} /></label>
    <label>{t('j4Subject')}<input value={subject} onChange={(event) => setSubject(event.target.value)} /></label>
    <label>{t('j4Body')}<textarea rows={8} value={body} onChange={(event) => setBody(event.target.value)} /></label>
    <div className="inline">
      <button type="button" onClick={() => {
        void api<{ id: string }>(`/mail/applications/${applicationId}/drafts`, token, json('POST', payload()))
          .then((draft) => setDraftId(draft.id)).catch((error) => setError(String(error)));
      }}>{t('j4SaveDraft')}</button>
      <button type="button" className="primary" onClick={() => {
        void api(`/mail/applications/${applicationId}/messages/send`, token, json('POST', payload()))
          .then(onDone).catch((error) => setError(String(error)));
      }}>{t('j4Send')}</button>
    </div>
    {draftId && <label>{t('j4AttachToDraft')}<input type="file" onChange={(event) => {
      const file = event.target.files?.[0];
      if (!file) return;
      void file.arrayBuffer().then((buffer) => fetch(`/api/mail/applications/${applicationId}/drafts/${draftId}/attachments?name=${encodeURIComponent(file.name)}&type=${encodeURIComponent(file.type || 'application/octet-stream')}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
        body: buffer,
      })).catch((error) => setError(String(error)));
    }} /></label>}
  </div>;
}

function MailAdmin({ session, applications, application, accounts, folders, itemDefs, reload }: {
  session: Session;
  applications: Application[];
  application?: Application;
  accounts: Account[];
  folders: Folder[];
  itemDefs: ItemDef[];
  reload: () => Promise<void>;
}) {
  const { t } = useLanguage();
  const token = session.token;
  const isAdmin = session.profile.isAdmin;
  const [error, setError] = useState('');
  const [newAppName, setNewAppName] = useState('');
  const [accountForm, setAccountForm] = useState({
    address: '', imapHost: '', imapPort: 993, smtpHost: '', smtpPort: 587, password: '',
  });
  const [folderName, setFolderName] = useState('');
  const [itemForm, setItemForm] = useState({ name: '', type: 'text', options: '' });
  const [ruleForm, setRuleForm] = useState({ field: 'from', op: 'contains', value: '', folderId: '', status: '' });
  const [grantForm, setGrantForm] = useState({ subjectId: '', level: 1 });
  const [pullLogs, setPullLogs] = useState<{ id: string; kind: string; reason: string; createdAt: string }[]>([]);
  const [settings, setSettings] = useState<{ mailNotificationEnabled: boolean; trashRetentionDays: number; storageCap: number }>();
  const run = async (action: () => Promise<unknown>) => {
    try { await action(); await reload(); } catch (error) { setError(String(error)); }
  };
  useEffect(() => {
    if (!isAdmin) return;
    void api<typeof settings>('/mail/settings', token).then(setSettings).catch(() => undefined);
  }, [isAdmin, token]);
  useEffect(() => {
    if (!application) return;
    void api<{ logs: typeof pullLogs }>(`/mail/applications/${application.id}/pull-logs`, token)
      .then((result) => setPullLogs(result.logs)).catch(() => setPullLogs([]));
  }, [application, token]);

  return <div className="stack">
    {error && <p role="alert">{error}</p>}
    {isAdmin && <div className="panel stack">
      <h3>{t('j4NewApplication')}</h3>
      <div className="inline">
        <input value={newAppName} onChange={(event) => setNewAppName(event.target.value)} />
        <button type="button" onClick={() => void run(async () => {
          await api('/mail/applications', token, json('POST', {
            name: newAppName, description: '', customStatuses: [],
            htmlAllowed: true, attachmentsAllowed: true, keepAttachments: true,
          }));
          setNewAppName('');
        })}>{t('j4Create')}</button>
      </div>
      <small>{applications.length} {t('j4Applications')}</small>
    </div>}
    {application && <>
      <div className="panel stack">
        <h3>{t('j4Accounts')}</h3>
        {accounts.map((account) => <div key={account.id} className="inline spread">
          <span>{account.address} ({account.imapHost}:{account.imapPort}) — {account.lastPullStatus ?? '-'}
            {account.failStreak ? ` ×${account.failStreak}` : ''}</span>
          <span className="inline">
            <button type="button" onClick={() => void run(async () => {
              await api(`/mail/applications/${application.id}/accounts/${account.id}/test-imap`, token, json('POST'));
            })}>{t('j4TestImap')}</button>
            <button type="button" onClick={() => void run(async () => {
              await api(`/mail/applications/${application.id}/accounts/${account.id}/test-smtp`, token, json('POST'));
            })}>{t('j4TestSmtp')}</button>
            <button type="button" onClick={() => void run(async () => {
              await api(`/mail/applications/${application.id}/accounts/${account.id}`, token, json('DELETE'));
            })}>{t('j4Delete')}</button>
          </span>
        </div>)}
        <div className="inline">
          <input placeholder="address" value={accountForm.address}
            onChange={(event) => setAccountForm({ ...accountForm, address: event.target.value })} />
          <input placeholder="imap host" value={accountForm.imapHost}
            onChange={(event) => setAccountForm({ ...accountForm, imapHost: event.target.value })} />
          <input placeholder="smtp host" value={accountForm.smtpHost}
            onChange={(event) => setAccountForm({ ...accountForm, smtpHost: event.target.value })} />
          <input placeholder="password" type="password" value={accountForm.password}
            onChange={(event) => setAccountForm({ ...accountForm, password: event.target.value })} />
          <button type="button" onClick={() => void run(async () => {
            await api(`/mail/applications/${application.id}/accounts`, token, json('POST', {
              address: accountForm.address, displayName: '',
              imapHost: accountForm.imapHost, imapPort: accountForm.imapPort, imapEncryption: 'ssl',
              imapAuthUser: accountForm.address,
              smtpHost: accountForm.smtpHost, smtpPort: accountForm.smtpPort, smtpEncryption: 'starttls',
              smtpAuthUser: accountForm.address, imapPassword: accountForm.password,
            }));
          })}>{t('j4AddAccount')}</button>
        </div>
      </div>
      <div className="panel stack">
        <h3>{t('j4Folders')}</h3>
        {folders.map((folder) => <div key={folder.id} className="inline spread">
          <span>{folder.name} ({folder.threadCount})</span>
          {folder.kind === 'custom' && <button type="button" onClick={() => void run(async () => {
            await api(`/mail/applications/${application.id}/folders/${folder.id}`, token, json('DELETE'));
          })}>{t('j4Delete')}</button>}
        </div>)}
        <div className="inline">
          <input value={folderName} onChange={(event) => setFolderName(event.target.value)} />
          <button type="button" onClick={() => void run(async () => {
            await api(`/mail/applications/${application.id}/folders`, token, json('POST', { name: folderName }));
            setFolderName('');
          })}>{t('j4Create')}</button>
        </div>
      </div>
      <div className="panel stack">
        <h3>{t('j4Items')}</h3>
        {itemDefs.map((def) => <div key={def.id}>{def.name} ({def.type})</div>)}
        <div className="inline">
          <input placeholder={t('j4ItemName')} value={itemForm.name}
            onChange={(event) => setItemForm({ ...itemForm, name: event.target.value })} />
          <select value={itemForm.type} onChange={(event) => setItemForm({ ...itemForm, type: event.target.value })}>
            <option value="text">text</option><option value="choice">choice</option><option value="member">member</option>
          </select>
          <input placeholder={t('j4ItemOptions')} value={itemForm.options}
            onChange={(event) => setItemForm({ ...itemForm, options: event.target.value })} />
          <button type="button" onClick={() => void run(async () => {
            await api(`/mail/applications/${application.id}/item-defs`, token, json('POST', {
              name: itemForm.name, type: itemForm.type,
              options: itemForm.options.split(',').map((value) => value.trim()).filter(Boolean),
            }));
          })}>{t('j4Create')}</button>
        </div>
      </div>
      <div className="panel stack">
        <h3>{t('j4SortRule')}</h3>
        <div className="inline">
          <select value={ruleForm.field} onChange={(event) => setRuleForm({ ...ruleForm, field: event.target.value })}>
            <option value="from">from</option><option value="to">to</option>
            <option value="subject">subject</option><option value="body">body</option>
          </select>
          <select value={ruleForm.op} onChange={(event) => setRuleForm({ ...ruleForm, op: event.target.value })}>
            <option value="contains">contains</option><option value="equals">equals</option>
          </select>
          <input value={ruleForm.value} onChange={(event) => setRuleForm({ ...ruleForm, value: event.target.value })} />
          <select value={ruleForm.folderId} onChange={(event) => setRuleForm({ ...ruleForm, folderId: event.target.value })}>
            <option value=""></option>
            {folders.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
          </select>
          <button type="button" onClick={() => void run(async () => {
            await api(`/mail/applications/${application.id}/sort-rules`, token, json('POST', {
              conditions: { match: 'all', clauses: [{ field: ruleForm.field, op: ruleForm.op, value: ruleForm.value }] },
              actions: { ...(ruleForm.folderId ? { folderId: ruleForm.folderId } : {}),
                ...(ruleForm.status ? { status: ruleForm.status } : {}) },
              enabled: true,
            }));
          })}>{t('j4Create')}</button>
        </div>
      </div>
      {isAdmin && <div className="panel stack">
        <h3>{t('j4Grants')}</h3>
        <div className="inline">
          <input placeholder="user id" value={grantForm.subjectId}
            onChange={(event) => setGrantForm({ ...grantForm, subjectId: event.target.value })} />
          <input type="number" min={0} max={15} value={grantForm.level}
            onChange={(event) => setGrantForm({ ...grantForm, level: Number(event.target.value) })} />
          <button type="button" onClick={() => void run(async () => {
            await api(`/mail/applications/${application.id}/grants`, token, json('POST', {
              subjectType: 'user', subjectId: grantForm.subjectId, level: grantForm.level,
            }));
          })}>{t('j4Save')}</button>
        </div>
        <small>{t('j4GrantHint')}</small>
      </div>}
      <div className="panel stack">
        <h3>{t('j4PullLogs')}</h3>
        {pullLogs.slice(0, 20).map((log) => <div key={log.id}>
          <small>{new Date(log.createdAt).toLocaleString()} · {log.kind} · {log.reason}</small></div>)}
        {!pullLogs.length && <small>{t('j4NoLogs')}</small>}
      </div>
    </>}
    {isAdmin && settings && <div className="panel stack">
      <h3>{t('j4TenantSettings')}</h3>
      <label><input type="checkbox" checked={settings.mailNotificationEnabled}
        onChange={(event) => setSettings({ ...settings, mailNotificationEnabled: event.target.checked })} />
        {t('j4MailNotification')}</label>
      <label>{t('j4TrashRetention')}<input type="number" value={settings.trashRetentionDays}
        onChange={(event) => setSettings({ ...settings, trashRetentionDays: Number(event.target.value) })} /></label>
      <label>{t('j4StorageCap')}<input type="number" value={settings.storageCap}
        onChange={(event) => setSettings({ ...settings, storageCap: Number(event.target.value) })} /></label>
      <button type="button" onClick={() => void run(async () => {
        await api('/mail/settings', token, json('PUT', settings));
      })}>{t('j4Save')}</button>
    </div>}
  </div>;
}

type RecordMailThread = {
  threadId: string; applicationId: string; subject: string; status: string;
  messages: { messageId: string; direction: string; from: MailAddress; to: MailAddress[];
    subject: string; receivedAt: string | null; sentAt: string | null; matched: boolean }[];
};

export function RecordMailPanel({ session, appId, recordId, onOpenMail }: {
  session: Session;
  appId: string;
  recordId: string;
  onOpenMail?: (target: MailTarget) => void;
}) {
  const { t } = useLanguage();
  const [items, setItems] = useState<{ messageId: string; threadId: string; applicationId: string;
    subject: string; from: MailAddress; receivedAt: string | null; transferredAt: string }[]>([]);
  const [emailAddresses, setEmailAddresses] = useState<string[]>([]);
  const [threads, setThreads] = useState<RecordMailThread[]>([]);
  useEffect(() => {
    void api<{ items: typeof items; emailAddresses: string[]; threads: RecordMailThread[] }>(
      `/records/${recordId}/mail?appId=${appId}`, session.token)
      .then((result) => {
        setItems(result.items);
        setEmailAddresses(result.emailAddresses ?? []);
        setThreads(result.threads ?? []);
      })
      .catch(() => { setItems([]); setEmailAddresses([]); setThreads([]); });
  }, [session.token, appId, recordId]);
  if (!items.length && !threads.length && !emailAddresses.length) return null;
  return <section className="panel stack" aria-label={t('j4Mail')}>
    {items.length > 0 && <>
      <h2>{t('j4TransferredMail')}</h2>
      {items.map((item) => <div key={item.messageId} className="inline spread">
        <span>{item.subject || t('j4NoSubject')} — {addressText(item.from)}</span>
        {onOpenMail && <button type="button" onClick={() => onOpenMail({
          applicationId: item.applicationId, threadId: item.threadId,
        })}>{t('j4OpenMail')}</button>}
      </div>)}
    </>}
    {threads.length > 0 && <>
      <h2>{t('j4RelatedMail')}</h2>
      {threads.map((thread) => <div key={thread.threadId} className="stack">
        <div className="inline spread">
          <strong>{thread.subject || t('j4NoSubject')}</strong>
          {onOpenMail && <button type="button" onClick={() => onOpenMail({
            applicationId: thread.applicationId, threadId: thread.threadId,
          })}>{t('j4OpenMail')}</button>}
        </div>
        {thread.messages.map((message) => <small key={message.messageId}
          style={message.matched ? { fontWeight: 600 } : undefined}>
          {message.direction} · {addressText(message.from)} → {message.to.map(addressText).join(', ')}
          {' · '}{((message.receivedAt ?? message.sentAt) &&
            new Date((message.receivedAt ?? message.sentAt) as string).toLocaleString()) || ''}
        </small>)}
      </div>)}
    </>}
    {emailAddresses.length > 0 && onOpenMail && <div>
      <button type="button" onClick={() => onOpenMail({ composeTo: emailAddresses.join(', ') })}>
        {t('j4ComposeToRecord')}</button>
    </div>}
  </section>;
}
