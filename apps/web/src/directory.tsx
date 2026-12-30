import { useLanguage } from './i18n';
import { useEffect, useState, type FormEvent } from 'react';
import { api, appPath, ApiError, json, message, type Session } from './api';
import { PasswordPolicyPanel } from './password-policy';
import { BrandingPanel } from './branding-settings';
import { GovernancePanel } from './governance-settings';
import { PerformancePanel } from './performance-panel';
import { SiemPanel } from './siem-settings';
import { AiPanel } from './ai-settings';
import { FeatureGatesPanel } from './feature-gates';
import { CustomizationGovernanceTenantPanel } from './customization-governance';
import { PublicFormTenantSettings } from './public-forms';
import { ProfileFieldsPanel } from './profile-fields';
import { ExternalAppsPanel } from './external-apps';
import { ConnectorsPanel } from './connectors';
import { SamlPanel } from './saml';
import { SecureAccessPanel } from './secure-access';
import { BasicGatePanel } from './basic-gate';
import { AdminInventoryPanel, AppGroupsPanel, AuditLogPanel, IpPolicyPanel, LoginHistoryPanel, OAuthClientsPanel, OAuthGrantsPanel, PermissionOverviewPanel, TokensPanel, UsagePanel } from './tenant-admin-panels';

interface DirectoryMember {
  id: string;
  email: string;
  loginName: string | null;
  displayName: string | null;
  label: string;
  organizationId: string | null;
  disabledAt: string | null;
  status: 'active' | 'deactivation_pending_transfer' | 'inactive';
  transfereeUserId: string | null;
  isAdmin: boolean;
  canManageRecycleBin: boolean;
  canReadArchivedFields: boolean;
}

export interface DirectoryData {
  settings: { timeZone: string; localDrafts: boolean; allowAppCreation: boolean; passwordMinimum: number; passwordComplexity: boolean; notificationEmailDisabled: boolean; systemLanguage: 'ja' | 'zh' };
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
  transferee: 'none' | 'valid' | 'unavailable';
  restricted: boolean;
};

const statusLabel = { active: 'b2bStatusActive', deactivation_pending_transfer: 'b2bStatusPending', inactive: 'b2bStatusInactive' } as const;

type TransferException = {
  id: string; userId: string; userName: string; appId: string | null; appName: string | null; recordId: string | null; recordNo: string | null; restricted: boolean;
  reason: 'no_preset_transferee' | 'preset_transferee_unavailable' | 'transfer_rejected';
  status: 'open' | 'resolved'; resolution: string | null; createdAt: string; resolvedAt: string | null;
};
const reasonLabel = { no_preset_transferee: 'b2bReasonNoPreset', preset_transferee_unavailable: 'b2bReasonUnavailable', transfer_rejected: 'b2bReasonRejected' } as const;

// B2-B seg1 (U-01): the management exception queue of responsibility items
// that could not be handed over automatically.
function TransferExceptionsPanel({ token, members, run }: { token: string; members: DirectoryMember[]; run: Run }) {
  const { t } = useLanguage();
  const [items, setItems] = useState<TransferException[]>();
  const [resolved, setResolved] = useState(false);
  const [error, setError] = useState('');
  async function load() {
    try { setItems((await api<{ items: TransferException[] }>('/tenant/member-transfer-exceptions' + (resolved ? '' : '?status=open'), token)).items); }
    catch (error) { setError(message(error)); }
  }
  useEffect(() => { void load(); }, [token, resolved]);
  const active = members.filter(({ status }) => status === 'active');
  return <section className="stack" aria-label={t('b2bTransferExceptions')}>
    {error && <p role="alert">{error}</p>}
    <label className="option"><input type="checkbox" checked={resolved} onChange={(event) => setResolved(event.target.checked)} /> {t('b2bShowResolved')}</label>
    {items && !items.length && <p>{t('b2bExceptionsEmpty')}</p>}
    {items && items.length > 0 && <table><tbody>{items.map((item) => <tr key={item.id} data-exception={item.id}>
      <td>{item.userName}</td><td>{item.restricted ? t('b2bRestrictedItems') : <>{item.appName}{t('r4DirectoryAssignmentRecord', { number: item.recordNo ?? '' })}</>}</td>
      <td>{t(reasonLabel[item.reason])}</td><td>{item.status === 'open' ? item.createdAt : item.resolution + ' · ' + item.resolvedAt}</td>
      <td>{item.status === 'open' && <Form onSubmit={(data) => run(async () => {
        await api('/tenant/users/' + item.userId + '/transfer', token, json('POST', { toUserId: data.get('recipient'), exceptionIds: [item.id] }));
        await load();
      })}>
        <select name="recipient" required aria-label={t('f1TransferTo')}><option value="">{t('f1ChooseMember')}</option>
          {active.filter(({ id }) => id !== item.userId).map(({ id, label }) => <option key={id} value={id}>{label}</option>)}</select>
        <button>{t('f1TransferAssignment')}</button>
      </Form>}</td>
    </tr>)}</tbody></table>}
  </section>;
}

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
    <summary>{member.label}{member.isAdmin ? t('r4DirectoryAdministrator') : ''}</summary>
    <div className="stack">
      <p>{member.email}{member.loginName && ' · ' + member.loginName}</p>
      <p data-member-status={member.status}>{t('b2bMemberStatus')}: {t(statusLabel[member.status])}</p>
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
      {member.status !== 'active' && <div className="stack">
        {member.status === 'deactivation_pending_transfer' && <Form onSubmit={(data) => run(() => api(path + '/transfer', token,
          json('POST', { toUserId: data.get('recipient') })))}>
          <label>{t('f1TransferTo')} <select name="recipient" required>
            <option value="">{t('f1ChooseMember')}</option>
            {members.filter(({ id, status }) => id !== member.id && status === 'active').map(({ id, label }) =>
              <option key={id} value={id}>{label}</option>)}
          </select></label>
          <button>{t('b2bTransferPending')}</button>
        </Form>}
        <button onClick={() => void run(() => api(path + '/reactivate', token, json('POST'))).catch(() => undefined)}>
          {t('b2bReactivate')} {member.label}
        </button>
      </div>}
      {member.status === 'active' && member.id !== current && <>
        <Form onSubmit={(data) => run(() => api(path + '/transferee', token, json('PUT', { transfereeUserId: data.get('transferee') || null })))}>
          <label>{t('b2bPresetTransferee')} <select name="transferee" defaultValue={member.transfereeUserId ?? ''}>
            <option value="">{t('b2bNoTransferee')}</option>
            {members.filter(({ id, status }) => id !== member.id && status === 'active').map(({ id, label }) =>
              <option key={id} value={id}>{label}</option>)}
          </select></label>
          <button>{t('b2bSaveTransferee')}</button>
        </Form>
        <Form reset onSubmit={(data) => run(() => api(path + '/password', token, json('PUT', { password: data.get('password') })))}>
          <label>{t('f1NewPassword')} <input type="password" name="password" required autoComplete="new-password" /></label>
          <button>{t('f1ResetPassword')}</button>
        </Form>
        {error && <p role="alert">{error}</p>}
        {plan ? <section aria-label={t('f1DisableMember')} className="stack">
          {plan.records.length > 0 && <div>
            <p>{t('f1HandoffRecords')}</p>
            <ul>{plan.records.map((record) => <li key={record.id}>{t('viewRecord')} {record.recordNo}{t('r4DirectoryHandoffApplication', { id: record.appId })}</li>)}</ul>
          </div>}
          {plan.assignments.map((record) => <Form key={record.id} onSubmit={(data) => run(async () => {
            await api(appPath(record.appId) + '/records/' + record.id + '/workflow/handoff', token, json('POST', {
              revision: record.revision, fromUserId: member.id, toUserId: data.get('recipient'),
            }));
            await preview();
          })}>
            <p>{record.appName}{t('r4DirectoryAssignmentRecord', { number: record.recordNo })} · {record.state}</p>
            <label>{t('f1TransferTo')} <select name="recipient" required>
              <option value="">{t('f1ChooseMember')}</option>
              {members.filter(({ id, status }) => id !== member.id && status === 'active').map(({ id, label }) =>
                <option key={id} value={id}>{label}</option>)}
            </select></label>
            <button type="submit">{t('f1TransferAssignment')}</button>
          </Form>)}
          <p role="note">{t('b2bDisableNotice')}</p>
          {plan.restricted && <p>{t('b2bRestrictedItems')}</p>}
          {(plan.assignments.length > 0 || plan.restricted) && <p>{t(plan.transferee === 'valid' ? 'b2bTransfereeValid'
            : plan.transferee === 'unavailable' ? 'b2bTransfereeUnavailable' : 'b2bTransfereeNone')}</p>}
          <div className="inline">
            <button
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
  "IP restrictions": 'f1IpRestriction',
  "Password policy": 'xs3PasswordPolicy',
  "SAML": 'w3Saml',
  "Secure Access": 'xs1SecureAccess',
  "BASIC gate": 'xs2BasicGate',
  "Usage": 'f1Usage',
  "Inventory": 'f1Inventory',
  "OAuth clients": 'f1OAuthClients',
  "Connected apps": 'f1ConnectedApps',
  "Transfer exceptions": 'b2bTransferExceptions',
  "Branding": 'b2cBranding',
  "Governance": 'b2dGovernance',
  "SIEM": 'b2eSiem',
  "AI": 'b3aTitle',
  "Feature gates": 'n4TabFeatureGates',
  "Customization governance": 'govTab',
  "Public forms": 'j2PublicForms',
  "Profile fields": 'xs7Tab',
  "External apps": 'xw5TabExternalApps',
  "Connectors": 'j5TabConnectors',
  "Performance": 'b3cPerformance',
  "Tenant settings": 'f1TenantSettings',
} as const;

// B2-C X-M1-P: platform mail status + send failure history.
// X-M1-S: the tenant may switch sending to its own SMTP server; the
// form mirrors the official system-mail matrix (sender, host, port +
// encryption, auth toggle, account, password, test mail). The password
// is write-only: the API reports passwordSet, never the value.
type TenantSmtpView = {
  fromAddress: string | null; host: string | null; port: number | null;
  encryption: 'plain' | 'ssl' | 'starttls' | null;
  authEnabled: boolean; authUser: string | null; passwordSet: boolean; updatedAt: string | null;
};
type MailSettingsView = {
  mode: string; host: string | null; port: number | null; from: string | null;
  relayAuthorized: boolean | null;
  sendingMode: 'platform-relay' | 'tenant-smtp'; tenantSmtp: TenantSmtpView;
};
const SMTP_PORT_PRESETS = { plain: 25, ssl: 465, starttls: 587 } as const;

function MailStatusPanel({ token }: { token: string }) {
  const { t } = useLanguage();
  const [status, setStatus] = useState<MailSettingsView>();
  const [failures, setFailures] = useState<{ id: string; recipient: string; attemptedAt: string; server: string; error: string }[]>([]);
  const [mode, setMode] = useState<'platform-relay' | 'tenant-smtp'>('platform-relay');
  const [fromAddress, setFromAddress] = useState('');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('');
  const [encryption, setEncryption] = useState<'plain' | 'ssl' | 'starttls'>('starttls');
  const [authEnabled, setAuthEnabled] = useState(false);
  const [authUser, setAuthUser] = useState('');
  const [password, setPassword] = useState('');
  const [passwordSet, setPasswordSet] = useState(false);
  const [testRecipient, setTestRecipient] = useState('');
  const [notice, setNotice] = useState('');
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);

  function refresh() {
    api<MailSettingsView>('/tenant/mail-settings', token).then((value) => {
      setStatus(value);
      setMode(value.sendingMode);
      setFromAddress(value.tenantSmtp.fromAddress ?? '');
      setHost(value.tenantSmtp.host ?? '');
      setPort(value.tenantSmtp.port ? String(value.tenantSmtp.port) : '');
      setEncryption(value.tenantSmtp.encryption ?? 'starttls');
      setAuthEnabled(value.tenantSmtp.authEnabled);
      setAuthUser(value.tenantSmtp.authUser ?? '');
      setPasswordSet(value.tenantSmtp.passwordSet);
      setPassword('');
    }).catch(() => undefined);
    api<{ failures: typeof failures }>('/tenant/mail-failures', token)
      .then((value) => setFailures(value.failures)).catch(() => undefined);
  }
  useEffect(refresh, [token]);

  function smtpBody() {
    return {
      fromAddress, host,
      ...(port.trim() !== '' && { port: Number(port) }),
      encryption, authEnabled,
      ...(authEnabled && { authUser }),
      ...(authEnabled && password !== '' && { password }),
    };
  }
  async function save() {
    setBusy(true); setFormError(''); setNotice('');
    try {
      await api('/tenant/mail-settings/smtp', token, json('PUT', {
        mode, ...(mode === 'tenant-smtp' && { smtp: smtpBody() }),
      }));
      refresh();
      setNotice(t('xm1sMailSaved'));
    } catch (error) { setFormError(message(error)); } finally { setBusy(false); }
  }
  async function sendTest() {
    setBusy(true); setFormError(''); setNotice('');
    try {
      await api('/tenant/mail-settings/test', token, json('POST', { recipient: testRecipient, smtp: smtpBody() }));
      refresh();
      setNotice(t('xm1sMailTestSent'));
    } catch (error) { setFormError(message(error)); } finally { setBusy(false); }
  }

  return <fieldset className="panel stack">
    <legend>{t('b2cMailTitle')}</legend>
    {status && <>
      <p>{t('b2cMailMode')}: {status.mode}</p>
      <p>{t('b2cMailFrom')}: {status.from ?? '-'}</p>
      <p>{t('b2cMailServer')}: {status.host ? `${status.host}:${status.port}` : '-'}</p>
      <p>{t('b2cMailAuthorized')}: {status.relayAuthorized === null ? t('b2cMailAuthorizedUnknown')
        : status.relayAuthorized ? t('b2cMailAuthorizedYes') : t('b2cMailAuthorizedNo')}</p>
    </>}
    <h3>{t('xm1sMailSendingMode')}</h3>
    <label>{t('xm1sMailSendingMode')}
      <select value={mode} onChange={(event) => setMode(event.target.value as typeof mode)}>
        <option value="platform-relay">{t('xm1sMailModeRelay')}</option>
        <option value="tenant-smtp">{t('xm1sMailModeSmtp')}</option>
      </select>
    </label>
    {mode === 'tenant-smtp' && <>
      <label>{t('xm1sMailFromAddress')}
        <input value={fromAddress} onChange={(event) => setFromAddress(event.target.value)} />
      </label>
      <label>{t('xm1sMailHost')}
        <input value={host} onChange={(event) => setHost(event.target.value)} />
      </label>
      <label>{t('xm1sMailEncryption')}
        <select value={encryption} onChange={(event) => {
          const value = event.target.value as typeof encryption;
          setEncryption(value);
          setPort(String(SMTP_PORT_PRESETS[value]));
        }}>
          <option value="plain">{t('xm1sMailEncryptionPlain')}</option>
          <option value="ssl">{t('xm1sMailEncryptionSsl')}</option>
          <option value="starttls">{t('xm1sMailEncryptionStarttls')}</option>
        </select>
      </label>
      <label>{t('xm1sMailPort')}
        <input value={port} inputMode="numeric" onChange={(event) => setPort(event.target.value)} />
      </label>
      <label>
        <input type="checkbox" checked={authEnabled} onChange={(event) => setAuthEnabled(event.target.checked)} />
        {t('xm1sMailAuth')}
      </label>
      {authEnabled && <>
        <label>{t('xm1sMailAuthUser')}
          <input value={authUser} onChange={(event) => setAuthUser(event.target.value)} />
        </label>
        <label>{t('xm1sMailPassword')}
          <input type="password" value={password} onChange={(event) => setPassword(event.target.value)}
            placeholder={passwordSet ? t('xm1sMailPasswordSet') : ''} />
        </label>
      </>}
      <label>{t('xm1sMailTestRecipient')}
        <input value={testRecipient} onChange={(event) => setTestRecipient(event.target.value)} />
      </label>
      <button type="button" disabled={busy || testRecipient === ''} onClick={() => void sendTest()}>
        {t('xm1sMailTestSend')}
      </button>
    </>}
    <button type="button" disabled={busy} onClick={() => void save()}>{t('xm1sMailSave')}</button>
    {notice && <p>{notice}</p>}
    {formError && <p role="alert">{formError}</p>}
    <h3>{t('b2cMailFailures')}</h3>
    {failures.length === 0 ? <p>{t('b2cMailNoFailures')}</p> : <ul>
      {failures.map((failure) => <li key={failure.id}>
        {failure.attemptedAt} · {t('b2cMailRecipient')}: {failure.recipient} · {failure.server} · {t('b2cMailError')}: {failure.error}
      </li>)}
    </ul>}
  </fieldset>;
}

export function Directory({ session, back }: { session: Session; back: () => void }) {
  const { t } = useLanguage();
  const [directory, setDirectory] = useState<DirectoryData>();
  const [tab, setTab] = useState<keyof typeof directoryTabs>('Members');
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
    <nav className="tabs" aria-label={t('f1DirectorySettings')}>{(Object.keys(directoryTabs) as (keyof typeof directoryTabs)[])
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
      {tab === 'IP restrictions' && <IpPolicyPanel session={session} />}
      {tab === 'Password policy' && <PasswordPolicyPanel session={session} />}
      {tab === 'SAML' && <SamlPanel session={session} members={directory.members} />}
      {tab === 'Secure Access' && <SecureAccessPanel session={session} members={directory.members} />}
      {tab === 'BASIC gate' && <BasicGatePanel session={session} members={directory.members} />}
      {tab === 'Usage' && <UsagePanel session={session} />}
      {tab === 'Inventory' && <AdminInventoryPanel session={session} />}
      {tab === 'OAuth clients' && <OAuthClientsPanel session={session} />}
      {tab === 'Connected apps' && <OAuthGrantsPanel session={session} />}
      {tab === 'Transfer exceptions' && <TransferExceptionsPanel token={token} members={directory.members} run={run} />}
      {tab === 'Branding' && <BrandingPanel session={session} />}
      {tab === 'Governance' && <GovernancePanel session={session} />}
      {tab === 'SIEM' && <SiemPanel session={session} />}
      {tab === 'AI' && <AiPanel session={session} />}
      {tab === 'Feature gates' && <FeatureGatesPanel session={session} />}
      {tab === 'Customization governance' && <CustomizationGovernanceTenantPanel session={session} />}
      {tab === 'Public forms' && <PublicFormTenantSettings session={session} />}
      {tab === 'Profile fields' && <ProfileFieldsPanel session={session} />}
      {tab === 'External apps' && <ExternalAppsPanel session={session} />}
      {tab === 'Connectors' && <ConnectorsPanel session={session} />}
      {tab === 'Performance' && <PerformancePanel session={session} />}
      {tab === 'Tenant settings' && <Form onSubmit={(data) => mutate('settings', 'PUT', {
        timeZone: data.get('timeZone'), localDrafts: data.has('localDrafts'), allowAppCreation: data.has('allowAppCreation'),
        notificationEmailDisabled: data.has('notificationEmailDisabled'), systemLanguage: data.get('systemLanguage'),
      })}>
        <label>{t('f1TimeZone')} <input name="timeZone" defaultValue={directory.settings.timeZone} required /></label>
        <label>{t('b2cSystemLanguage')} <select name="systemLanguage" defaultValue={directory.settings.systemLanguage ?? 'ja'}>
          <option value="ja">日本語</option><option value="zh">简体中文</option></select></label>
        <label className="option"><input name="localDrafts" type="checkbox" defaultChecked={directory.settings.localDrafts} /> {t('f1LocalDrafts')}</label>
        <label className="option"><input name="allowAppCreation" type="checkbox" defaultChecked={directory.settings.allowAppCreation} /> {t('f1MembersMayCreateApps')}</label>
        <label className="option"><input name="notificationEmailDisabled" type="checkbox" defaultChecked={directory.settings.notificationEmailDisabled} /> {t('f1DisableTenantEmail')}</label>
        <button>{t('f1SaveTenantSettings')}</button>
      </Form>}
      {tab === 'Tenant settings' && <MailStatusPanel token={token} />}
    </fieldset>}
  </section>;
}
