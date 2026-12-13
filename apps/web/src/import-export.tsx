import { useLanguage } from './i18n';
import { useEffect, useState } from 'react';
import { formatMemberTimestamp, api, appPath, download, json, message, response, type App, type Profile, type Session } from './api';

// Gate 3 import wizard (G3-08) + migration-package export panel and the
// pending API-token re-issuance list (decision 6). The wizard administers
// import jobs over the session channel; every system-field write goes through
// the migration channel with the one-time migration token (decision 7).

type Counts = Record<string, number>;
// Batch 1 segment A (W1/W2): chart / record-action component lines shown
// after validation and repeated with the same definition before activation.
type TargetAppLine = { sourceAppId: string | null; resolution: string; targetAppId: string | null; count: number };
type ComponentLines = {
  charts: { state?: string; total: number; byType: Record<string, number> };
  actions: { state?: string; total: number; byTargetApp: TargetAppLine[] };
};
type PreflightComponents = ComponentLines & {
  formatVersion: string; version: number; absentComponents: string[];
};
type ComponentMigrationReport = {
  formatVersion: string;
  components: Record<string, { state: 'carried' | 'absent' | 'remapped' }>;
  absentFactCheck: { component: string; targetItems: number; confirmedZero: boolean }[];
  chartSchedulesDisabled: { chartId: string; name: string }[];
  confirmation: { version: number; preflight: PreflightComponents | null; imported: ComponentLines;
    matches: { charts: boolean; actions: boolean } | null };
};
type ManualAction = {
  kind: string; name?: string; url?: string; action?: string; note?: string;
  sourceRuleId?: string; version?: number | string;
};
type MigrationJob = {
  id: string; status: string; stage: string; completion: 'complete' | 'pending' | null;
  sourceAppCode: string | null; sourceExportId: string | null; targetAppId: string | null;
  duplicateOf: string | null; duplicateConfirmed: boolean;
  userMapping: Record<string, string>; groupMapping: Record<string, string>;
  organizationMapping: Record<string, string>;
  pending: {
    assignees?: { recordId: string; sourceUserId: string; sourceRecordNo: string | null }[];
    dependencies?: { sourceFieldId: string; kind: string; sourceAppCode: string | null;
      foreignFieldIds?: string[] }[];
    references?: { recordId: string; sourceFieldId: string }[];
    unmappedUsers?: { id: string; name: string | null; email: string | null }[];
    unmappedGroups?: { id: string; name: string | null }[];
    droppedAcl?: { layer: string; action: string; subjectKind: string; sourceSubjectId: string }[];
    automation?: {
      manualActions?: ManualAction[];
      credentialsPending?: unknown[];
      grantRequirements?: unknown[];
      unresolved?: unknown[];
    } | null;
    cleanup?: unknown;
    preflight?: { components?: PreflightComponents };
  };
  report: {
    counts: { source: Counts; target: Counts; matches: Record<string, boolean> };
    migrationReport?: ComponentMigrationReport;
    dependencies: { relations: unknown[]; userMapping: { mapped: number; unmapped: string[] };
      groupMapping: { mapped: number; unmapped: string[] } };
    verification: { recordsMatch: boolean; tableRowsMatch: boolean;
      attachments: { checked: number; failed: string[] };
      references: { checked: number; missing: string[] };
      acl: { samples: number; consistent: boolean; mismatches: string[] };
      outboxEventsProduced: number };
    difference: { inherited: string[]; notInherited: { item: string; reason: string }[];
      pendingTokenReissues: { name: string; scope: string; reissuedAt: string | null }[];
      externalSystemsToNotify: string[]; sensitiveDataNotice: string; hashNote: string };
  } | null;
  errorReport: { errors: { object: string; message: string; referrer?: string; missingTarget?: string }[] } | null;
  error: string | null; createdAt: string; sensitiveDataNotice: string;
};
type Suggestion = { sourceId: string; label: string; candidates: { id: string; label: string }[] };
type JobDetail = MigrationJob & {
  suggestions: { users: Suggestion[]; groups: Suggestion[]; organizations: Suggestion[] };
};
type Directory = { members: { id: string; email: string; displayName: string | null; loginName: string }[];
  groups: { id: string; name: string }[]; organizations: { id: string; name: string }[] };
type AppSummary = { id: string; name: string; code: string };

const jobPath = (id: string) => '/imports/' + id;

export function ImportWizard({ session }: { session: Session }) {
  const { t } = useLanguage();
  const { token } = session;
  const [jobs, setJobs] = useState<MigrationJob[]>([]);
  const [detail, setDetail] = useState<JobDetail>();
  const [directory, setDirectory] = useState<Directory>();
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [migrationToken, setMigrationToken] = useState('');
  const [issuedToken, setIssuedToken] = useState<{ token: string; expiresAt: string }>();
  const [audit, setAudit] = useState<{ id: string; action: string; objectType: string; createdAt: string }[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function refresh() {
    setJobs(await api<MigrationJob[]>('/imports', token));
  }
  useEffect(() => {
    void refresh().catch((error) => setError(message(error)));
    void api<Directory>('/tenant/directory', token).then(setDirectory).catch(() => undefined);
    void api<AppSummary[]>('/apps', token).then(setApps).catch(() => undefined);
  }, []);
  async function run(operation: () => Promise<unknown>) {
    setBusy(true); setError('');
    try { await operation(); await refresh(); if (detail) await open(detail.id); }
    catch (error) { setError(message(error)); }
    finally { setBusy(false); }
  }
  async function open(id: string) {
    const [job, trail] = await Promise.all([
      api<JobDetail>(jobPath(id), token),
      api<typeof audit>(jobPath(id) + '/audit', token).catch(() => []),
    ]);
    setDetail(job); setAudit(trail); setIssuedToken(undefined);
  }
  async function upload(file: File) {
    const result = await response('/imports/upload', token, {
      method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' },
    });
    const job = await result.json() as MigrationJob;
    await refresh(); await open(job.id);
  }
  async function channel(jobId: string, suffix: string, body?: unknown) {
    if (!migrationToken) throw new Error(t('f1MigrationTokenRequired'));
    return api<MigrationJob>(jobPath(jobId) + suffix, migrationToken, json('POST', body));
  }

  return <div className="stack">
    <div className="inline spread"><h2>{t('f1ImportPackage')}</h2></div>
    <p className="muted">{t('f1ImportPackageHelp')}</p>
    <p className="muted">{t('f1MigrationBoundary')}</p>
    <label>{t('f1PackageFile')}
      <input type="file" accept=".zip,application/zip" disabled={busy} onChange={(event) => {
        const file = event.target.files?.[0];
        if (file) void run(() => upload(file));
        event.target.value = '';
      }} /></label>
    {error && <p role="alert" className="error">{error}</p>}
    <div className="stack">
      {jobs.map((job) => <div key={job.id} className="panel inline spread">
        <span><strong>{job.sourceAppCode ?? job.id}</strong> · {job.status} / {job.stage}
          {job.completion && ' · ' + job.completion}</span>
        <button type="button" disabled={busy} onClick={() => void run(() => open(job.id))}>
          {t(detail?.id === job.id ? 'f1Refresh' : 'f1Open')}</button>
      </div>)}
      {!jobs.length && <p className="muted">{t('f1NoImportJobs')}</p>}
    </div>
    {detail && <JobPanel key={detail.id + detail.status + detail.stage} job={detail} apps={apps}
      directory={directory} busy={busy} run={run} open={open} token={token}
      migrationToken={migrationToken} setMigrationToken={setMigrationToken}
      issuedToken={issuedToken} setIssuedToken={setIssuedToken} channel={channel} audit={audit}
      profile={session.profile} />}
  </div>;
}

function MappingRows({ title, suggestions, current, members, onChange }: {
  title: string; suggestions: Suggestion[]; current: Record<string, string>;
  members: { id: string; label: string }[];
  onChange: (sourceId: string, targetId: string) => void;
}) {
  const { t } = useLanguage();
  if (!suggestions.length) return null;
  return <fieldset className="stack"><legend>{title}</legend>
    {suggestions.map((entry) => <label key={entry.sourceId} className="inline spread">
      <span>{entry.label}</span>
      <select value={current[entry.sourceId] ?? ''} onChange={(event) => onChange(entry.sourceId, event.target.value)}>
        <option value="">{t('f1Unmapped')}</option>
        {[...entry.candidates, ...members.filter((member) =>
          !entry.candidates.some((candidate) => candidate.id === member.id))]
          .map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
      </select></label>)}
  </fieldset>;
}

function JobPanel({ job, apps, directory, busy, run, open, token, migrationToken, setMigrationToken,
  issuedToken, setIssuedToken, channel, audit, profile }: {
  job: JobDetail; apps: AppSummary[]; directory?: Directory; busy: boolean;
  profile: Profile;
  run: (operation: () => Promise<unknown>) => Promise<void>;
  open: (id: string) => Promise<void>; token: string;
  migrationToken: string; setMigrationToken: (value: string) => void;
  issuedToken?: { token: string; expiresAt: string };
  setIssuedToken: (value?: { token: string; expiresAt: string }) => void;
  channel: (jobId: string, suffix: string, body?: unknown) => Promise<MigrationJob>;
  audit: { id: string; action: string; objectType: string; createdAt: string }[];
}) {
  const { t } = useLanguage();
  const [users, setUsers] = useState(job.userMapping);
  const [groups, setGroups] = useState(job.groupMapping);
  const [organizations, setOrganizations] = useState(job.organizationMapping);
  const members = (directory?.members ?? []).map((member) => ({
    id: member.id, label: (member.displayName || member.loginName || member.email) + ' (' + member.email + ')',
  }));
  const report = job.report;
  const pending = job.pending ?? {};
  return <div className="panel stack">
    <h3>{job.sourceAppCode ?? job.id}</h3>
    <p>{t('f1ImportProgress', { status: job.status, stage: job.stage, completion: job.completion ?? '—' })}</p>
    {job.error && <p role="alert" className="error">{job.error}</p>}
    {job.duplicateOf && !job.duplicateConfirmed && <div className="stack" role="alert">
      <p>{t('f1ImportDuplicate', { job: job.duplicateOf })}</p>
      <button type="button" disabled={busy} onClick={() => void run(async () => {
        await api(jobPath(job.id) + '/mappings', token, json('PUT', { confirmDuplicate: true }));
      })}>{t('f1ConfirmImportCopy')}</button>
    </div>}
    {job.status === 'uploaded' && <button type="button" className="primary" disabled={busy}
      onClick={() => void run(() => api(jobPath(job.id) + '/validate', token, json('POST')))}>
      {t('f1RunPreflight')}</button>}
    {job.errorReport && <div className="stack"><h4>{t('f1PreflightErrorReport')}</h4>
      <ul>{job.errorReport.errors.map((entry, index) => <li key={index}>
        {entry.object}: {entry.message}
        {entry.referrer && t('f1ImportReferrer', { name: entry.referrer })}
        {entry.missingTarget && t('f1ImportMissingTarget', { name: entry.missingTarget })}</li>)}</ul>
      <button type="button" onClick={() => void download(jobPath(job.id) + '/error-report', token,
        'import-error-report.json')}>{t('f1DownloadReport')}</button></div>}
    {job.status === 'staging' && pending.preflight?.components &&
      <ComponentSummary title={t('f1ComponentPreflight')} lines={pending.preflight.components}
        absent={pending.preflight.components.absentComponents} />}
    {(job.status === 'staging' || job.status === 'ready') && <>
      <MappingRows title={t('f1UserMapping')}
        suggestions={job.suggestions.users} current={users} members={members}
        onChange={(sourceId, targetId) => setUsers({ ...users, [sourceId]: targetId })} />
      <MappingRows title={t('f1GroupMapping')} suggestions={job.suggestions.groups}
        current={groups} members={(directory?.groups ?? []).map((group) => ({ id: group.id, label: group.name }))}
        onChange={(sourceId, targetId) => setGroups({ ...groups, [sourceId]: targetId })} />
      <MappingRows title={t('f1OrganizationMapping')} suggestions={job.suggestions.organizations}
        current={organizations}
        members={(directory?.organizations ?? []).map((org) => ({ id: org.id, label: org.name }))}
        onChange={(sourceId, targetId) => setOrganizations({ ...organizations, [sourceId]: targetId })} />
      <button type="button" disabled={busy} onClick={() => void run(async () => {
        const prune = (map: Record<string, string>) =>
          Object.fromEntries(Object.entries(map).filter(([, value]) => value));
        await api(jobPath(job.id) + '/mappings', token, json('PUT', {
          users: prune(users), groups: prune(groups), organizations: prune(organizations),
        }));
      })}>{t('f1SaveMapping')}</button>
      <fieldset className="stack"><legend>{t('f1MigrationChannel')}</legend>
        <p className="muted">{t('f1MigrationTokenHelp')}</p>
        <div className="inline">
          <button type="button" disabled={busy} onClick={() => void run(async () => {
            const issued = await api<{ token: string; expiresAt: string }>(
              jobPath(job.id) + '/migration-token', token, json('POST'));
            setIssuedToken(issued); setMigrationToken(issued.token);
          })}>{t('f1IssueMigrationToken')}</button>
          <input aria-label={t('f1MigrationToken')} value={migrationToken}
            onChange={(event) => setMigrationToken(event.target.value)} placeholder="sbm1_…" />
        </div>
        {issuedToken && <p role="status">{t('f1TokenOnce')} <code>{issuedToken.token}</code>
          {t('f1ExpiresAt', { date: formatMemberTimestamp(issuedToken.expiresAt, profile) })}</p>}
        <div className="inline">
          <button type="button" disabled={busy || !migrationToken}
            onClick={() => void run(() => channel(job.id, '/run'))}>{t('f1RunRestoreNow')}</button>
          <button type="button" disabled={busy || !migrationToken}
            onClick={() => void run(() => channel(job.id, '/queue-run'))}>{t('f1QueueRestore')}</button>
          {job.stage === 'writing' && <button type="button" disabled={busy}
            onClick={() => void run(() => api(jobPath(job.id) + '/resume', token, json('POST')))}>
            {t('f1ResumeImport')}</button>}
        </div>
      </fieldset>
    </>}
    {!!pending.assignees?.length && <fieldset className="stack">
      <legend>{t('f1ResolveAssignees')}</legend>
      {pending.assignees.map((entry) => <div key={entry.recordId} className="inline spread">
        <span>{t('viewRecord')} {entry.sourceRecordNo ?? entry.recordId}{t('f1SourceUser', { id: entry.sourceUserId })}</span>
        <span className="inline">
          <select id={'assignee-' + entry.recordId}>
            {members.map((member) => <option key={member.id} value={member.id}>{member.label}</option>)}
          </select>
          <button type="button" disabled={busy || !migrationToken} onClick={() => void run(() =>
            channel(job.id, '/resolve-assignees', { items: [{
              recordId: entry.recordId, sourceUserId: entry.sourceUserId,
              userId: (document.getElementById('assignee-' + entry.recordId) as HTMLSelectElement).value,
            }] }))}>{t('f1Reassign')}</button>
          <button type="button" disabled={busy || !migrationToken} onClick={() => void run(() =>
            channel(job.id, '/resolve-assignees', { items: [{
              recordId: entry.recordId, sourceUserId: entry.sourceUserId, userId: null,
            }] }))}>{t('f1AcceptUnassigned')}</button>
        </span></div>)}
    </fieldset>}
    {!!pending.dependencies?.length && <fieldset className="stack">
      <legend>{t('f1AppDependencies')}</legend>
      {pending.dependencies.map((entry) => <DependencyResolver key={entry.sourceFieldId}
        entry={entry} apps={apps} token={token} busy={busy} migrationToken={migrationToken}
        channel={channel} jobId={job.id} run={run} />)}
    </fieldset>}
    {!!pending.droppedAcl?.length && <div className="stack"><h4>{t('f1PermissionsOmitted')}</h4>
      <ul>{pending.droppedAcl.map((entry, index) => <li key={index}>
        {entry.layer} · {entry.action} · {entry.subjectKind} {entry.sourceSubjectId} {t('f1Unmapped')}</li>)}</ul></div>}
    {!!pending.automation?.manualActions?.length && <div className="stack" role="alert">
      <h4>{t('f1MigrationActionsDue', { count: pending.automation.manualActions.length })}</h4>
      <p className="error">{t('f1PendingMigrationHelp')}</p>
      <ul>{pending.automation.manualActions.map((entry, index) => <li key={index}>
        {entry.kind === 'webhook-credential'
          ? <>{t('f1RestoreWebhookSecret', { name: entry.name ?? '—', url: entry.url ?? '—' })}</>
          : entry.kind === 'grant-reauthorization'
            ? <>{t('f1RestoreAutomationGrant', { rule: entry.sourceRuleId ?? '—', version: entry.version ?? '—' })}</>
            : <>{entry.kind}: {entry.name ?? entry.sourceRuleId ?? ''}{entry.note ? ' — ' + entry.note : ''}</>}
      </li>)}</ul>
    </div>}
    {report && <div className="stack"><h4>{t('f1RestoreVerification')}</h4>
      <table><thead><tr><th>{t('f1ComparedObject')}</th><th>{t('f1Source')}</th><th>{t('f1Target')}</th><th>{t('f1Match')}</th></tr></thead>
        <tbody>{Object.keys(report.counts.source).map((key) => <tr key={key}>
          <td>{key}</td><td>{report.counts.source[key]}</td><td>{report.counts.target[key] ?? '—'}</td>
          <td>{t(report.counts.matches[key] ? 'f1Yes' : 'f1No')}</td></tr>)}</tbody></table>
      <p>{t('f1MigrationVerificationSummary', {
        attachments: report.verification.attachments.checked, failed: report.verification.attachments.failed.length,
        references: report.verification.references.checked, missing: report.verification.references.missing.length,
        permissions: t(report.verification.acl.consistent ? 'f1Yes' : 'f1No'),
        events: report.verification.outboxEventsProduced,
      })}</p>
      {report.migrationReport && <ComponentConfirmation report={report.migrationReport} />}
      <p>{report.difference.hashNote}</p>
      {!!report.difference.notInherited.length && <><h5>{t('f1NotInherited')}</h5>
        <ul>{report.difference.notInherited.map((entry, index) => <li key={index}>
          {entry.item}: {entry.reason}</li>)}</ul></>}
      {!!report.difference.pendingTokenReissues.length && <><h5>{t('f1ReissueApiTokens')}</h5>
        <ul>{report.difference.pendingTokenReissues.map((entry, index) => <li key={index}>
          {entry.name} ({entry.scope}){entry.reissuedAt ? t('f1Reissued') : ''}</li>)}</ul></>}
      {!!report.difference.externalSystemsToNotify.length && <p>
        {t('f1ExternalSystemsToNotify')} {report.difference.externalSystemsToNotify.join(', ')}</p>}
    </div>}
    <div className="inline">
      {(job.status === 'uploaded' || job.status === 'staging' || job.status === 'ready') &&
        <button type="button" className="danger" disabled={busy} onClick={() => void run(() =>
          api(jobPath(job.id) + '/cancel', token, json('POST')))}>{t('f1CancelAndPurge')}</button>}
      {job.status === 'ready' && report && (job.completion === 'complete'
        ? <button type="button" className="primary" disabled={busy} onClick={() => void run(() =>
            api(jobPath(job.id) + '/activate', token, json('POST')))}>{t('f1ActivateApp')}</button>
        : <button type="button" className="primary" disabled title={t('f1ResolvePendingFirst')}>
            {t('f1ActivateApp')}</button>)}
      {job.status === 'ready' && !report && <p className="muted">
        {t('f1ActivationVerificationHelp')}</p>}
    </div>
    {!!audit.length && <details><summary>{t('f1MigrationAuditTrail')}</summary>
      <ul>{audit.map((entry) => <li key={entry.id}>{entry.action} · {entry.objectType} ·{' '}
        {formatMemberTimestamp(entry.createdAt, profile)}</li>)}</ul></details>}
  </div>;
}

function ComponentSummary({ title, lines, absent }: { title: string; lines: ComponentLines; absent: string[] }) {
  const { t } = useLanguage();
  const byType = Object.entries(lines.charts.byType);
  return <div className="stack" data-testid="component-lines"><h5>{title}</h5>
    <p>{lines.charts.state === 'absent' ? t('f1ChartsAbsent')
      : t('f1ChartsLine', { total: lines.charts.total,
        types: byType.length ? byType.map(([type, count]) => type + ' ' + count).join(' · ') : '—' })}</p>
    <p>{lines.actions.state === 'absent' ? t('f1ActionsAbsent')
      : t('f1ActionsLine', { total: lines.actions.total,
        apps: lines.actions.byTargetApp.length ? lines.actions.byTargetApp.map((line) =>
          (line.resolution === 'self' ? t('f1ActionTargetSelf') : (line.sourceAppId ?? line.targetAppId ?? '—')) +
          ' (' + line.resolution + ') ' + line.count).join(' · ') : '—' })}</p>
    {!!absent.length && <p role="alert">{t('f1ComponentsAbsent', { components: absent.join(', ') })}</p>}
  </div>;
}

function ComponentConfirmation({ report }: { report: ComponentMigrationReport }) {
  const { t } = useLanguage();
  const { confirmation } = report;
  return <div className="stack" data-testid="component-confirmation"><h5>{t('f1ComponentConfirmation')}</h5>
    <table><thead><tr><th>{t('f1Component')}</th><th>{t('f1ComponentState')}</th></tr></thead>
      <tbody>{Object.entries(report.components).map(([component, entry]) => <tr key={component}>
        <td>{component}</td><td>{t(entry.state === 'absent' ? 'f1StateAbsent'
          : entry.state === 'remapped' ? 'f1StateRemapped' : 'f1StateCarried')}</td></tr>)}</tbody></table>
    {confirmation.preflight && <ComponentSummary title={t('f1ComponentPreflight')} lines={confirmation.preflight}
      absent={confirmation.preflight.absentComponents} />}
    <ComponentSummary title={t('f1ComponentImported')} lines={confirmation.imported} absent={[]} />
    {confirmation.matches && <p role={confirmation.matches.charts && confirmation.matches.actions ? 'status' : 'alert'}>
      {t('f1ComponentMatch', { charts: t(confirmation.matches.charts ? 'f1Yes' : 'f1No'),
        actions: t(confirmation.matches.actions ? 'f1Yes' : 'f1No') })}</p>}
    {report.absentFactCheck.map((entry) => <p key={entry.component} role="alert">
      {t('f1AbsentFact', { component: entry.component, items: entry.targetItems })}</p>)}
  </div>;
}

function DependencyResolver({ entry, apps, token, busy, migrationToken, channel, jobId, run }: {
  entry: { sourceFieldId: string; kind: string; sourceAppCode: string | null; foreignFieldIds?: string[] };
  apps: AppSummary[]; token: string; busy: boolean; migrationToken: string;
  channel: (jobId: string, suffix: string, body?: unknown) => Promise<MigrationJob>;
  jobId: string; run: (operation: () => Promise<unknown>) => Promise<void>;
}) {
  const { t } = useLanguage();
  const [targetAppId, setTargetAppId] = useState('');
  const [fields, setFields] = useState<{ fieldId: string; code: string; name: string }[]>([]);
  useEffect(() => {
    if (!targetAppId) { setFields([]); return; }
    void api<{ fields: { fieldId: string; code: string; name: string }[] }>(appPath(targetAppId), token)
      .then((app) => setFields(app.fields)).catch(() => setFields([]));
  }, [targetAppId]);
  const foreign = entry.foreignFieldIds ?? [];
  return <div className="stack panel">
    <span>{t('f1DependencyFieldSourceApp', { kind: entry.kind === 'lookup' ? t('f1FieldLookup') : entry.kind === 'related' ? t('f1FieldRelated') : entry.kind, app: entry.sourceAppCode ?? '—' })}</span>
    <label>{t('f1RestoreReference')}
      <select value={targetAppId} onChange={(event) => setTargetAppId(event.target.value)}>
        <option value="">{t('f1Select')}</option>
        {apps.map((app) => <option key={app.id} value={app.id}>{app.name} ({app.code})</option>)}
      </select></label>
    {foreign.map((foreignId) => <label key={foreignId} className="inline spread">
      <span>{t('f1SourceField')} {foreignId}</span>
      <select id={'depfield-' + entry.sourceFieldId + '-' + foreignId}>
        {fields.map((field) => <option key={field.fieldId} value={field.fieldId}>
          {field.name} ({field.code})</option>)}
      </select></label>)}
    <span className="inline">
      <button type="button" disabled={busy || !migrationToken || !targetAppId || !fields.length}
        onClick={() => void run(() => channel(jobId, '/resolve-dependencies', { decisions: {
          [entry.sourceFieldId]: { action: 'map', targetAppId,
            fieldMappings: Object.fromEntries(foreign.map((foreignId) => [foreignId,
              (document.getElementById('depfield-' + entry.sourceFieldId + '-' + foreignId) as HTMLSelectElement).value])),
          } } }))}>{t('f1MapDependency')}</button>
      <button type="button" disabled={busy || !migrationToken}
        onClick={() => void run(() => channel(jobId, '/resolve-dependencies', { decisions: {
          [entry.sourceFieldId]: { action: 'disable' } } }))}>{t('f1DisableReference')}</button>
    </span>
  </div>;
}

type ExportJob = { id: string; status: string; stage: string; error: string | null;
  packageBytes: number | null; createdAt: string; sensitiveDataNotice: string };
type Reissue = { jobId: string; name: string; scope: string; sourceTokenId: string;
  reissuedAt: string | null };

// Migration-package export (Wave A endpoints) plus the decision-6 list of
// source API tokens that still have to be re-issued on this deployment.
export function ExportPanel({ app, session }: { app: App; session: Session }) {
  const { t } = useLanguage();
  const { token } = session;
  const base = appPath(app.id);
  const [jobs, setJobs] = useState<ExportJob[]>([]);
  const [reissues, setReissues] = useState<Reissue[]>([]);
  const [issued, setIssued] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function refresh() {
    setJobs(await api<ExportJob[]>(base + '/exports', token));
    setReissues(await api<Reissue[]>(base + '/token-reissues', token).catch(() => []));
  }
  useEffect(() => { void refresh().catch((error) => setError(message(error))); }, []);
  async function run(operation: () => Promise<unknown>) {
    setBusy(true); setError('');
    try { await operation(); await refresh(); }
    catch (error) { setError(message(error)); }
    finally { setBusy(false); }
  }
  return <div className="stack">
    <h3>{t('f1MigrationPackage')}</h3>
    <p className="muted">{t('f1ExportPackageHelp')}</p>
    <p className="muted">{t('f1ExportBoundary')}</p>
    {error && <p role="alert" className="error">{error}</p>}
    <div className="inline">
      <button type="button" className="primary" disabled={busy} onClick={() => void run(() =>
        api(base + '/exports', token, json('POST')))}>{t('f1CreateExportJob')}</button>
    </div>
    {jobs.map((job) => <div key={job.id} className="panel inline spread">
      <span>{formatMemberTimestamp(job.createdAt, session.profile)} · {job.status} / {job.stage}
        {job.packageBytes ? t('f1BytesCount', { count: job.packageBytes }) : ''}{job.error ? ' · ' + job.error : ''}</span>
      <span className="inline">
        {(job.status === 'queued') && <button type="button" disabled={busy} onClick={() => void run(() =>
          api(base + '/exports/' + job.id + '/run', token, json('POST')))}>{t('f1Run')}</button>}
        {job.status === 'sealed' && <button type="button" onClick={() => void download(
          base + '/exports/' + job.id + '/package', token, 'migration-package.zip')
          .catch((error) => setError(message(error)))}>{t('f1DownloadPackage')}</button>}
      </span>
    </div>)}
    {!!reissues.length && <div className="stack">
      <h4>{t('f1ReissueApiTokens')}</h4>
      <p className="muted">{t('f1ReissueTokenHelp')}</p>
      {issued && <p role="status">{t('f1NewTokenOnce')} <code>{issued}</code></p>}
      {reissues.map((entry) => <div key={entry.jobId + entry.name} className="panel inline spread">
        <span>{entry.name}{t('f1ScopeValue', { scope: entry.scope })}
          {entry.reissuedAt ? t('f1ReissuedAt', { date: formatMemberTimestamp(entry.reissuedAt, session.profile) }) : t('f1PendingStatus')}</span>
        {!entry.reissuedAt && <button type="button" disabled={busy} onClick={() => void run(async () => {
          const created = await api<{ token: string }>(base + '/tokens', token, json('POST', {
            label: entry.name,
            actions: entry.scope.split(',').map((part) => part.trim()).filter(Boolean),
          }));
          setIssued(created.token);
          await api(base + '/token-reissues/' + entry.jobId + '/mark', token,
            json('POST', { name: entry.name }));
        })}>{t('f1ReissueToken')}</button>}
      </div>)}
    </div>}
  </div>;
}
