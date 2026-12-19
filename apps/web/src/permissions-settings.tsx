import { useLanguage } from './i18n';
import { appActions, fieldActions, recordActions, type AclConfiguration, type RecordSubject,
  type AclSubject, type ViewCondition } from '@suzubase/shared-types';
import { useEffect, useState, type FormEvent } from 'react';
import { api, appPath, json, message, type App, type Field, type Session } from './api';
import type { DirectoryData } from './directory';
import { Conditions } from './conditions';
import { PermissionCompare, type CompareResult } from './permission-compare';

type Layer = keyof AclConfiguration;
type Rule<L extends Layer> = Omit<AclConfiguration[L][number], 'id'>;
type DraftAcl = { [L in Layer]: Rule<L>[] };
type Decision = { allowed: boolean; matched: string[]; allowedRecords?: string };
type Preview = {
  app: Record<string, Decision>; record: Record<string, Decision>;
  fields: Record<string, Record<string, Decision>>; matchedRecords?: string;
};
const empty: DraftAcl = { app: [], record: [], field: [] };
const subjects = ['user', 'organization', 'group', 'everyone'] as const;

/** R2 TRACK-B (B-M07): the colleagues preset as a pure incremental merge.
 * It only ever ADDS the three everyone rules that are missing; existing
 * app/record/field rules (department rules, record restrictions, …) are
 * preserved verbatim. `everyone` here is the ACL subject kind — the actual
 * audience is still verified against the real ACL at publish time. */
export const colleaguePresetRules: { app: Rule<'app'>[]; record: Rule<'record'>[] } = {
  app: [
    { action: 'view', subject: { kind: 'everyone' } },
    { action: 'create', subject: { kind: 'everyone' } },
  ],
  record: [{ action: 'view', subject: { kind: 'everyone' }, conditions: [] }],
};

export function colleaguePresetAdditions(acl: DraftAcl): { app: Rule<'app'>[]; record: Rule<'record'>[] } {
  const same = (a: { action: string; subject: { kind: string } }, b: { action: string; subject: { kind: string } }) =>
    a.action === b.action && a.subject.kind === b.subject.kind;
  return {
    app: colleaguePresetRules.app.filter((rule) => !acl.app.some((existing) => same(existing, rule))),
    record: colleaguePresetRules.record.filter((rule) => !acl.record.some((existing) => same(existing, rule))),
  };
}

export function mergeColleaguePreset(acl: DraftAcl): DraftAcl {
  const additions = colleaguePresetAdditions(acl);
  return { ...acl, app: [...acl.app, ...additions.app], record: [...acl.record, ...additions.record] };
}

function subjectForKind(kind: RecordSubject['kind']): RecordSubject {
  if (kind === 'creator' || kind === 'everyone') return { kind };
  return { kind, id: '' };
}

function Subject({ subject, fields, directory, allowField, onChange }: {
  subject: RecordSubject; fields: Field[]; directory?: DirectoryData; allowField: boolean;
  onChange: (subject: RecordSubject) => void;
}) {
  const { t } = useLanguage();
  const choices = [...subjects, ...(allowField ? ['creator', 'user-field', 'organization-field', 'group-field'] as const : [])];
  const directoryOptions = subject.kind === 'user' ? directory?.members.map(({ id, label }) => ({ id, name: label }))
    : subject.kind === 'organization' ? directory?.organizations : subject.kind === 'group' ? directory?.groups
      : subject.kind.endsWith('-field') ? fields.filter(({ type }) => type === subject.kind.replace('-field', '')).map(({ fieldId, name }) => ({ id: fieldId, name }))
        : undefined;
  const needsId = subject.kind !== 'everyone' && subject.kind !== 'creator';
  return <>
    <label>{t('f1PermissionSubjectType')} <select value={subject.kind} onChange={(event) =>
      onChange(subjectForKind(event.target.value as RecordSubject['kind']))}>
      {choices.map((kind) => <option key={kind} value={kind}>{t(subjectLabelKeys[kind as keyof typeof subjectLabelKeys] ?? 'tcSubjectUser')}</option>)}
    </select></label>
    {!needsId ? null : directoryOptions ? <label>{t('f1PermissionSubject')} <select aria-label={t('f1PermissionSubject')} value={'id' in subject ? subject.id : ''} required onChange={(event) => onChange({ ...subject, id: event.target.value } as RecordSubject)}>
      <option value="">{t('f1SelectSubject')}</option>
      {'id' in subject && subject.id && !directoryOptions.some(({ id }) => id === subject.id) && <option value={subject.id}>{subject.id}</option>}
      {directoryOptions.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
    </select></label> : <label>{t('f1PermissionSubjectId')} <input value={subject.id} required onChange={(event) => onChange({ ...subject, id: event.target.value })} /></label>}
  </>;
}

const actionLabelKeys = {
  view: 'tcActionView', create: 'tcActionCreate', edit: 'tcActionEdit', delete: 'tcActionDelete',
  import: 'tcActionImport', export: 'tcActionExport', manage: 'tcActionManage', 'workflow-repair': 'tcActionWorkflowRepair',
} as const;
const subjectLabelKeys = {
  user: 'tcSubjectUser', organization: 'tcSubjectOrganization', group: 'tcSubjectGroup', everyone: 'tcSubjectEveryone',
  creator: 'tcSubjectCreator', 'user-field': 'tcSubjectUserField', 'organization-field': 'tcSubjectOrganizationField',
  'group-field': 'tcSubjectGroupField',
} as const;

function Actions<T extends string>({ actions, value, onChange }: { actions: readonly T[]; value: T; onChange: (value: T) => void }) {
  const { t } = useLanguage();
  return <label>{t('f1WorkflowAction')} <select value={value} onChange={(event) => onChange(event.target.value as T)}>
    {actions.map((action) => <option key={action} value={action}>{t(actionLabelKeys[action as keyof typeof actionLabelKeys] ?? 'tcActionView')}</option>)}
  </select></label>;
}

export function PermissionsSettings({ app, fields, session, refresh, permissionUnreflected, onOpenDesigner }: {
  app: App; fields: Field[]; session: Session; refresh: () => Promise<void>;
  // CORE-B2 (contract SS2.3 item 2): server-computed fact that the draft
  // ACL differs from the published ACL, and the legitimate route back
  // to the designer where publishing happens.
  permissionUnreflected?: boolean;
  onOpenDesigner?: () => void;
}) {
  const { t } = useLanguage();
  const root = appPath(app.id);
  const [acl, setAcl] = useState<DraftAcl>();
  const [directory, setDirectory] = useState<DirectoryData>();
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [mode, setMode] = useState<'app' | 'record' | 'conditions'>('record');
  const [conditions, setConditions] = useState<ViewCondition[]>([]);
  const [compare, setCompare] = useState<CompareResult>();
  const [compareUser, setCompareUser] = useState('');
  const [compareRecord, setCompareRecord] = useState('');
  const [recheckStatus, setRecheckStatus] = useState('');
  const [presetDiff, setPresetDiff] = useState<{ app: Rule<'app'>[]; record: Rule<'record'>[] }>();

  useEffect(() => {
    void api<AclConfiguration>(root + '/draft/acl', session.token).then((result) => {
      setAcl({
        app: result.app.map(({ id: _id, ...rule }) => rule),
        record: result.record.map(({ id: _id, ...rule }) => rule),
        field: result.field.map(({ id: _id, ...rule }) => rule),
      });
    }).catch((error) => setError(message(error)));
    if (session.profile.isAdmin) void api<DirectoryData>('/tenant/directory', session.token).then(setDirectory).catch(() => undefined);
  }, [root, session.token]);

  function change<L extends Layer>(layer: L, index: number, rule: Rule<L> | null) {
    const base = acl ?? empty;
    const rows = [...base[layer]];
    if (rule) rows[index] = rule;
    else rows.splice(index, 1);
    setAcl({ ...base, [layer]: rows });
  }

  async function run(action: () => Promise<void>) {
    setBusy(true); setError(''); setStatus('');
    try { await action(); } catch (error) { setError(message(error)); } finally { setBusy(false); }
  }

  function evaluate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    void run(async () => {
      setPreview(await api<Preview>(root + '/permissions/preview', session.token, json('POST', {
        userId: values.get('user'),
        ...(mode === 'record' && { recordId: values.get('record') }),
        ...(mode === 'conditions' && { conditions }),
      })));
    });
  }

  return <section className="stack">
    {error && <p className="error" role="alert">{error}</p>}
    {status && <p role="status">{status}</p>}
    {permissionUnreflected && <div className="warning" role="alert" data-testid="acl-unreflected">
      <p>{t('coreB2AclUnreflected')}</p>
      {onOpenDesigner && <button type="button" onClick={onOpenDesigner}>{t('coreB2OpenDesignerPublish')}</button>}
    </div>}
    {acl && <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      void run(async () => {
        await api(root + '/draft/acl', session.token, json('PUT', acl));
        await refresh();
        // CORE-B2 (contract SS2.3 item 2): saving permissions only writes
        // the draft -- the status must say so in the contract's words,
        // never imply the change is already in effect.
        setStatus(t('coreB2AclUnreflected'));
      });
    }}>
      <fieldset className="stack"><legend>{t('f1AppPermissions')}</legend>
        {acl.app.map((rule, i) => <div className="inline" key={i}>
          <Actions actions={appActions} value={rule.action} onChange={(action) => change('app', i, { ...rule, action })} />
          <Subject subject={rule.subject} fields={fields} directory={directory} allowField={false}
            onChange={(subject) => change('app', i, { ...rule, subject: subject as AclSubject })} />
          <button type="button" onClick={() => change('app', i, null)}>{t('f1RemoveAppRule')}</button>
        </div>)}
        <button type="button" onClick={() => change('app', acl.app.length, { action: 'view', subject: { kind: 'user', id: '' } })}>{t('f1AddAppRule')}</button>
      </fieldset>
      <fieldset className="stack"><legend>{t('f1RecordPermissions')}</legend>
        {acl.record.map((rule, i) => <div className="panel stack" key={i}>
          <div className="inline">
            <Actions actions={recordActions} value={rule.action} onChange={(action) => change('record', i, { ...rule, action })} />
            <Subject subject={rule.subject} fields={fields} directory={directory} allowField
              onChange={(subject) => change('record', i, { ...rule, subject })} />
          </div>
          <Conditions conditions={rule.conditions} fields={fields}
            onChange={(conditions) => change('record', i, { ...rule, conditions })} />
          <button type="button" onClick={() => change('record', i, null)}>{t('f1RemoveRecordRule')}</button>
        </div>)}
        <button type="button" onClick={() => change('record', acl.record.length, {
          action: 'view', subject: { kind: 'user', id: '' }, conditions: [],
        })}>{t('f1AddRecordRule')}</button>
      </fieldset>
      <fieldset className="stack"><legend>{t('f1FieldPermissions')}</legend>
        {acl.field.map((rule, i) => <div className="inline" key={i}>
          <label>{t('f1Field')} <select value={rule.fieldId} required onChange={(event) => change('field', i, { ...rule, fieldId: event.target.value })}>
            <option value="">{t('f1ChooseField')}</option>
            {fields.map(({ fieldId, name }) => <option key={fieldId} value={fieldId}>{name}</option>)}
          </select></label>
          <Actions actions={fieldActions} value={rule.action} onChange={(action) => change('field', i, { ...rule, action })} />
          <Subject subject={rule.subject} fields={fields} directory={directory} allowField={false}
            onChange={(subject) => change('field', i, { ...rule, subject: subject as AclSubject })} />
          <button type="button" onClick={() => change('field', i, null)}>{t('f1RemoveFieldRule')}</button>
        </div>)}
        <button type="button" disabled={!fields.length} onClick={() => change('field', acl.field.length, {
          fieldId: '', action: 'view', subject: { kind: 'user', id: '' },
        })}>{t('f1AddFieldRule')}</button>
      </fieldset>
      <button type="submit" disabled={busy}>{t('f1SavePermissionsDraft')}</button>
    </form>}
    <div className="stack">
      <div className="inline">
        <button type="button" disabled={!acl} onClick={() => {
          // R2 TRACK-B (B-M07): the colleagues preset is an incremental
          // merge, never a replacement. On a blank ACL it initialises
          // directly; on an ACL that already carries rules the additions
          // are shown first and applied only after explicit confirmation.
          const base = acl ?? empty;
          const additions = colleaguePresetAdditions(base);
          if (!additions.app.length && !additions.record.length) {
            setStatus(t('tcPresetNoAdditions'));
            return;
          }
          const isBlank = !base.app.length && !base.record.length && !base.field.length;
          if (isBlank) {
            setAcl(mergeColleaguePreset(base));
            setStatus(t('tcPresetApplied'));
            return;
          }
          setPresetDiff(additions);
        }}>{t('tcPresetColleagues')}</button>
      </div>
      {presetDiff && <div className="warning" role="alert" data-testid="preset-diff">
        <p><strong>{t('tcPresetDiffTitle')}</strong></p>
        <ul className="plain">
          {presetDiff.app.map((rule, index) => <li key={'a' + index}>app: {rule.action} / everyone</li>)}
          {presetDiff.record.map((rule, index) => <li key={'r' + index}>record: {rule.action} / everyone</li>)}
        </ul>
        <div className="inline">
          <button type="button" disabled={busy} onClick={() => {
            setAcl((current) => mergeColleaguePreset(current ?? empty));
            setPresetDiff(undefined);
            setStatus(t('tcPresetApplied'));
          }}>{t('tcPresetConfirm')}</button>
          <button type="button" disabled={busy} onClick={() => setPresetDiff(undefined)}>{t('entryCancel')}</button>
        </div>
      </div>}
    </div>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      void run(async () => {
        setRecheckStatus('');
        setCompare(await api<CompareResult>(root + '/permissions/compare', session.token, json('POST', {
          userId: compareUser, ...(compareRecord && { recordId: compareRecord }),
        })));
      });
    }}>
      <h3>{t('tcCompareTitle')}</h3>
      {directory ? <label>{t('f1TargetUser')} <select value={compareUser} required onChange={(event) => setCompareUser(event.target.value)}>
        <option value="">{t('f1SelectUser')}</option>
        {directory.members.filter(({ disabledAt }) => !disabledAt).map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      </select></label> : <label>{t('f1TargetUserId')} <input value={compareUser} required onChange={(event) => setCompareUser(event.target.value)} /></label>}
      <label>{t('f1RecordId')} <input value={compareRecord} onChange={(event) => setCompareRecord(event.target.value)} /></label>
      <button disabled={busy}>{t('tcCompareTitle')}</button>
    </form>
    {compare && <>
      <PermissionCompare result={compare} isManager={Boolean(session.profile.isAdmin)}
        targetLabel={directory?.members.find(({ id }) => id === compare.targetUserId)?.label ?? compare.targetUserId} />
      <div className="inline">
        <button type="button" disabled={busy} onClick={() => void run(async () => {
          // R2 TRACK-B (B-M03): recheck is a server-verified claim, not a
          // second optimistic comparison. The server binds it to the
          // compared draft version and the same target x record, and only
          // reports success when that draft is exactly what is published.
          const result = await api<{ ok: boolean; reason: string; compare?: CompareResult }>(
            root + '/permissions/compare/recheck', session.token, json('POST', {
              userId: compare.targetUserId, ...(compare.recordId && { recordId: compare.recordId }),
              ...(compare.draftVersion !== undefined && { draftVersion: compare.draftVersion }),
            }));
          if (result.compare) setCompare(result.compare);
          setRecheckStatus(!result.ok && result.reason === 'draft-not-published' ? t('tcRecheckNotPublished')
            : result.ok ? t('tcRecheckOk') : t('tcRecheckMismatch'));
        })}>{t('tcRecheck')}</button>
        {recheckStatus && <p role="status">{recheckStatus}</p>}
      </div>
    </>}
    <form className="stack" onSubmit={evaluate}>
      <h3>{t('f1PreviewPermissions')}</h3>
      {directory ? <label>{t('f1TargetUser')} <select name="user" required><option value="">{t('f1SelectUser')}</option>
        {directory.members.filter(({ disabledAt }) => !disabledAt).map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      </select></label> : <label>{t('f1TargetUserId')} <input name="user" required /></label>}
      <label>{t('f1PreviewScope')} <select value={mode} onChange={(event) => setMode(event.target.value as typeof mode)}>
        <option value="record">{t('f1RecordId')}</option><option value="conditions">{t('f1MatchingRecords')}</option><option value="app">{t('f1Application')}</option>
      </select></label>
      {mode === 'record' && <label>{t('f1RecordId')} <input name="record" required /></label>}
      {mode === 'conditions' && <Conditions fields={app.fields} conditions={conditions} onChange={setConditions} />}
      <button disabled={busy || (mode === 'conditions' && !conditions.length)}>{t('f1EvaluatePermissions')}</button>
    </form>
    {preview && <section className="stack" aria-label={t('f1PermissionPreviewResult')}>
      {preview.matchedRecords !== undefined && <p>{t('f1PermissionMatched', { count: preview.matchedRecords })}</p>}
      <Decisions title={t('f1Application')} decisions={preview.app} />
      <Decisions title={t('viewRecords')} decisions={preview.record} />
      {Object.entries(preview.fields).map(([id, decisions]) =>
        <Decisions key={id} title={fields.find(({ fieldId }) => fieldId === id)?.name ?? id} decisions={decisions} />)}
    </section>}
  </section>;
}

function Decisions({ title, decisions }: { title: string; decisions: Record<string, Decision> }) {
  const { t } = useLanguage();
  return <details open>
    <summary>{title}</summary>
    <dl>{Object.entries(decisions).map(([action, { allowed, matched, allowedRecords }]) => <div key={action}>
      <dt>{action}</dt><dd>{allowed ? t('f1Allowed') : t('f1Denied')}{allowedRecords !== undefined && ' · ' + t('f1PermittedRecords', { count: allowedRecords })}
        {matched.length > 0 && <ul>{matched.map((rule) => <li key={rule}>{rule}</li>)}</ul>}</dd>
    </div>)}</dl>
  </details>;
}
