import { useLanguage, type Translate } from './i18n';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import {
  DndContext, KeyboardSensor, PointerSensor, closestCenter, useDraggable, useDroppable,
  useSensor, useSensors,
} from '@dnd-kit/core';
import { formatMemberTimestamp, api, ApiError, appPath, download, json, message, response, type AppSummary, type Session } from './api';
import { PostBody, type TopicEmbed } from './portal';
import { AppGlyph, AppIconPicker } from './app-icon';
import { ThreadSummaryBox } from './ai-tools';
import { RichTextEditor, RichTextValue } from './rich-text';
import { AppIcon, Avatar, Button, EmptyState, Field, FileUpload, IconButton, Modal, Textarea, TextInput } from './design-system/components';
import { IconSettings } from './design-system/icons';

export interface SpaceRow {
  id: string;
  name: string;
  category: string | null;
  description: string;
  visibility: 'public' | 'members-only';
  coverRef: string | null;
  portalMultiTopic: boolean;
  lockMembership: boolean;
  onlyAdminsCreateApps: boolean;
  searchExcluded: boolean;
  status: string;
  deletedAt: string | null;
  createdBy: string;
}

export interface SpaceSummary extends SpaceRow {
  myRole: 'admin' | 'member' | null;
  memberSubjects: number;
  appCount: number;
}

interface SpaceMemberRow {
  id: string;
  subjectKind: 'user' | 'organization' | 'group';
  subjectId: string;
  role: 'admin' | 'member';
  includeDescendants: boolean;
  label: string;
}

interface SpaceTopic {
  id: string;
  title: string;
  isDefault: boolean;
  createdBy: string;
}

interface SpacePostAttachment {
  fileId: string;
  name: string;
  contentType: string;
  bytes: number;
}

interface SpacePost {
  id: string;
  authorId: string;
  authorEmail: string;
  authorName?: string | null;
  body: string;
  embeds: TopicEmbed[];
  attachments: SpacePostAttachment[];
  createdAt: string;
  updatedAt: string;
  reactions: { userId: string; emoji: string; mine: boolean }[];
}

interface SpaceDetail {
  space: SpaceRow;
  members: SpaceMemberRow[];
  apps: { id: string; code: string; name: string; icon: string | null; sortOrder: number | null }[];
  topics: SpaceTopic[];
  access: {
    canEnter: boolean;
    isSpaceAdmin: boolean;
    isTenantAdmin: boolean;
    canManageMetadata: boolean;
    matchedSubjects: { subjectKind: string; subjectId: string; role: string }[];
  };
}

interface DirectoryData {
  users: { id: string; email: string; name?: string | null }[];
  organizations: { id: string; name: string }[];
  groups: { id: string; name: string }[];
}

interface DeletedSpace extends SpaceRow {
  appCount: number;
  restoreDeadline: string;
  restorable: boolean;
}

const PRESET_COLORS: Record<string, string> = {
  ocean: 'linear-gradient(120deg,#0e5a8a,#2f9e8f)',
  forest: 'linear-gradient(120deg,#1e5631,#6aa84f)',
  sunset: 'linear-gradient(120deg,#b3541e,#e0a458)',
  slate: 'linear-gradient(120deg,#3a4356,#6b7686)',
  sakura: 'linear-gradient(120deg,#c86b98,#e8b4c8)',
};
const REACTION_EMOJI = ['👍', '❤️', '🎉', '👀'];

function useCoverUrl(spaceId: string, coverRef: string | null, token: string) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (coverRef !== 'upload') { setUrl(undefined); return; }
    let live = true;
    let objectUrl: string | undefined;
    void response('/spaces/' + spaceId + '/cover', token).then(async (result) => {
      objectUrl = URL.createObjectURL(await result.blob());
      if (live) setUrl(objectUrl);
    }).catch(() => undefined);
    return () => { live = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [spaceId, coverRef, token]);
  return url;
}

function SpaceBanner({ spaceId, coverRef, token, height }: { spaceId: string; coverRef: string | null; token: string; height?: number }) {
  const coverUrl = useCoverUrl(spaceId, coverRef, token);
  /* R3 §2.3 (M-31): no cover configured -> no banner area at all,
     not even a placeholder band. */
  if (!coverRef) return null;
  const preset = coverRef?.startsWith('preset:') ? coverRef.slice(7) : null;
  const style = coverUrl
    ? { backgroundImage: 'url(' + coverUrl + ')', backgroundSize: 'cover', backgroundPosition: 'center', height: height ?? 64 }
    : { background: PRESET_COLORS[preset ?? 'slate'] ?? PRESET_COLORS.slate, height: height ?? 64 };
  return <div className="space-banner" style={style} aria-hidden="true" />;
}


interface SpaceTemplateSummary {
  id: string; name: string; appCount: number;
  apps: { sourceAppId: string; code: string; name: string }[];
  space: { name: string; visibility: string };
}
interface SpaceTemplateBuild {
  space: { id: string; name: string };
  apps: { appId: string; code: string; name: string }[];
  convertedFields: { appCode: string; fieldName: string; reason: string }[];
  droppedActions: { appCode: string; actionName: string }[];
  strippedAssignees: { appCode: string; count: number }[];
  resetSettings: string[];
}

function SpaceTemplatesPanel({ token, openSpace, canCreate = true }: {
  token: string; openSpace: (id: string) => void; canCreate?: boolean;
}) {
  const { t } = useLanguage();
  const [templates, setTemplates] = useState<SpaceTemplateSummary[]>([]);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  async function load() {
    try { setTemplates(await api<SpaceTemplateSummary[]>('/space-templates', token)); }
    catch (caught) { setError(message(caught)); }
  }
  useEffect(() => { void load(); }, []);
  async function createSpace(event: FormEvent<HTMLFormElement>, template: SpaceTemplateSummary) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    try {
      const built = await api<SpaceTemplateBuild>('/space-templates/' + template.id + '/create-space', token,
        json('POST', { name: data.get('name') }));
      const notes = [
        ...built.convertedFields.map((field) => `${field.appCode}.${field.fieldName}: ${field.reason}`),
        ...built.droppedActions.map((action) => t('f1TemplateDroppedAction', { app: action.appCode, action: action.actionName })),
        ...built.strippedAssignees.map((entry) => t('f1TemplateStrippedAssignees', { app: entry.appCode, count: entry.count })),
        ...built.resetSettings,
      ];
      setNotice(t('f1SpaceCreatedFromTemplate', { name: built.space.name, apps: built.apps.length }) + (notes.length ? ' ' + notes.join(' ') : ''));
      openSpace(built.space.id);
    } catch (caught) { setError(message(caught)); }
  }
  if (!templates.length && !error) return null;
  return <section aria-label={t('f1SpaceTemplates')} className="stack">
    <h3>{t('f1SpaceTemplates')}</h3>
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p className="muted">{notice}</p>}
    {templates.map((template) => <div className="panel stack" key={template.id}>
      <div className="inline spread"><strong>{template.name}</strong>
        <small className="muted">{t('f1TemplateSummaryMeta', { count: template.appCount, space: template.space.name })}</small></div>
      {canCreate && <form className="inline" onSubmit={(event) => void createSpace(event, template)}>
        <label>{t('f1NewSpaceName')} <input name="name" required maxLength={120} /></label>
        <button className="primary">{t('f1CreateSpace')}</button>
      </form>}
      <div className="inline">
        <button type="button" onClick={() => void (async () => {
          const name = window.prompt(t('f1RenameTemplatePrompt'), template.name);
          if (!name) return;
          try {
            await api('/space-templates/' + template.id, token, json('PATCH', { name }));
            await load();
          } catch (caught) { setError(message(caught)); }
        })()}>{t('f1Rename')}</button>
        <button type="button" onClick={() => void (async () => {
          if (!window.confirm(t('f1ConfirmDeleteTemplate'))) return;
          try {
            await api('/space-templates/' + template.id, token, { method: 'DELETE' });
            await load();
          } catch (caught) { setError(message(caught)); }
        })()}>{t('f1Delete')}</button>
      </div>
    </div>)}
  </section>;
}

export function SpacesSection({ session, openSpace }: { session: Session; openSpace: (id: string) => void }) {
  const { t } = useLanguage();
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const { token } = session;
  /* Same B3 residual gate as the portal space list: guests and the
     sample guest never see a space-creation entry (server denies). */
  const canCreateSpace = !session.profile.guest && !session.profile.sampleGuest;
  useEffect(() => {
    void api<SpaceSummary[]>('/spaces', token).then(setSpaces).catch((error) => setError(message(error)));
  }, []);
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    try {
      const created = await api<SpaceSummary>('/spaces', token, json('POST', {
        name: data.get('name'), visibility: data.get('visibility'),
      }));
      setCreating(false);
      openSpace(created.id);
    } catch (error) {
      setError(message(error));
    }
  }
  return <section aria-label={t('f1Space')} className="stack">
    <div className="inline spread"><h2>{t('f1Space')}</h2>
      {canCreateSpace && <button type="button" className="primary" onClick={() => setCreating(!creating)}>{t(creating ? 'f1Cancel' : 'f1NewSpace')}</button>}</div>
    {error && <p className="error" role="alert">{error}</p>}
    {creating && canCreateSpace && <form className="panel stack" onSubmit={(event) => void create(event)}>
      <label>{t('f1Name')}<input name="name" required maxLength={120} /></label>
      <label>{t('f1Visibility')}<select name="visibility" defaultValue="public">
        <option value="public">{t('f1PublicSpace')}</option>
        <option value="members-only">{t('f1PrivateSpace')}</option>
      </select></label>
      <button className="primary">{t('f1CreateSpace')}</button>
    </form>}
    <div className="app-grid">{spaces.map((space) => (
      <button className="app-card" key={space.id} onClick={() => openSpace(space.id)}>
        <span style={{ display: 'block', width: '100%' }}><SpaceBanner spaceId={space.id} coverRef={space.coverRef} token={token} height={40} /></span>
        <span><strong>{space.name}</strong>
          <small>{t('f1SpaceSummaryMeta', { visibility: t(space.visibility === 'members-only' ? 'f1MembersOnly' : 'f1Public'), apps: space.appCount, members: space.memberSubjects })}</small></span>
      </button>))}</div>
    {!spaces.length && !error && <p className="muted">{t('f1NoJoinableSpacesWithApps')}</p>}
    <SpaceTemplatesPanel token={token} openSpace={openSpace} canCreate={canCreateSpace} />
  </section>;
}

export function DeletedSpaces({ session }: { session: Session }) {
  const { language, t } = useLanguage();
  const [items, setItems] = useState<DeletedSpace[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const { token } = session;
  async function load() {
    setItems(await api<DeletedSpace[]>('/admin/deleted-spaces', token));
  }
  useEffect(() => { void load().catch(() => undefined); }, []);
  if (!items.length && !notice) return null;
  async function act(id: string, action: 'restore' | 'purge') {
    setError(''); setNotice('');
    try {
      await api('/spaces/' + id + '/' + action, token, json('POST', {}));
      setNotice(action === 'restore' ? t('f1SpaceRestored') : t('f1SpacePurged'));
      await load();
    } catch (error) {
      setError(message(error));
    }
  }
  return <section aria-label={t('f1DeletedSpaces')} className="stack">
    <h2>{t('f1DeletedSpaces')}</h2>
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <ul className="plain stack">{items.map((item) => <li className="inline" key={item.id}>
      <strong>{item.name}</strong>
      <span className="muted">{t('f1DeletedSpaceMeta', { apps: item.appCount, date: new Date(item.restoreDeadline).toLocaleDateString(language === 'zh' ? 'zh-CN' : 'ja-JP') })}</span>
      <button type="button" disabled={!item.restorable} onClick={() => void act(item.id, 'restore')}>{t('f1Restore')}</button>
      <button type="button" onClick={() => void act(item.id, 'purge')}>{t('f1DeletePermanently')}</button>
    </li>)}</ul>
  </section>;
}


interface DeletedAppRow {
  id: string;
  code: string;
  name: string;
  deletedAt: string | null;
  spaceId: string | null;
  restoreDeadline: string | null;
  restorable: boolean;
}

interface PurgeTaskRow {
  id: string;
  appId: string;
  status: string;
  step: string | null;
  error: string | null;
  createdAt: string;
}

const purgeActive = (task?: PurgeTaskRow) => Boolean(task
  && ['PENDING', 'RUNNING', 'VERIFYING'].includes(task.status));

// Q11: the application recycle bin. Restore enforces the same 14-day
// database-clock window the API presents (restoreDeadline/restorable);
// permanent deletion runs as a purge task whose state machine is shown
// inline (queued / current step / failure with retry).
export function DeletedApps({ session }: { session: Session }) {
  const { t } = useLanguage();
  const [items, setItems] = useState<DeletedAppRow[]>([]);
  const [tasks, setTasks] = useState<Record<string, PurgeTaskRow>>({});
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [targetSpace, setTargetSpace] = useState<Record<string, string>>({});
  const [spaceConflict, setSpaceConflict] = useState<Record<string, boolean>>({});
  const [confirmPurge, setConfirmPurge] = useState<Record<string, boolean>>({});
  // D2: permanent deletion requires typing the application name, and
  // a dependency refusal lists the referencing applications.
  const [purgeName, setPurgeName] = useState<Record<string, string>>({});
  const [purgeProblems, setPurgeProblems] = useState<Record<string,
    { appName: string; dependency: string; fieldId?: string }[]>>({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const { token } = session;

  async function loadTasks(appId: string) {
    const rows = await api<PurgeTaskRow[]>('/apps/' + appId + '/purge-tasks', token);
    if (rows.length) setTasks((current) => ({ ...current, [appId]: rows[0]! }));
  }
  async function load() {
    const rows = await api<DeletedAppRow[]>('/apps?bin=true', token);
    setItems(rows);
    for (const row of rows) void loadTasks(row.id).catch(() => undefined);
  }
  useEffect(() => { void load().catch(() => undefined); }, []);
  useEffect(() => {
    if (!Object.values(tasks).some(purgeActive)) return;
    const timer = setInterval(() => { void load().catch(() => undefined); }, 3000);
    return () => clearInterval(timer);
  }, [tasks]);

  if (!items.length && !notice) return null;

  async function restore(id: string, extra: Record<string, unknown> = {}) {
    setError(''); setNotice('');
    try {
      await api('/apps/' + id + '/lifecycle', token, json('POST', { action: 'restore', ...extra }));
      setNotice(t('f1AppRestored'));
      setSpaceConflict((current) => ({ ...current, [id]: false }));
      await load();
    } catch (cause) {
      const text = message(cause);
      setError(text);
      if (/space is deleted/i.test(text)) {
        setSpaceConflict((current) => ({ ...current, [id]: true }));
        if (!spaces.length) {
          const rows = await api<SpaceSummary[]>('/spaces', token).catch(() => []);
          setSpaces(rows.filter((space) => space.status === 'active'));
        }
      }
    }
  }

  async function purge(id: string) {
    setError(''); setNotice('');
    setPurgeProblems((current) => ({ ...current, [id]: [] }));
    try {
      const task = await api<PurgeTaskRow>('/apps/' + id + '/purge-tasks', token, json('POST', {}));
      setTasks((current) => ({ ...current, [id]: task }));
      setConfirmPurge((current) => ({ ...current, [id]: false }));
      setNotice(t('f1PurgeScheduled'));
    } catch (cause) {
      // D2: a dependency refusal names the referencing applications
      // so the user can sever them first, not just "check failed".
      if (cause instanceof ApiError && Array.isArray(cause.body.problems)) {
        setPurgeProblems((current) => ({
          ...current,
          [id]: cause.body.problems as { appName: string; dependency: string; fieldId?: string }[],
        }));
      }
      setError(message(cause));
    }
  }

  async function drive(id: string, action: 'execute' | 'retry') {
    const task = tasks[id];
    if (!task) return;
    setError(''); setNotice('');
    try {
      const row = await api<PurgeTaskRow>('/apps/' + id + '/purge-tasks/' + task.id + '/' + action, token, json('POST', {}));
      setTasks((current) => ({ ...current, [id]: row }));
      if (row.status === 'COMPLETED') {
        setNotice(t('f1AppPurged'));
        await load();
      }
    } catch (cause) {
      setError(message(cause));
      void loadTasks(id).catch(() => undefined);
    }
  }

  const remainingDays = (item: DeletedAppRow) => item.restoreDeadline
    ? Math.max(0, Math.ceil((Date.parse(item.restoreDeadline) - Date.now()) / 86400_000)) : 0;

  return <section aria-label={t('f1DeletedApps')} className="stack">
    <h2>{t('f1DeletedApps')}</h2>
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <ul className="plain stack">{items.map((item) => {
      const task = tasks[item.id];
      return <li className="stack" key={item.id}>
        <div className="inline">
          <strong>{item.name}</strong>
          <span className="muted">{item.code}</span>
          {item.restorable
            ? <span className="muted">{t('f1RestoreDeadline', { days: remainingDays(item), date: new Date(item.restoreDeadline!).toLocaleDateString() })}</span>
            : <span className="muted">{t('f1RestoreExpired')}</span>}
          <button type="button" disabled={!item.restorable || purgeActive(task)} onClick={() => void restore(item.id)}>{t('f1Restore')}</button>
          {!confirmPurge[item.id]
            ? <button type="button" disabled={purgeActive(task)} onClick={() => setConfirmPurge((c) => ({ ...c, [item.id]: true }))}>{t('f1DeletePermanently')}</button>
            : <span className="inline">
              <input type="text" aria-label={t('f1PurgeTypeName')} placeholder={item.name}
                value={purgeName[item.id] ?? ''}
                onChange={(event) => setPurgeName((c) => ({ ...c, [item.id]: event.target.value }))} />
              <button type="button" disabled={purgeName[item.id] !== item.name}
                onClick={() => void purge(item.id)}>{t('f1ConfirmPurging')}</button>
              <button type="button" onClick={() => setConfirmPurge((c) => ({ ...c, [item.id]: false }))}>{t('f1Cancel')}</button>
            </span>}
        </div>
        {(purgeProblems[item.id]?.length ?? 0) > 0 && <div className="stack" role="alert">
          <span>{t('f1PurgeBlockedBy')}</span>
          <ul className="plain">{purgeProblems[item.id]!.map((problem, index) => <li key={index}>
            {problem.appName} · {problem.dependency}{problem.fieldId ? ' · ' + problem.fieldId : ''}
          </li>)}</ul>
        </div>}
        {spaceConflict[item.id] && <div className="inline">
          <span className="muted">{t('f1RestoreOrphanedApp')}</span>
          <select aria-label={t('f1TargetSpace')} value={targetSpace[item.id] ?? ''}
            onChange={(event) => setTargetSpace((c) => ({ ...c, [item.id]: event.target.value }))}>
            <option value="">{t('f1ChooseSpace')}</option>
            {spaces.map((space) => <option key={space.id} value={space.id}>{space.name}</option>)}
          </select>
          <button type="button" disabled={!targetSpace[item.id]}
            onClick={() => void restore(item.id, { targetSpaceId: targetSpace[item.id] })}>{t('f1RestoreIntoSpace')}</button>
          <button type="button" onClick={() => void restore(item.id, { detachFromSpace: true })}>{t('f1RestoreWithoutSpace')}</button>
        </div>}
        {task && <div className="inline">
          <span className="muted">{t('f1Purge')} {task.status}{task.step ? t('f1PurgeStep', { step: task.step }) : ''}</span>
          {task.error && <span className="error">{task.error}</span>}
          {task.status === 'PENDING' && <button type="button" onClick={() => void drive(item.id, 'execute')}>{t('f1RunNow')}</button>}
          {(task.status === 'FAILED_RETRYABLE' || task.status === 'MANUAL') && <>
            <button type="button" onClick={() => void drive(item.id, 'retry')}>{t('f1Retry')}</button>
            {task.status === 'FAILED_RETRYABLE' && <button type="button" onClick={() => void drive(item.id, 'execute')}>{t('f1RunNow')}</button>}
          </>}
        </div>}
      </li>;
    })}</ul>
  </section>;
}

interface MovePrecheck {
  appId: string;
  fromSpaceId: string | null;
  toSpaceId: string | null;
  aclImpact: { boundaryGaining: number; boundaryLosing: number; basis: string };
  apiTokenIssuers: { userId: string; email: string; activeTokens: number }[];
  inboundReferences: { appId: string; appName: string }[];
}

async function runMove(t: Translate, token: string, appId: string, targetSpaceId: string | null, expectedSpaceId: string | null) {
  const precheck = await api<MovePrecheck>('/apps/' + appId + '/move-space/precheck', token,
    json('POST', { targetSpaceId }));
  const lines = [
    t('f1MoveBoundaryImpact', { losing: precheck.aclImpact.boundaryLosing, gaining: precheck.aclImpact.boundaryGaining }),
    precheck.aclImpact.basis,
  ];
  if (precheck.apiTokenIssuers.length) {
    lines.push(t('f1MoveActiveTokens', {
      issuers: precheck.apiTokenIssuers.map((issuer) => issuer.email + ' (' + issuer.activeTokens + ')').join(', '),
    }));
  }
  if (precheck.inboundReferences.length) {
    lines.push(t('f1MoveReferencedBy', {
      apps: precheck.inboundReferences.map((ref) => ref.appName).join(', '),
    }));
  }
  if (!window.confirm(lines.join('\n') + '\n\n' + t('f1ConfirmMoveApp'))) return false;
  await api('/apps/' + appId + '/move-space', token, json('POST', {
    targetSpaceId, expectedSpaceId, moveId: crypto.randomUUID(),
  }));
  return true;
}

/** R4-06: insert an application view (record list or chart) into a topic post. */
function EmbedPicker({ token, apps, onAdd }: {
  token: string; apps: { id: string; name: string }[]; onAdd: (embed: TopicEmbed) => void;
}) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const [appId, setAppId] = useState('');
  const [kind, setKind] = useState<'record-list' | 'chart'>('record-list');
  const [target, setTarget] = useState('');
  const [views, setViews] = useState<{ id: string; name?: string }[]>([]);
  const [charts, setCharts] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    if (!appId) { setViews([]); setCharts([]); return; }
    void api<{ views?: { id: string; name?: string }[] }>(appPath(appId), token)
      .then((app) => setViews(app.views ?? [])).catch(() => setViews([]));
    void api<{ id: string; name: string }[]>(appPath(appId) + '/charts', token)
      .then(setCharts).catch(() => setCharts([]));
  }, [appId]);
  if (!open) return <button type="button" onClick={() => setOpen(true)}>{t('f1InsertAppView')}</button>;
  return <div className="panel stack">
    <div className="inline">
      <label>{t('f1Application')}<select value={appId} onChange={(event) => { setAppId(event.target.value); setTarget(''); }}>
        <option value="">{t('f1Select')}</option>
        {apps.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
      </select></label>
      <label>{t('f1SearchType')}<select value={kind} onChange={(event) => setKind(event.target.value as 'record-list' | 'chart')}>
        <option value="record-list">{t('viewRecords')}</option>
        <option value="chart">{t('f1TabCharts')}</option>
      </select></label>
      {kind === 'record-list'
        ? <label>{t('viewsTab')}<select value={target} onChange={(event) => setTarget(event.target.value)}>
            <option value="">{t('f1DefaultView')}</option>
            {views.map((view) => <option key={view.id} value={view.id}>{view.name ?? view.id}</option>)}
          </select></label>
        : <label>{t('f1TabCharts')}<select value={target} onChange={(event) => setTarget(event.target.value)}>
            <option value="">{t('f1Select')}</option>
            {charts.map((chart) => <option key={chart.id} value={chart.id}>{chart.name}</option>)}
          </select></label>}
    </div>
    <div className="inline">
      <button type="button" disabled={!appId || (kind === 'chart' && !target)} onClick={() => {
        onAdd(kind === 'chart'
          ? { kind, appId, chartId: target }
          : { kind, appId, ...(target ? { viewId: target } : {}) });
        setOpen(false); setAppId(''); setTarget('');
      }}>{t('f1Insert')}</button>
      <button type="button" onClick={() => setOpen(false)}>{t('f1Cancel')}</button>
    </div>
  </div>;
}

/* ---------- B3: app creation wizard (R3 §2.4, M-34).
   Step 1 asks only for the name; the app code is generated up front
   (the create API requires one and has no server-side generator, so
   the R3 fallback applies: a safe candidate value the user may
   override in step 2's advanced section, with conflict retries). */
function generateAppCode(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  return 'app-' + Array.from(bytes).map((byte) => alphabet[byte % alphabet.length]).join('');
}

function CreateAppWizard({ token, spaceId, spaceName, spaceVisibility, onCancel, onDesign, onDone }: {
  token: string; spaceId: string;
  spaceName?: string;
  spaceVisibility?: 'public' | 'members-only';
  onCancel: () => void;
  onDesign: (appId: string) => void;
  onDone: () => void;
}) {
  const { t } = useLanguage();
  const [step, setStep] = useState(1);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [icon, setIcon] = useState<string | null>(null);
  const [code, setCode] = useState(generateAppCode);
  const [codeEdited, setCodeEdited] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<AppSummary>();
  const [audiencePrompt, setAudiencePrompt] = useState(false);
  const [createdOutside, setCreatedOutside] = useState(false);
  async function create(placement: 'space' | 'outside' | 'restricted' = 'space') {
    // M-3 (contract 4.4): a members-only space cannot honour the
    // workspace-wide default. The choice is presented BEFORE anything is
    // submitted -- never inferred from the inherited space context. The
    // server refuses an unconfirmed create as a backstop (409
    // SPACE_AUDIENCE_CONFLICT, handled in the catch below).
    if (placement === 'space' && spaceVisibility === 'members-only') {
      setAudiencePrompt(true);
      return;
    }
    setBusy(true);
    setError('');
    let candidate = code;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const app = await api<AppSummary>('/apps', token, json('POST', {
          name: name.trim(), code: candidate,
          ...(icon ? { icon } : {}),
          ...(placement === 'outside' ? {} : { spaceId }),
          ...(placement === 'restricted' ? { acceptRestrictedSpacePlacement: true } : {}),
        }));
        if (description.trim()) {
          await api(appPath(app.id) + '/settings', token, json('PATCH', {
            description: description.trim(),
          })).catch(() => undefined);
        }
        setCreated(app);
        setCreatedOutside(placement === 'outside');
        setStep(3);
        setBusy(false);
        return;
      } catch (reason) {
        if (reason instanceof ApiError && reason.status === 409
          && (reason.body as { code?: string } | undefined)?.code === 'SPACE_AUDIENCE_CONFLICT') {
          setAudiencePrompt(true);
          setBusy(false);
          return;
        }
        const text = message(reason);
        if (!codeEdited && attempt < 3) {
          candidate = generateAppCode();
          setCode(candidate);
          continue;
        }
        setError(codeEdited && /code|unique|exist|duplicate/i.test(text)
          ? t('spWizCodeTaken') : text || t('spWizCreateFailed'));
        setBusy(false);
        return;
      }
    }
  }
  return <div className="stack sb-space">
    <div className="sb-space-title"><h1>{t('spWizTitle')}</h1></div>
    <p className="muted" aria-label={t('spWizTitle')}>
      {[t('spWizStepName'), t('spWizStepDetail'), t('spWizStepDone')].map((label, index) =>
        <span key={label}>{index > 0 ? ' › ' : ''}{step === index + 1 ? <strong>{label}</strong> : label}</span>)}
    </p>
    {error && <p className="error" role="alert">{error}</p>}
    {step === 1 && <div className="stack">
      <Field label={t('f1NewAppName')} required>
        <TextInput value={name} onChange={(event) => setName(event.target.value)}
          maxLength={120} autoFocus />
      </Field>
      <div className="inline">
        <Button disabled={!name.trim()} onClick={() => setStep(2)}>{t('spWizNext')}</Button>
        <Button variant="text" onClick={onCancel}>{t('f1Cancel')}</Button>
      </div>
    </div>}
    {step === 2 && audiencePrompt && <div className="warning" role="alert">
      <p>{t('spWizAudienceWarn')}</p>
      <div className="inline">
        <Button disabled={busy} onClick={() => { setAudiencePrompt(false); void create('outside'); }}>{t('spWizAudienceOutside')}</Button>
        <Button variant="secondary" disabled={busy} onClick={() => { setAudiencePrompt(false); void create('restricted'); }}>{t('spWizAudienceRestrict')}</Button>
        <Button variant="text" disabled={busy} onClick={() => setAudiencePrompt(false)}>{t('entryCancel')}</Button>
      </div>
    </div>}
    {step === 2 && <div className="stack">
      <Field label={t('spWizDescLabel')}>
        <Textarea value={description} onChange={(event) => setDescription(event.target.value)}
          maxLength={4000} rows={3} />
      </Field>
      <Field label={t('b9AppIcon')}>
        <AppIconPicker value={icon} onChange={setIcon} />
      </Field>
      <div>
        <button type="button" className="sb-textlink" aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen(!advancedOpen)}>{t('spWizAdvanced')}</button>
        {advancedOpen && <div className="stack" style={{ marginTop: 8 }}>
          <Field label={t('spWizCodeLabel')} help={t('spWizCodeHelp')}>
            <TextInput value={code} onChange={(event) => { setCode(event.target.value); setCodeEdited(true); }}
              pattern="[a-z][a-z0-9_\-]{0,63}" />
          </Field>
        </div>}
      </div>
      <div className="inline">
        <Button disabled={busy} onClick={() => void create()}>{t('spWizCreate')}</Button>
        <Button variant="text" disabled={busy} onClick={() => setStep(1)}>{t('spWizBack')}</Button>
      </div>
    </div>}
    {step === 3 && created && <div className="stack">
      <p role="status"><strong>{t('spWizDoneTitle')}</strong>：{created.name}</p>
      {createdOutside && <p role="status">{t('spWizCreatedOutside')}</p>}
      <div className="inline">
        <Button onClick={() => onDesign(created.id)}>{t('spWizDesign')}</Button>
        {!createdOutside && <Button variant="secondary" onClick={onDone}>{t('spWizToSpace')}</Button>}
      </div>
    </div>}
  </div>;
}

/* ---------- B3: space settings as their own surface (R3 §2.4).
   Six sections behind a sub-navigation; every former sidebar/settings
   control from the old mixed space page has its section here (the
   D-09 migration matrix in REDESIGN-DESIGN §2.4 is the checklist). */
type SpaceSettingsSection = 'basic' | 'members' | 'guests' | 'apps' | 'template' | 'danger';

/** CORE-B9 item 3: one row of the space settings app-order list. The
 * row is both the drag source and the drop target (dnd-kit core only);
 * the up/down buttons give the same reorder without a pointer drag. */
function SpaceAppOrderRow({ app, index, count, onMove }: {
  app: SpaceDetail['apps'][number]; index: number; count: number;
  onMove: (appId: string, delta: number) => void;
}) {
  const { t } = useLanguage();
  const drag = useDraggable({ id: app.id });
  const drop = useDroppable({ id: app.id });
  const setRefs = (node: HTMLElement | null) => { drag.setNodeRef(node); drop.setNodeRef(node); };
  return <li ref={setRefs} className="sb-orderrow" data-over={drop.isOver || undefined}
    style={drag.transform ? { transform: `translate3d(${drag.transform.x}px, ${drag.transform.y}px, 0)`, zIndex: 2 } : undefined}>
    <button type="button" className="sb-orderhandle" aria-label={t('b9DragHandle')}
      {...drag.listeners} {...drag.attributes}>⠿</button>
    <span className="sb-ordername">{app.name} <small className="muted">{app.code}</small></span>
    <span className="sb-orderbtns">
      <button type="button" disabled={index === 0} aria-label={t('b9MoveUp')}
        onClick={() => onMove(app.id, -1)}>↑</button>
      <button type="button" disabled={index === count - 1} aria-label={t('b9MoveDown')}
        onClick={() => onMove(app.id, 1)}>↓</button>
    </span>
  </li>;
}

function SpaceSettingsPage({ session, detail, directory, myApps, allSpaces, run, backToSpace, leaveSpace, onCreateApp }: {
  session: Session; detail: SpaceDetail; directory?: DirectoryData;
  myApps: (AppSummary & { spaceId?: string | null })[]; allSpaces: SpaceSummary[];
  run: (action: () => Promise<void>, ok?: string) => Promise<void>;
  backToSpace: () => void; leaveSpace: () => void; onCreateApp: () => void;
}) {
  const { t } = useLanguage();
  const { token } = session;
  const { space, access } = detail;
  const [section, setSection] = useState<SpaceSettingsSection>('basic');
  // CORE-B9 item 3: working copy of the space app order; seeded from
  // the detail payload (already sort_order-ordered by the API) and
  // re-seeded whenever the parent reloads the detail.
  const [orderedApps, setOrderedApps] = useState(detail.apps);
  useEffect(() => { setOrderedApps(detail.apps); }, [detail]);
  const orderSensors = useSensors(useSensor(PointerSensor), useSensor(KeyboardSensor));
  const orderDirty = orderedApps.some((app, index) => app.id !== detail.apps[index]?.id);
  function moveOrderedApp(appId: string, delta: number) {
    setOrderedApps((current) => {
      const index = current.findIndex((app) => app.id === appId);
      const target = index + delta;
      if (index < 0 || target < 0 || target >= current.length) return current;
      const next = [...current];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved!);
      return next;
    });
  }
  const [lockMembership, setLockMembership] = useState(space.lockMembership);
  const [onlyAdmins, setOnlyAdmins] = useState(space.onlyAdminsCreateApps);
  const [moveInAppId, setMoveInAppId] = useState('');
  const [moveOutAppId, setMoveOutAppId] = useState('');
  const [moveOutTarget, setMoveOutTarget] = useState('');
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteName, setDeleteName] = useState('');
  if (!access.canManageMetadata) {
    return <div className="stack sb-space">
      <EmptyState kind="no-permission" title={t('spNoPermissionTitle')} />
      <div><Button variant="secondary" onClick={backToSpace}>{t('spBackToSpace')}</Button></div>
    </div>;
  }
  async function uploadCover(file: File) {
    const dataBase64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    await api('/spaces/' + space.id + '/cover', token, json('POST', { contentType: file.type, dataBase64 }));
  }
  const sections: { id: SpaceSettingsSection; label: string }[] = [
    { id: 'basic', label: t('spSectionBasic') },
    { id: 'members', label: t('spSectionMembers') },
    { id: 'guests', label: t('spSectionGuests') },
    { id: 'apps', label: t('spSectionApps') },
    { id: 'template', label: t('spSectionTemplate') },
    { id: 'danger', label: t('spSectionDanger') },
  ];
  return <div className="stack sb-space">
    <div className="sb-space-title">
      <h1>{t('spSettings')}</h1>
      <span className="sb-pubspacer" />
      <Button variant="text" onClick={backToSpace}>{t('spBackToSpace')}</Button>
    </div>
    <div className="sb-settings-layout">
      <nav className="sb-settings-nav" aria-label={t('spSettings')}>
        {sections.map((item) => <button type="button" key={item.id}
          className="sb-settings-navitem" aria-current={section === item.id ? 'page' : undefined}
          onClick={() => setSection(item.id)}>{item.label}</button>)}
      </nav>
      <div className="sb-settings-main">
        {section === 'basic' && <section className="stack" aria-label={t('spSectionBasic')}>
          <form className="stack" onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            void run(async () => {
              const coverRef = data.get('coverRef');
              await api('/spaces/' + space.id, token, json('PATCH', {
                name: data.get('name'), visibility: data.get('visibility'),
                category: String(data.get('category') ?? '').trim() || null,
                description: String(data.get('description') ?? ''),
                portalMultiTopic: data.has('multiTopic'),
                searchExcluded: data.has('searchExcluded'),
                ...(coverRef === 'upload' ? {} : { coverRef: coverRef === '' ? null : coverRef }),
              }));
            }, t('f1SpaceSettingsSaved'));
          }}>
            <label>{t('f1Name')}<input name="name" defaultValue={space.name} required maxLength={120} /></label>
            <label>{t('b9SpaceDescription')}<Textarea name="description" defaultValue={space.description ?? ''} maxLength={2000} rows={3} /></label>
            <label>{t('b3cCategory')}<input name="category" defaultValue={space.category ?? ''} maxLength={60} /></label>
            <fieldset className="stack">
              <legend>{t('f1Visibility')}</legend>
              <label className="option"><input type="radio" name="visibility" value="public"
                defaultChecked={space.visibility === 'public'} /> {t('f1Public')}</label>
              <label className="option"><input type="radio" name="visibility" value="members-only"
                defaultChecked={space.visibility === 'members-only'} /> {t('f1MembersOnly')}</label>
              <p className="muted">{t('spVisibilityHelp')}</p>
            </fieldset>
            <label className="option"><input type="checkbox" name="multiTopic" defaultChecked={space.portalMultiTopic} /> {t('f1MultipleTopics')}</label>
            <label className="option"><input type="checkbox" name="searchExcluded" defaultChecked={space.searchExcluded} /> {t('n4SearchExcluded')}</label>
            <label>{t('spCoverPreset')}<select name="coverRef" defaultValue={space.coverRef ?? ''}>
              <option value="">{t('f1None')}</option>
              {Object.keys(PRESET_COLORS).map((preset) => <option key={preset} value={'preset:' + preset}>{preset}</option>)}
              {space.coverRef === 'upload' && <option value="upload">{t('f1CurrentCoverImage')}</option>}
            </select></label>
            <div><button className="primary">{t('f1SaveSettings')}</button></div>
          </form>
          <div className="stack">
            <span>{t('f1CoverImage')}</span>
            <FileUpload buttonLabel={t('spFileSelect')} files={[]} multiple={false}
              acceptTypes="image/png,image/jpeg,image/webp"
              onSelectFiles={(files) => { const file = files[0]; if (file) void run(async () => { await uploadCover(file); }, t('f1CoverUpdated')); }} />
            <small className="muted">{t('f1UploadCoverImage')}</small>
          </div>
        </section>}
        {section === 'members' && <section className="stack" aria-label={t('spSectionMembers')}>
          <table className="sb-settings-table">
            <tbody>{detail.members.map((member) => <tr key={member.id}>
              <td>{member.label} <small className="muted">{member.subjectKind === 'user' ? '' : t(member.subjectKind === 'organization' ? 'f1Organization' : 'f1Group')}{member.role === 'admin' ? t('f1RoleAdminTag') : ''}{member.includeDescendants ? t('f1IncludeSuborgsTag') : ''}</small></td>
              <td>{access.isSpaceAdmin && <button type="button" onClick={() => void run(async () => {
                await api('/spaces/' + space.id + '/members/' + member.subjectKind + '/' + member.subjectId, token, json('DELETE'));
              })}>{t('f1Delete')}</button>}</td>
            </tr>)}</tbody>
          </table>
          {!detail.members.length && <p className="muted">{t('spNoMembers')}</p>}
          {access.isSpaceAdmin && directory && <AddMemberForm directory={directory} onAdd={async (body) => {
            await run(async () => {
              await api('/spaces/' + space.id + '/members', token, json('POST', body));
            }, t('f1MemberAddedNotice'));
          }} />}
          <form className="stack" onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              await api('/spaces/' + space.id, token, json('PATCH', { lockMembership }));
            }, t('f1SpaceSettingsSaved'));
          }}>
            <label className="option"><input type="checkbox" checked={lockMembership}
              onChange={(event) => setLockMembership(event.target.checked)} /> {t('f1LockMembers')}</label>
            <div><button>{t('f1SaveSettings')}</button></div>
          </form>
        </section>}
        {section === 'guests' && <section className="stack" aria-label={t('spSectionGuests')}>
          <p className="muted">{t('spGuestRules')}</p>
          <GuestsPanel spaceId={space.id} token={token} run={run} />
        </section>}
        {section === 'apps' && <section className="stack" aria-label={t('spSectionApps')}>
          <div><Button variant="secondary" onClick={onCreateApp}>{t('spCreateApp')}</Button></div>
          <DndContext sensors={orderSensors} collisionDetection={closestCenter}
            onDragEnd={(event) => {
              const { active, over } = event;
              if (!over || active.id === over.id) return;
              setOrderedApps((current) => {
                const from = current.findIndex((app) => app.id === active.id);
                const to = current.findIndex((app) => app.id === over.id);
                if (from < 0 || to < 0) return current;
                const next = [...current];
                const [moved] = next.splice(from, 1);
                next.splice(to, 0, moved!);
                return next;
              });
            }}>
            <ul className="plain stack sb-orderlist">{orderedApps.map((app, index) =>
              <SpaceAppOrderRow key={app.id} app={app} index={index} count={orderedApps.length}
                onMove={moveOrderedApp} />)}
            </ul>
          </DndContext>
          {!detail.apps.length && <p className="muted">{t('f1NoSpaceApps')}</p>}
          <p className="muted">{t('spAppsReorderNote')}</p>
          {orderDirty && <div><button type="button" className="primary" onClick={() => {
            void run(async () => {
              await api('/spaces/' + space.id + '/apps/order', token, json('PATCH', {
                appIds: orderedApps.map((app) => app.id),
              }));
            }, t('b9AppOrderSaved'));
          }}>{t('b9AppOrderSave')}</button></div>}
          <form className="stack" onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              await api('/spaces/' + space.id, token, json('PATCH', { onlyAdminsCreateApps: onlyAdmins }));
            }, t('f1SpaceSettingsSaved'));
          }}>
            <label className="option"><input type="checkbox" checked={onlyAdmins}
              onChange={(event) => setOnlyAdmins(event.target.checked)} /> {t('f1OnlyAdminsCreateApps')}</label>
            <div><button>{t('f1SaveSettings')}</button></div>
          </form>
          <div className="stack">
            <label>{t('f1MoveExistingApp')}
              <select value={moveInAppId} onChange={(event) => setMoveInAppId(event.target.value)}>
                <option value="">{t('f1ChooseApp')}</option>
                {myApps.filter((app) => app.spaceId !== space.id)
                  .map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
              </select></label>
            <div><button type="button" disabled={!moveInAppId} onClick={() => {
              const app = myApps.find((item) => item.id === moveInAppId);
              if (!app) return;
              void run(async () => {
                if (await runMove(t, token, app.id, space.id, app.spaceId ?? null)) setMoveInAppId('');
              }, t('f1AppMovedToSpace'));
            }}>{t('f1ReviewMove')}</button></div>
          </div>
          <div className="stack">
            <label>{t('f1Application')}
              <select value={moveOutAppId} onChange={(event) => setMoveOutAppId(event.target.value)}>
                <option value="">{t('f1ChooseApp')}</option>
                {detail.apps.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
              </select></label>
            <label>{t('f1MoveTo')}
              <select value={moveOutTarget} onChange={(event) => setMoveOutTarget(event.target.value)}>
                <option value="">{t('f1TenantNoSpace')}</option>
                {allSpaces.filter((item) => item.id !== space.id)
                  .map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select></label>
            <div><button type="button" disabled={!moveOutAppId} onClick={() => {
              void run(async () => {
                if (await runMove(t, token, moveOutAppId, moveOutTarget === '' ? null : moveOutTarget, space.id)) {
                  setMoveOutAppId('');
                }
              }, t('f1AppMoved'));
            }}>{t('f1ReviewMove')}</button></div>
          </div>
        </section>}
        {section === 'template' && <section className="stack" aria-label={t('spSectionTemplate')}>
          <form className="stack" onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            void run(async () => {
              const result = await api<{ skippedApps: { name: string }[] }>('/space-templates', token,
                json('POST', { spaceId: space.id, name: data.get('templateName') }));
              if (result.skippedApps.length) {
                throw new Error(t('f1TemplateSavedWithSkips', {
                  apps: result.skippedApps.map((entry) => entry.name).join(', '),
                }));
              }
            }, t('f1SpaceTemplateSaved'));
          }}>
            <label>{t('f1SaveSpaceTemplate')} <input name="templateName" required maxLength={120} placeholder={t('f1TemplateName')} /></label>
            <p className="muted">{t('f1SpaceTemplateHelp')}</p>
            <div><button>{t('f1CreateTemplate')}</button></div>
          </form>
        </section>}
        {section === 'danger' && <section className="stack" aria-label={t('spSectionDanger')}>
          <h3 style={{ color: 'var(--sb-danger-text)' }}>{t('f1DangerZone')}</h3>
          {space.status === 'active' && <>
            <div><Button variant="danger" onClick={() => { setDeleteName(''); setDeleteOpen(true); }}>{t('f1DeleteSpace')}</Button></div>
            <small className="muted">{t('f1DeleteSpaceHelp')}</small>
          </>}
          <Modal open={deleteOpen} title={t('f1DeleteSpace')} onClose={() => setDeleteOpen(false)}
            closeLabel={t('f1Cancel')}
            footer={<>
              <Button variant="text" onClick={() => setDeleteOpen(false)}>{t('f1Cancel')}</Button>
              <Button variant="danger" disabled={deleteName !== space.name} onClick={() => {
                setDeleteOpen(false);
                void run(async () => {
                  await api('/spaces/' + space.id, token, json('DELETE'));
                  leaveSpace();
                });
              }}>{t('f1DeleteSpace')}</Button>
            </>}>
            <div className="stack">
              <p>{t('spDeleteConfirmBody', { name: space.name })}</p>
              <Field label={t('spDeleteConfirmLabel')}>
                <TextInput value={deleteName} onChange={(event) => setDeleteName(event.target.value)} />
              </Field>
            </div>
          </Modal>
        </section>}
      </div>
    </div>
  </div>;
}

export function SpacePage({ session, spaceId, back, openApp, openAppDesigner }: {
  session: Session; spaceId: string; back: () => void; openApp: (id: string) => void;
  openAppDesigner?: (id: string) => void;
}) {
  const { t } = useLanguage();
  const [detail, setDetail] = useState<SpaceDetail>();
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [directory, setDirectory] = useState<DirectoryData>();
  const [activeTopic, setActiveTopic] = useState<string>();
  const [posts, setPosts] = useState<SpacePost[]>([]);
  const [draft, setDraft] = useState('');
  const [embeds, setEmbeds] = useState<TopicEmbed[]>([]);
  const [pendingFiles, setPendingFiles] = useState<{ id: string; name: string }[]>([]);
  const [myApps, setMyApps] = useState<(AppSummary & { spaceId?: string | null })[]>([]);
  const [allSpaces, setAllSpaces] = useState<SpaceSummary[]>([]);
  const [embedApps, setEmbedApps] = useState<{ id: string; name: string }[]>([]);
  const [view, setView] = useState<'workspace' | 'settings'>('workspace');
  const [composerOpen, setComposerOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const { token, profile } = session;
  async function load() {
    const next = await api<SpaceDetail>('/spaces/' + spaceId, token);
    setDetail(next);
    setActiveTopic((current) => current ?? next.topics.find((topic) => topic.isDefault)?.id ?? next.topics[0]?.id);
  }
  useEffect(() => { void load().catch((error) => setLoadError(message(error))); }, [spaceId]);
  useEffect(() => {
    if (detail?.access.canManageMetadata) {
      void api<DirectoryData>('/spaces/directory', token).then(setDirectory).catch(() => undefined);
      void api<(AppSummary & { spaceId?: string | null })[]>('/apps', token).then(setMyApps).catch(() => undefined);
      void api<SpaceSummary[]>('/spaces', token).then(setAllSpaces).catch(() => undefined);
    }
    if (detail?.access.canEnter) {
      void api<{ id: string; name: string }[]>('/apps', token).then(setEmbedApps).catch(() => undefined);
    }
  }, [detail?.access.canManageMetadata, detail?.access.canEnter]);
  const topic = detail?.topics.find((item) => item.id === activeTopic) ?? detail?.topics[0];
  useEffect(() => {
    setPendingFiles([]);
    if (!detail?.access.canEnter || !topic) { setPosts([]); return; }
    void api<SpacePost[]>('/spaces/' + spaceId + '/topics/' + topic.id + '/posts', token)
      .then(setPosts).catch(() => setPosts([]));
  }, [detail?.access.canEnter, topic?.id]);
  if (!detail) return <div className="stack"><button type="button" onClick={back}>{t('f1BackToPortal')}</button>
    {loadError ? <p className="error" role="alert">{t('f1SpaceNotAvailable')}</p>
      : <p className="muted">{t('f1Loading')}</p>}</div>;
  const { space, access } = detail;
  async function run(action: () => Promise<void>, ok?: string) {
    setError(''); setNotice('');
    try { await action(); if (ok) setNotice(ok); await load(); } catch (error) { setError(message(error)); }
  }
  async function reloadPosts() {
    if (!topic) return;
    setPosts(await api<SpacePost[]>('/spaces/' + spaceId + '/topics/' + topic.id + '/posts', token));
  }
  async function postMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!topic || !draft.trim()) return;
    setError('');
    try {
      await api('/spaces/' + spaceId + '/topics/' + topic.id + '/posts', token,
        json('POST', {
          body: draft, ...(embeds.length ? { embeds } : {}),
          ...(pendingFiles.length ? { attachmentIds: pendingFiles.map((file) => file.id) } : {}),
        }));
      setDraft('');
      setEmbeds([]);
      setPendingFiles([]);
      await reloadPosts();
    } catch (error) { setError(message(error)); }
  }
  async function stageFiles(files: File[]) {
    if (!topic || !files.length) return;
    setError('');
    try {
      for (const file of files) {
        if (pendingFiles.length >= 10) break;
        const result = await response(
          '/spaces/' + spaceId + '/topics/' + topic.id + '/files?'
            + new URLSearchParams({ name: file.name, type: file.type }),
          token, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
        const created = await result.json() as { id: string; name: string };
        setPendingFiles((current) => [...current, { id: created.id, name: created.name }]);
      }
    } catch (error) { setError(message(error)); }
  }
  function addEmbed(embed: TopicEmbed) {
    const index = embeds.length;
    setEmbeds([...embeds, embed]);
    setDraft((current) => current + '<p>[[suzubase-embed:' + index + ']]</p>');
  }
  function removeEmbed(index: number) {
    setEmbeds(embeds.filter((_, i) => i !== index));
    setDraft((current) => current.replace(/\[\[suzubase-embed:(\d+)\]\]/g, (whole, digits: string) => {
      const value = Number(digits);
      if (value === index) return '';
      return value > index ? '[[suzubase-embed:' + (value - 1) + ']]' : whole;
    }));
  }
  const ownMemberRow = detail.members.find((member) => member.subjectKind === 'user' && member.subjectId === profile.userId);
  /* R3 §2.3/§2.4: app creation follows the real server rule — space
     admins only when the space restricts creation, otherwise the
     tenant-level creation capability decides. */
  const canCreateApp = access.canEnter && !profile.guest && !profile.sampleGuest && (space.onlyAdminsCreateApps
    ? access.isSpaceAdmin
    : (access.canManageMetadata || profile.isAdmin || profile.canCreateApps || profile.allowAppCreation));
  /* R3 §3.6 (D-22): the sample guest is server-denied space posting
     (2.2.1 rules), so the composer entry is not presented to them;
     real space guests post through their membership and keep it. */
  const canPost = access.canEnter && !profile.sampleGuest;
  if (wizardOpen) return <CreateAppWizard token={token} spaceId={spaceId} spaceName={space.name} spaceVisibility={space.visibility}
    onCancel={() => setWizardOpen(false)}
    onDesign={(appId) => { setWizardOpen(false); (openAppDesigner ?? openApp)(appId); }}
    onDone={() => { setWizardOpen(false); void load(); }} />;
  if (view === 'settings') return <>
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <SpaceSettingsPage session={session} detail={detail}
      directory={directory} myApps={myApps} allSpaces={allSpaces} run={run}
      backToSpace={() => setView('workspace')} leaveSpace={back}
      onCreateApp={() => setWizardOpen(true)} />
  </>;
  return <div className="stack sb-space">
    <SpaceBanner spaceId={space.id} coverRef={space.coverRef} token={token} height={110} />
    <div className="sb-space-title">
      <h1>{space.name}</h1>
      <span className="muted">{t(space.visibility === 'members-only' ? 'f1MembersOnly' : 'f1Public')}{space.status === 'deleted' ? t('f1SpaceDeletedTag') : ''}</span>
      <span className="sb-pubspacer" />
      {access.canManageMetadata && <IconButton label={t('spSettings')}
        onClick={() => setView('settings')}><IconSettings size={20} /></IconButton>}
    </div>
    {space.description && <p className="sb-space-desc">{space.description}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!access.canEnter && <div className="panel stack">
      <p>{t('f1SpaceAdminHelp')}</p>
      {access.isTenantAdmin && space.visibility === 'members-only' && <div className="inline">
        <button type="button" className="primary" onClick={() => void run(async () => {
          await api('/spaces/' + spaceId + '/elevate', token, json('POST', {}));
        }, t('f1ElevatedJoinedNotice'))}>{t('f1JoinElevatedSpace')}</button>
        {ownMemberRow && <button type="button" onClick={() => void run(async () => {
          await api('/spaces/' + spaceId + '/elevate', token, json('DELETE'));
        }, t('f1ElevationRevokedNotice'))}>{t('f1RevokeElevation')}</button>}
      </div>}
    </div>}
    {access.canEnter && <>
      <section className="stack" aria-label={t('f1Application')}>
        <div className="sb-space-secthead"><h2>{t('f1Application')}</h2>
          {canCreateApp && <Button variant="secondary" onClick={() => setWizardOpen(true)}>{t('spCreateApp')}</Button>}</div>
        {detail.apps.length ? <ul className="plain sb-space-apps">{detail.apps.map((app) => <li key={app.id}>
          <button type="button" className="sb-space-approw" onClick={() => openApp(app.id)}>
            <AppGlyph icon={app.icon} name={app.name} size={30} />
            <span>{app.name}</span>
          </button></li>)}</ul>
          : <EmptyState kind="not-created" title={t('spNoAppsTitle')} description={t('spNoAppsHelp')}
            action={canCreateApp ? { label: t('spCreateApp'), onClick: () => setWizardOpen(true) } : undefined} />}
      </section>
      <section className="stack" aria-label={t('f1Topics')}>
        <div className="sb-space-secthead"><h2>{t('spPostsSection')}</h2></div>
        {space.portalMultiTopic && <div className="inline" role="tablist" aria-label={t('f1Topics')}>
          {detail.topics.map((item) => <button type="button" role="tab" key={item.id} aria-selected={topic?.id === item.id}
            onClick={() => setActiveTopic(item.id)}>{item.isDefault && item.title === 'General' ? t('f1GeneralTopic') : item.title}</button>)}
          {access.isSpaceAdmin && <form className="inline" onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            void run(async () => {
              await api('/spaces/' + spaceId + '/topics', token, json('POST', { title: data.get('title') }));
            });
          }}><input name="title" required maxLength={200} placeholder={t('f1NewTopic')} /><button type="submit">{t('f1AddTopic')}</button></form>}
        </div>}
        {topic && <>
          {!canPost ? null
          : !composerOpen ? <button type="button" className="sb-composer-entry" onClick={() => setComposerOpen(true)}>
            <Avatar name={profile.displayName ?? profile.email} userId={profile.userId} size={28} />
            <span>{t('spComposerEntry')}</span>
          </button>
          : <form className="panel stack" onSubmit={(event) => void postMessage(event)}>
            <RichTextEditor id={'space-post-' + topic.id} html={draft} disabled={false} translate={t} onChange={setDraft} />
            {embeds.length > 0 && <ul className="plain inline">
              {embeds.map((embed, index) => <li key={index}>
                <span className="badge">{t(embed.kind === 'chart' ? 'f1TabCharts' : 'viewRecords')} · {embed.appId.slice(0, 8)}…</span>
                <button type="button" onClick={() => removeEmbed(index)}>{t('f1Delete')}</button></li>)}
            </ul>}
            <EmbedPicker token={token} apps={embedApps} onAdd={addEmbed} />
            <div className="stack">
              <span>{t('f1AttachmentsLimit', { count: pendingFiles.length, max: 10 })}</span>
              <FileUpload buttonLabel={t('spFileSelect')} files={[]}
                disabled={pendingFiles.length >= 10}
                onSelectFiles={(files) => void stageFiles(files)} />
              {pendingFiles.length > 0 && <ul className="plain inline">
                {pendingFiles.map((file) => <li key={file.id}>
                  <span className="badge">📎 {file.name}</span>
                  <button type="button" onClick={() => setPendingFiles((current) =>
                    current.filter((item) => item.id !== file.id))}>{t('f1Delete')}</button></li>)}
              </ul>}
            </div>
            <div className="inline"><button className="primary" disabled={!draft.trim()}>{t('f1Post')}</button>
              <NotifyPicker detail={detail} topicId={topic.id} token={token} />
              <button type="button" onClick={() => setComposerOpen(false)}>{t('f1Cancel')}</button></div>
          </form>}
          {posts.length ? <ul className="plain sb-postlist">{posts.map((post) => <li className="sb-post" key={post.id}>
            <PostBody session={session} spaceId={spaceId} post={post} openApp={openApp} />
            <small className="muted">{post.authorName ?? post.authorEmail} · {formatMemberTimestamp(post.createdAt, profile)}</small>
            {post.attachments?.length > 0 && <ul className="plain inline">{post.attachments.map((file) => <li key={file.fileId}>
              <button type="button" onClick={() => void download(
                '/spaces/' + spaceId + '/topics/' + topic.id + '/posts/' + post.id + '/files/' + file.fileId,
                token, file.name).catch((error) => setError(message(error)))}>📎 {file.name}</button>
            </li>)}</ul>}
            <div className="inline">
              {REACTION_EMOJI.map((emoji) => {
                const mine = post.reactions.some((reaction) => reaction.emoji === emoji && reaction.mine);
                const count = post.reactions.filter((reaction) => reaction.emoji === emoji).length;
                return <button type="button" key={emoji} aria-pressed={mine} onClick={() => {
                  void (async () => {
                    await api('/spaces/' + spaceId + '/topics/' + topic.id + '/posts/' + post.id + '/reactions', token,
                      json('POST', { emoji }));
                    await reloadPosts();
                  })().catch((error) => setError(message(error)));
                }}>{emoji}{count ? ' ' + count : ''}</button>;
              })}
              {(post.authorId === profile.userId || access.canManageMetadata) && <button type="button" onClick={() => void run(async () => {
                await api('/spaces/' + spaceId + '/topics/' + topic.id + '/posts/' + post.id, token, json('DELETE'));
                await reloadPosts();
              })}>{t('f1Delete')}</button>}
            </div>
          </li>)}</ul>
          : <EmptyState kind="not-created" title={t('spNoPostsTitle')} description={t('spNoPostsHelp')}
            action={canPost ? { label: t('spComposerEntry'), onClick: () => setComposerOpen(true) } : undefined} />}
          {<ThreadSummaryBox session={session} spaceId={spaceId} topicId={topic.id} />}
        </>}
      </section>
      <section className="stack" aria-label={t('f1Members')}>
        <div className="sb-space-secthead"><h2>{t('f1Members')}</h2>
          <span className="muted">{t('spMemberCount', { count: detail.members.length })}</span></div>
        <div className="sb-avatar-row">
          {detail.members.slice(0, 8).map((member) => <span key={member.id} title={member.label}>
            <Avatar name={member.label} userId={member.subjectId} size={30} /></span>)}
          {detail.members.length > 8 && <span className="muted">+{detail.members.length - 8}</span>}
        </div>
        <div><button type="button" className="sb-textlink" aria-expanded={membersOpen}
          onClick={() => setMembersOpen(!membersOpen)}>{membersOpen ? t('spMembersHide') : t('spMembersView')}</button></div>
        {membersOpen && <ul className="plain stack">{detail.members.map((member) => <li className="inline" key={member.id}>
          <span>{member.label} <small className="muted">{member.subjectKind === 'user' ? '' : t(member.subjectKind === 'organization' ? 'f1Organization' : 'f1Group')}{member.role === 'admin' ? t('f1RoleAdminTag') : ''}{member.includeDescendants ? t('f1IncludeSuborgsTag') : ''}</small></span>
        </li>)}</ul>}
        {space.visibility === 'public' && !ownMemberRow && !space.lockMembership &&
          <div><button type="button" onClick={() => void run(async () => {
            await api('/spaces/' + spaceId + '/join', token, json('POST', {}));
          }, t('f1SpaceJoinedNotice'))}>{t('f1JoinSpace')}</button></div>}
        {ownMemberRow && <div><button type="button" onClick={() => void run(async () => {
          await api('/spaces/' + spaceId + '/leave', token, json('POST', {}));
        }, t('f1SpaceLeftNotice'))}>{t('f1LeaveSpace')}</button></div>}
      </section>
    </>}
  </div>;
}

interface GuestMembershipRow { userId: string; email: string; displayName: string; status: string }
interface GuestInvitationRow { id: string; email: string; expiresAt: string }
interface GuestListData { guestAccess: boolean; memberships: GuestMembershipRow[]; invitations: GuestInvitationRow[] }

function GuestsPanel({ spaceId, token, run }: {
  spaceId: string; token: string;
  run: (action: () => Promise<void>, notice?: string) => Promise<void>;
}) {
  const { t } = useLanguage();
  const [data, setData] = useState<GuestListData>();
  const [link, setLink] = useState('');
  const [error, setError] = useState('');
  async function load() {
    setData(await api<GuestListData>('/spaces/' + spaceId + '/guests', token));
  }
  useEffect(() => { void load().catch((reason) => setError(message(reason))); }, [spaceId]);
  if (!data) return <section className="panel stack"><h2>{t('f1Guest')}</h2>{error
    ? <p className="error" role="alert">{error}</p> : <p className="muted">{t('f1Loading')}</p>}</section>;
  return <section className="panel stack">
    <h2>{t('f1Guest')}</h2>
    <label className="option"><input type="checkbox" checked={data.guestAccess} onChange={(event) => {
      const enabled = event.target.checked;
      void run(async () => {
        await api('/spaces/' + spaceId + '/guests/access', token, json('PATCH', { enabled }));
        await load();
      }, t(enabled ? 'f1GuestAccessEnabled' : 'f1GuestAccessDisabled'));
    }} /> {t('f1AllowGuests')}</label>
    <p className="muted">{t('f1GuestAccessHelp')}</p>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      void run(async () => {
        const invitation = await api<{ token: string; expiresAt: string }>(
          '/spaces/' + spaceId + '/guests/invitations', token, json('POST', { email: form.get('email') }));
        setLink(location.origin + location.pathname + '#guest-accept=' + invitation.token);
        await load();
      }, t('f1GuestInvitationCreated'));
    }}>
      <label>{t('f1GuestEmail')}<input name="email" type="email" required /></label>
      <button type="submit">{t('f1CreateInvitation')}</button>
    </form>
    {link && <label>{t('f1InvitationLink')} <input readOnly value={link}
      onFocus={(event) => event.target.select()} /></label>}
    {data.memberships.length > 0 && <ul className="plain stack">{data.memberships.map((member) => <li className="inline" key={member.userId}>
      <span>{member.email} <small className="muted">{member.status}</small></span>
      {member.status === 'active' && <button type="button" onClick={() => void run(async () => {
        await api('/spaces/' + spaceId + '/guests/' + member.userId, token, json('DELETE'));
        await load();
      }, t('f1GuestAccessRevoked'))}>{t('f1Revoke')}</button>}
    </li>)}</ul>}
    {data.invitations.length > 0 && <div className="stack">
      <h3>{t('f1PendingInvitations')}</h3>
      <ul className="plain stack">{data.invitations.map((invitation) => <li key={invitation.id}>
        {invitation.email} <small className="muted">{t('f1ExpiresDate', { date: new Date(invitation.expiresAt).toLocaleDateString() })}</small></li>)}</ul>
    </div>}
  </section>;
}

function AddMemberForm({ directory, onAdd }: {
  directory: DirectoryData;
  onAdd: (body: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useLanguage();
  const [kind, setKind] = useState<'user' | 'organization' | 'group'>('user');
  const subjects = kind === 'user' ? directory.users.map((user) => ({ id: user.id, label: user.name ?? user.email }))
    : kind === 'organization' ? directory.organizations.map((org) => ({ id: org.id, label: org.name }))
      : directory.groups.map((group) => ({ id: group.id, label: group.name }));
  return <form className="stack" onSubmit={(event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void onAdd({
      subjectKind: kind, subjectId: data.get('subjectId'), role: data.get('role'),
      includeDescendants: kind === 'organization' && data.has('descendants'),
    });
  }}>
    <label>{t('f1SearchType')}<select value={kind} onChange={(event) => setKind(event.target.value as typeof kind)}>
      <option value="user">{t('f1User')}</option><option value="organization">{t('f1Organization')}</option><option value="group">{t('f1Group')}</option>
    </select></label>
    <label>{t('f1PermissionSubject')} <select name="subjectId" required>
      {subjects.map((subject) => <option key={subject.id} value={subject.id}>{subject.label}</option>)}
    </select></label>
    <label>{t('f1Role')} <select name="role" defaultValue="member">
      <option value="member">{t('f1Members')}</option><option value="admin">{t('f1SpaceAdmin')}</option>
    </select></label>
    {kind === 'organization' && <label className="option"><input type="checkbox" name="descendants" /> {t('f1IncludeSuborgs')}</label>}
    <button type="submit">{t('f1AddMember')}</button>
  </form>;
}

function NotifyPicker({ detail, topicId, token }: { detail: SpaceDetail; topicId: string; token: string }) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [notice, setNotice] = useState('');
  const userMembers = detail.members.filter((member) => member.subjectKind === 'user');
  if (!userMembers.length) return null;
  return <span className="inline">
    <button type="button" onClick={() => setOpen(!open)}>{t('f1NotifyMembers')}</button>
    {open && <span className="inline">
      {userMembers.map((member) => <label className="option" key={member.id}>
        <input type="checkbox" checked={selected.includes(member.subjectId)}
          onChange={(event) => setSelected((current) => event.target.checked
            ? [...current, member.subjectId] : current.filter((id) => id !== member.subjectId))} />
        {member.label}</label>)}
      <button type="button" disabled={!selected.length} onClick={() => {
        void api('/spaces/' + detail.space.id + '/topics/' + topicId + '/notify', token,
          json('POST', { userIds: selected }))
          .then(() => setNotice(t('f1NoticeSent'))).catch((error) => setNotice(message(error)));
      }}>{t('f1SendNotice')}</button>
      {notice && <small role="status">{notice}</small>}
    </span>}
  </span>;
}

export function AppSpaceSettings({ appId, token }: { appId: string; token: string }) {
  const { t } = useLanguage();
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [currentSpaceId, setCurrentSpaceId] = useState<string | null>();
  const [target, setTarget] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    void api<SpaceSummary[]>('/spaces', token).then(setSpaces).catch(() => undefined);
    void api<AppSummary & { spaceId?: string | null }>(appPath(appId), token)
      .then((app) => setCurrentSpaceId(app.spaceId ?? null)).catch(() => undefined);
  }, [appId]);
  async function move() {
    setError(''); setNotice('');
    try {
      const targetId = target === '' ? null : target;
      if (await runMove(t, token, appId, targetId, currentSpaceId ?? null)) {
        setCurrentSpaceId(targetId);
        setNotice(t('f1AppMoved'));
      }
    } catch (error) {
      setError(message(error));
    }
  }
  const current = spaces.find((space) => space.id === currentSpaceId);
  return <section className="panel stack" aria-label={t('f1Space')}>
    <h3>{t('f1Space')}</h3>
    <p className="muted">{t('f1CurrentSpaceLabel', { name: current ? current.name : currentSpaceId === null ? t('f1TenantNoSpace') : t('f1SpaceNotVisible') })}</p>
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <label>{t('f1MoveTo')} <select value={target} onChange={(event) => setTarget(event.target.value)}>
      <option value="">{t('f1TenantNoSpace')}</option>
      {spaces.filter((space) => space.id !== currentSpaceId).map((space) => <option key={space.id} value={space.id}>{space.name}</option>)}
    </select></label>
    <button type="button" onClick={() => void move()}>{t('f1ReviewMove')}</button>
  </section>;
}
