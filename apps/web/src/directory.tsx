import { useLanguage } from './i18n';
import { useEffect, useState, type FormEvent } from 'react';
import { api, appPath, ApiError, json, message, type Session } from './api';
import { AdminInventoryPanel, AppGroupsPanel, AuditLogPanel, IpPolicyPanel, LoginHistoryPanel, OAuthClientsPanel, OAuthGrantsPanel, PermissionOverviewPanel, TokensPanel, UsagePanel } from './tenant-admin-panels';

interface DirectoryMember {
  id: string;
  email: string;
  loginName: string | null;
  displayName: string | null;
  label: string;
  organizationId: string | null;
  disabledAt: string | null;
  isAdmin: boolean;
  canManageRecycleBin: boolean;
  canReadArchivedFields: boolean;
}

export interface DirectoryData {
  settings: { timeZone: string; localDrafts: boolean; allowAppCreation: boolean; passwordMinimum: number; passwordComplexity: boolean; notificationEmailDisabled: boolean };
  members: DirectoryMember[];
  organizations: { id: string; name: string; parentId: string | null }[];
  groups: { id: string; name: string }[];
  groupMembers: { groupId: string; userId: string }[];
}

type Run = (operation: () => Promise<unknown>) => Promise<void>;

function Form({ onSubmit, children, reset = false }: {
  onSubmit: (data: FormData) => Promise<void>; children: React.ReactNode; reset?: boolean;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    void onSubmit(new FormData(form)).then(() => { if (reset) form.reset(); }).catch(() => undefined);
  }
  return <form className="stack" onSubmit={submit}>{children}</form>;
}

type DisablePlan = {
  records: { id: string; appId: string; recordNo: string }[];
  assignments: { id: string; appId: string; appName: string; recordNo: string; revision: number; state: string }[];
};

function MemberEditor({ member, members, organizations, token, run, current }: {
  member: DirectoryMember; members: DirectoryMember[]; organizations: DirectoryData['organizations']; token: string; run: Run; current: string;
}) {
  const { t } = useLanguage();
  const [plan, setPlan] = useState<DisablePlan>();
  const [error, setError] = useState('');
  const path = '/tenant/users/' + member.id;
  async function preview() {
    setError('');
    try { setPlan(await api<DisablePlan>(path + '/disable', token)); }
    catch (error) { setError(message(error)); }
  }
  return <details className="panel">
    <summary>{member.label}{member.isAdmin ? ' · Administrator' : ''}</summary>
    <div className="stack">
      <p>{member.email}{member.loginName && ' · ' + member.loginName}</p>
      <Form onSubmit={(values) => run(() => api(path, token, json('PATCH', {
        ...(String(values.get('name')).trim() && { displayName: values.get('name') }),
        organizationId: values.get('organization') || null,
        canManageRecycleBin: values.has('recycle'), canReadArchivedFields: values.has('archive'),
      })))}>
        <label>{t('f1DisplayName')} <input name="name" defaultValue={member.displayName ?? ''} /></label>
        <label>{t('f1Organization')} <select name="organization" defaultValue={member.organizationId ?? ''}>
          <option value="">{t('f1None')}</option>{organizations.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <label className="option"><input name="recycle" type="checkbox" defaultChecked={member.canManageRecycleBin} /> {t('f1ManageTrash')}</label>
        <label className="option"><input name="archive" type="checkbox" defaultChecked={member.canReadArchivedFields} /> {t('f1ReadArchived')}</label>
        <button>{t('f1SaveMember')}</button>
      </Form>
      {!member.disabledAt && member.id !== current && <>
        <Form reset onSubmit={(data) => run(() => api(path + '/password', token, json('PUT', { password: data.get('password') })))}>
          <label>{t('f1NewPassword')} <input type="password" name="password" required autoComplete="new-password" /></label>
          <button>{t('f1ResetPassword')}</button>
        </Form>
        {error && <p role="alert">{error}</p>}
        {plan ? <section aria-label={t('f1DisableMember')} className="stack">
          {plan.records.length > 0 && <div>
            <p>{t('f1HandoffRecords')}</p>
            <ul>{plan.records.map((record) => <li key={record.id}>{t('viewRecord')} {record.recordNo} · application {record.appId}</li>)}</ul>
          </div>}
          {plan.assignments.map((record) => <Form key={record.id} onSubmit={(data) => run(async () => {
            await api(appPath(record.appId) + '/records/' + record.id + '/workflow/handoff', token, json('POST', {
              revision: record.revision, fromUserId: member.id, toUserId: data.get('recipient'),
            }));
            await preview();
          })}>
            <p>{record.appName} · Record {record.recordNo} · {record.state}</p>
            <label>{t('f1TransferTo')} <select name="recipient" required>
              <option value="">{t('f1ChooseMember')}</option>
              {members.filter(({ id, disabledAt }) => id !== member.id && !disabledAt).map(({ id, label }) =>
                <option key={id} value={id}>{label}</option>)}
            </select></label>
            <button type="submit">{t('f1TransferAssignment')}</button>
          </Form>)}
          <div className="inline">
            <button disabled={!!(plan.records.length || plan.assignments.length)}
              onClick={() => void run(() => api(path + '/disable', token, json('POST'))).catch(() => undefined)}>
              {t('f1ConfirmDisable')} {member.label}
            </button>
            <button onClick={() => setPlan(undefined)}>{t('f1Cancel')}</button>
          </div>
        </section> : <button onClick={() => void preview()}>{t('f1Disable')} {member.label}</button>}
      </>}
    </div>
  </details>;
}

const directoryTabs = {
  "Members": 'f1Members',
  "Organizations": 'f1Organization',
  "Groups": 'f1Group',
  "App groups": 'f1ApplicationGroup',
  "API tokens": 'f1ApiTokens',
  "Login history": 'f1LoginHistory',
  "Audit log": 'f1AuditLog',
  "Permissions": 'f1TabPermissions',
  "IP\u5236\u9650": 'f1IpRestriction',
  "Usage": 'f1Usage',
  "Inventory": 'f1Inventory',
  "OAuth clients": 'f1OAuthClients',
  "Connected apps": 'f1ConnectedApps',
  "Tenant settings": 'f1TenantSettings',
} as const;

export function Directory({ session, back }: { session: Session; back: () => void }) {
  const { t } = useLanguage();
  const [directory, setDirectory] = useState<DirectoryData>();
  const [tab, setTab] = useState<'Members' | 'Organizations' | 'Groups' | 'App groups' | 'API tokens' | 'Login history' | 'Audit log' | 'Permissions' | 'IP制限' | 'Usage' | 'Inventory' | 'OAuth clients' | 'Connected apps' | 'Tenant settings'>('Members');
  const [error, setError] = useState('');
  const [problem, setProblem] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const { token } = session;
  async function refresh() { setDirectory(await api<DirectoryData>('/tenant/directory', token)); }
  useEffect(() => { void refresh().catch((error) => setError(message(error))); }, [token]);
  async function run(operation: () => Promise<unknown>) {
    setBusy(true); setError(''); setNotice(''); setProblem(undefined);
    try {
      await operation();
      await refresh();
      setNotice(t('f1DirectorySaved'));
    } catch (error) {
      setError(message(error));
      if (error instanceof ApiError && (error.status === 409 || Array.isArray(error.body.message))) setProblem(error.body);
      throw error;
    } finally { setBusy(false); }
  }
  const mutate = (path: string, method: string, body?: unknown) => run(() => api('/tenant/' + path, token, json(method, body)));
  const organizations = directory?.organizations ?? [];
  const tree = (parentId: string | null) => organizations.filter((item) => item.parentId === parentId);
  const ordered: { id: string; label: string }[] = [];
  function visit(parent: string | null, depth = 0) {
    for (const item of tree(parent)) {
      ordered.push({ id: item.id, label: '· '.repeat(depth) + item.name });
      visit(item.id, depth + 1);
    }
  }
  visit(null);
  return <section className="panel stack">
    <div className="inline spread"><h1>{t('f1UserDirectory')}</h1><button onClick={back}>{t('f1BackToApps')}</button></div>
    <nav className="tabs" aria-label={t('f1DirectorySettings')}>{(['Members', 'Organizations', 'Groups', 'App groups', 'API tokens', 'Login history', 'Audit log', 'Permissions', 'IP制限', 'Usage', 'Inventory', 'OAuth clients', 'Connected apps', 'Tenant settings'] as const)
      .map((item) => <button key={item} aria-current={item === tab ? 'page' : undefined} onClick={() => setTab(item)}>{t(directoryTabs[item])}</button>)}</nav>
    {notice && <p role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {problem !== undefined && <pre>{JSON.stringify(problem, null, 2)}</pre>}
    {directory && <fieldset disabled={busy} className="stack">
      {tab === 'Members' && <>
        <details><summary>{t('f1AddMember')}</summary>
          <Form reset onSubmit={(data) => mutate('users', 'POST', {
            displayName: data.get('displayName'), loginName: data.get('loginName'), email: data.get('email'), password: data.get('password'),
          })}>
            <label>{t('f1DisplayName')} <input name="displayName" required /></label>
            <label>{t('f1LoginName')} <input name="loginName" required /></label>
            <label>{t('f1Email')} <input name="email" type="email" required /></label>
            <label>{t('f1Password')} <input name="password" type="password" required autoComplete="new-password" /></label>
            <button>{t('f1CreateMember')}</button>
          </Form>
        </details>
        {directory.members.map((member) => <MemberEditor key={member.id} member={member} members={directory.members} organizations={organizations}
          token={token} run={run} current={session.profile.userId} />)}
      </>}
      {tab === 'Organizations' && <>
        <Form reset onSubmit={(data) => mutate('organizations', 'POST', { name: data.get('name'), parentId: data.get('parent') || null })}>
          <label>{t('f1NewOrganization')} <input name="name" required /></label>
          <label>{t('f1ParentOrganization')} <select name="parent"><option value="">{t('f1NoParentOrganization')}</option>
            {ordered.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}</select></label>
          <button>{t('f1CreateOrganization')}</button>
        </Form>
        {ordered.map(({ id, label }) => {
          const item = organizations.find((row) => row.id === id)!;
          return <details className="panel" key={id}><summary>{label}</summary>
            <Form onSubmit={(data) => mutate('organizations/' + id, 'PUT', { name: data.get('name'), parentId: data.get('parent') || null })}>
              <label>{t('f1Name')}<input name="name" required defaultValue={item.name} /></label>
              <label>{t('f1ParentOrganization')} <select name="parent" defaultValue={item.parentId ?? ''}><option value="">{t('f1NoParentOrganization')}</option>
                {ordered.filter((entry) => entry.id !== id).map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
              </select></label>
              <button>{t('f1SaveOrganization')}</button>
            </Form>
            <button onClick={() => {
              if (window.confirm(t('f1ConfirmDeleteOrganization', { name: item.name }))) void mutate('organizations/' + id, 'DELETE').catch(() => undefined);
            }}>{t('f1DeleteOrganization')}</button>
          </details>;
        })}
      </>}
      {tab === 'Groups' && <>
        <Form reset onSubmit={(data) => mutate('groups', 'POST', { name: data.get('name') })}>
          <label>{t('f1NewGroup')} <input name="name" required /></label><button>{t('f1CreateGroup')}</button>
        </Form>
        {directory.groups.map((group) => <details className="panel" key={group.id}><summary>{group.name}</summary>
          <Form onSubmit={(data) => mutate('groups/' + group.id, 'PATCH', { name: data.get('name') })}>
            <label>{t('f1GroupName')} <input name="name" required defaultValue={group.name} /></label><button>{t('f1SaveGroup')}</button>
          </Form>
          <fieldset><legend>{t('f1Members')}</legend>
            {directory.members.map((member) => <label key={member.id} className="option">
              <input type="checkbox" checked={directory.groupMembers.some(({ groupId, userId }) => groupId === group.id && userId === member.id)}
                onChange={(event) => void mutate('groups/' + group.id + '/members/' + member.id, 'PUT',
                  { included: event.target.checked }).catch(() => undefined)} /> {member.label}
            </label>)}
          </fieldset>
          <button onClick={() => {
            if (window.confirm(t('f1ConfirmDeleteGroup', { name: group.name }))) void mutate('groups/' + group.id, 'DELETE').catch(() => undefined);
          }}>{t('f1DeleteGroup')}</button>
        </details>)}
      </>}
      {tab === 'App groups' && <AppGroupsPanel session={session} />}
      {tab === 'API tokens' && <TokensPanel session={session} />}
      {tab === 'Login history' && <LoginHistoryPanel session={session} />}
      {tab === 'Audit log' && <AuditLogPanel session={session} />}
      {tab === 'Permissions' && <PermissionOverviewPanel session={session}
        members={directory.members.map(({ id, label }) => ({ id, label }))}
        organizations={directory.organizations.map(({ id, name }) => ({ id, name }))} />}
      {tab === 'IP制限' && <IpPolicyPanel session={session} />}
      {tab === 'Usage' && <UsagePanel session={session} />}
      {tab === 'Inventory' && <AdminInventoryPanel session={session} />}
      {tab === 'OAuth clients' && <OAuthClientsPanel session={session} />}
      {tab === 'Connected apps' && <OAuthGrantsPanel session={session} />}
      {tab === 'Tenant settings' && <Form onSubmit={(data) => mutate('settings', 'PUT', {
        timeZone: data.get('timeZone'), localDrafts: data.has('localDrafts'), allowAppCreation: data.has('allowAppCreation'),
        passwordMinimum: Number(data.get('passwordMinimum')), passwordComplexity: data.has('passwordComplexity'),
        notificationEmailDisabled: data.has('notificationEmailDisabled'),
      })}>
        <label>{t('f1TimeZone')} <input name="timeZone" defaultValue={directory.settings.timeZone} required /></label>
        <label>{t('f1MinimumPassword')} <input name="passwordMinimum" type="number" min={8} max={128} required defaultValue={directory.settings.passwordMinimum} /></label>
        <label className="option"><input name="passwordComplexity" type="checkbox" defaultChecked={directory.settings.passwordComplexity} /> {t('f1PasswordClasses')}</label>
        <label className="option"><input name="localDrafts" type="checkbox" defaultChecked={directory.settings.localDrafts} /> {t('f1LocalDrafts')}</label>
        <label className="option"><input name="allowAppCreation" type="checkbox" defaultChecked={directory.settings.allowAppCreation} /> {t('f1MembersMayCreateApps')}</label>
        <label className="option"><input name="notificationEmailDisabled" type="checkbox" defaultChecked={directory.settings.notificationEmailDisabled} /> {t('f1DisableTenantEmail')}</label>
        <button>{t('f1SaveTenantSettings')}</button>
      </Form>}
    </fieldset>}
  </section>;
}
