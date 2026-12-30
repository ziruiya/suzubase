import { directoryType, type DirectoryType, type SelectorOptions } from './selector-options';
import { calculationDisplayFormats, isAppIconKey, isRecordInput, multiOptionFieldTypes, type FieldAttributes, type FieldType, type FormLayout, type ViewConfiguration } from '@suzubase/shared-types';
import { AppIconPicker } from './app-icon';
import { useEffect, useState, type FormEvent } from 'react';
import { FormDesigner, type DraftStateInfo } from './form-designer';
import { localizedField, LanguageSwitcher, useLanguage } from './i18n';
import { PermissionsSettings } from './permissions-settings';
import { CustomizationGovernanceAppPanel } from './customization-governance';
import { NotificationSettings } from './notification-settings';
import { WorkflowSettings } from './workflow-settings';
import { AutomationSettings } from './automation-settings';
import { AppSpaceSettings } from './spaces';
import { ViewSettings } from './view-settings';
import { IndexSettings } from './index-settings';
import { CsvExport } from './csv-export';
import { ExportPanel } from './import-export';
import { CategorySettings } from './category-settings';
import { formatMemberTimestamp, api, ApiError, appPath, download, json, message, type App, type AppSummary, type Field, type Session } from './api';
import { ActionsSettings } from './actions-settings';
import { IntegrationsPanel } from './integrations';
import { PublicFormsSettings } from './public-forms';
import { ChartSettings } from './charts';
import { PublishImpactPanel, removeColleaguePresetFromDraft, type ImpactUnknown, type PublishImpactData } from './publish-impact';
import { PublishProblemsReport, type PublishProblem } from './publish-problems';

type Draft = ViewConfiguration & { version: number | null; status: string | null; revision: number; layoutRevision: number; fields: Field[]; publishedFields: Field[]; formLayout: FormLayout; state?: DraftStateInfo };

const attributeLengthTypes = new Set(['text', 'multiline', 'url', 'phone', 'email']);
const attributeDefaultTypes = new Set(['text', 'multiline', 'url', 'phone', 'email', 'number', 'radio', 'select', 'checkbox', 'multiselect', 'date', 'time', 'datetime', 'user', 'organization', 'group']);

function SelectorCandidatePicker({ type, selected = [], path, token }: {
  type: DirectoryType; selected?: string[]; path: string; token: string;
}) {
  const { t } = useLanguage();
  const [directory, setDirectory] = useState<SelectorOptions>();
  const [error, setError] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    void api<SelectorOptions>(path + '/workflow/directory', token, { signal: abort.signal })
      .then((result) => { if (!abort.signal.aborted) setDirectory(result); })
      .catch((entry) => { if (!abort.signal.aborted) setError(message(entry)); });
    return () => abort.abort();
  }, [path, token]);
  if (!directory) return <>
    {selected.map((id) => <input key={id} type="hidden" name="attr.selectorCandidates" value={id} />)}
    <p role="status">{error || t('f1LoadingSelectorCandidates')}</p>
  </>;
  const options = directory[type];
  return <label>{t('f1FieldCandidates')}
    <select multiple name="attr.selectorCandidates" defaultValue={selected}>
      {options.map(({ id, name, disabled }) => <option key={id} value={id}>
        {name}{disabled ? t('f1DisabledBadge') : ''}
      </option>)}
      {selected.filter((id) => !options.some((option) => option.id === id)).map((id) =>
        <option key={id} value={id}>{id} {t('f1Unavailable')}</option>)}
    </select>
  </label>;
}

/** R1-00 designer controls for FieldDefinition.attributes (uncontrolled, FormData-driven like the rest of this file). */
export function AttributeFields({ type, initial, path, token }: {
  type: FieldType; initial?: FieldAttributes | null; path: string; token: string;
}) {
  const { t } = useLanguage();
  const attributes = initial ?? undefined;
  const defaultText = Array.isArray(attributes?.defaultValue) ? attributes.defaultValue.join('\n')
    : attributes?.defaultValue === '$$now' ? '' : attributes?.defaultValue ?? '';
  return <fieldset><legend>{t('f1FieldAttributes')}</legend>
    {isRecordInput(type) && <label className="option"><input type="checkbox" name="attr.hideName" defaultChecked={attributes?.hideName} /> {t('f1HideFieldName')}</label>}
    {directoryType(type) && <SelectorCandidatePicker key={type} type={type} selected={attributes?.selectorCandidates} path={path} token={token} />}
    {attributeDefaultTypes.has(type) && <>
      {multiOptionFieldTypes.has(type)
        ? <label>{t('f1DefaultOptions')} <textarea name="attr.default" defaultValue={defaultText} /></label>
        : <label>{t('f1DefaultValue')} <input name="attr.default" defaultValue={defaultText} /></label>}
      {['date', 'time', 'datetime'].includes(type) && <label className="option"><input type="checkbox" name="attr.defaultNow" defaultChecked={attributes?.defaultValue === '$$now'} /> {t('f1DefaultNow')}</label>}
    </>}
    {attributeLengthTypes.has(type) && <>
      <label>{t('f1MinLength')} <input name="attr.minLength" type="number" min={0} max={100000} defaultValue={attributes?.minLength} /></label>
      <label>{t('f1MaxLength')} <input name="attr.maxLength" type="number" min={0} max={100000} defaultValue={attributes?.maxLength} /></label>
    </>}
    {type === 'number' && <>
      <label>{t('f1MinValue')} <input name="attr.minValue" defaultValue={attributes?.minValue} /></label>
      <label>{t('f1MaxValue')} <input name="attr.maxValue" defaultValue={attributes?.maxValue} /></label>
    </>}
    {(type === 'number' || type === 'calculation') && <>
      <label>{t('f1Decimals')} <input name="attr.decimalPlaces" type="number" min={0} max={30} defaultValue={attributes?.decimalPlaces} /></label>
      <label>{t('f1Rounding')} <select name="attr.roundingMode" defaultValue={attributes?.roundingMode ?? 'half-up'}>
        <option value="half-up">{t('f1HalfUp')}</option><option value="floor">{t('f1RoundDown')}</option>
        <option value="ceil">{t('f1RoundUp')}</option></select></label>
      <label className="option"><input type="checkbox" name="attr.grouping" defaultChecked={attributes?.thousandsSeparator} /> {t('f1Thousands')}</label>
      <label>{t('f1UnitSymbol')} <input name="attr.unit" maxLength={16} defaultValue={attributes?.unit?.symbol} /></label>
      <label>{t('f1UnitPosition')} <select name="attr.unitPosition" defaultValue={attributes?.unit?.position ?? 'suffix'}>
        <option value="suffix">{t('f1AfterValue')}</option><option value="prefix">{t('f1BeforeValue')}</option></select></label>
    </>}
    {type === 'calculation' && <>
      <label>{t('f1DisplayFormat')} <select name="attr.displayFormat" defaultValue={attributes?.displayFormat ?? ''}>
        <option value="">{t('f1PlainNumber')}</option>
        {calculationDisplayFormats.map((format) => <option key={format} value={format}>{format}</option>)}
      </select></label>
      <label className="option"><input type="checkbox" name="attr.hideFormula" defaultChecked={attributes?.hideFormula} /> {t('f1HideFormula')}</label>
    </>}
    {(type === 'radio' || type === 'checkbox') && <label>{t('f1Arrangement')} <select name="attr.arrangement" defaultValue={attributes?.arrangement ?? 'horizontal'}>
      <option value="horizontal">{t('f1Horizontal')}</option><option value="vertical">{t('f1Vertical')}</option></select></label>}
    {type === 'attachment' && <label>{t('f1ThumbnailSize')} <select name="attr.thumbnailSize" defaultValue={attributes?.thumbnailSize ?? ''}>
      <option value="">{t('f1Default')}</option><option>50</option><option>150</option><option>250</option><option>500</option></select></label>}
  </fieldset>;
}

/** Builds FieldAttributes from the AttributeFields controls; undefined when nothing is set. */
export function attributesFromForm(input: FormData, type: FieldType): FieldAttributes | undefined {
  const attributes: FieldAttributes = {};
  const text = (name: string) => { const value = String(input.get('attr.' + name) ?? '').trim(); return value || undefined; };
  const int = (name: string) => { const value = text(name); return value === undefined ? undefined : Number(value); };
  if (directoryType(type)) {
    const candidates = input.getAll('attr.selectorCandidates').map(String);
    if (candidates.length) attributes.selectorCandidates = candidates;
  }
  if (isRecordInput(type) && input.has('attr.hideName')) attributes.hideName = true;
  if (attributeDefaultTypes.has(type)) {
    if (input.has('attr.defaultNow')) attributes.defaultValue = '$$now';
    else {
      const value = text('default');
      if (value !== undefined) attributes.defaultValue = multiOptionFieldTypes.has(type)
        ? value.split('\n').map((entry) => entry.trim()).filter(Boolean) : value;
    }
  }
  if (attributeLengthTypes.has(type)) {
    const min = int('minLength'); if (min !== undefined) attributes.minLength = min;
    const max = int('maxLength'); if (max !== undefined) attributes.maxLength = max;
  }
  if (type === 'number') {
    const min = text('minValue'); if (min) attributes.minValue = min;
    const max = text('maxValue'); if (max) attributes.maxValue = max;
  }
  if (type === 'number' || type === 'calculation') {
    const places = int('decimalPlaces'); if (places !== undefined) attributes.decimalPlaces = places;
    const rounding = text('roundingMode'); if (rounding) attributes.roundingMode = rounding as FieldAttributes['roundingMode'];
    if (input.has('attr.grouping')) attributes.thousandsSeparator = true;
    const unit = text('unit');
    if (unit) attributes.unit = { symbol: unit, position: input.get('attr.unitPosition') === 'prefix' ? 'prefix' : 'suffix' };
  }
  if (type === 'calculation') {
    const format = text('displayFormat');
    if (format) attributes.displayFormat = format as FieldAttributes['displayFormat'];
    if (input.has('attr.hideFormula')) attributes.hideFormula = true;
  }
  if (type === 'radio' || type === 'checkbox') attributes.arrangement = input.get('attr.arrangement') === 'vertical' ? 'vertical' : 'horizontal';
  if (type === 'attachment') {
    const size = int('thumbnailSize');
    if (size !== undefined) attributes.thumbnailSize = size as FieldAttributes['thumbnailSize'];
  }
  return Object.keys(attributes).length ? attributes : undefined;
}
const tabs = ['Form', 'Views', 'Charts', 'Categories', 'Workflow', 'Automation', 'Notifications', 'Permissions', 'Customization', 'General', 'Actions', 'Integrations', 'Import / export', 'Indexes', 'Public forms'] as const;
const tabLabels = {
  "Form": 'f1TabForm',
  "Views": 'viewsTab',
  "Charts": 'f1TabCharts',
  "Categories": 'f1TabCategories',
  "Workflow": 'f1TabWorkflow',
  "Automation": 'f1TabAutomation',
  "Notifications": 'f1TabNotifications',
  "Permissions": 'f1TabPermissions',
  "Customization": 'f1TabCustomization',
  "General": 'f1TabGeneral',
  "Actions": 'f1TabActions',
  "Integrations": 'f1TabIntegrations',
  "Import / export": 'f1TabImport',
  "Indexes": 'f1TabIndexes',
  "Public forms": 'j2PublicForms',
} as const;


type CustomizationResource = {
  id: string;
  name: string;
  kind: 'javascript' | 'css';
  sha256: string;
  version: number;
  sortOrder: number;
  enabled: boolean;
};

type CustomizationResourceVersion = { version: number; kind: 'javascript' | 'css'; sha256: string; createdAt: string };

function CustomizationSettings({ app, session }: { app: App; session: Session }) {
  const { t } = useLanguage();
  const path = appPath(app.id) + '/customization/resources';
  const [items, setItems] = useState<CustomizationResource[]>([]);
  const [versions, setVersions] = useState<Record<string, CustomizationResourceVersion[]>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const refresh = async () => setItems(await api<CustomizationResource[]>(path, session.token));
  useEffect(() => { void refresh().catch((entry) => setError(message(entry))); }, [app.id]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError('');
    const form = event.currentTarget;
    const input = new FormData(form);
    try {
      await api(path, session.token, json('POST', {
        name: input.get('name'),
        kind: input.get('kind'),
        content: input.get('content'),
        sortOrder: Number(input.get('sortOrder') || 0),
        enabled: input.has('enabled'),
      }));
      form.reset();
      await refresh();
    } catch (entry) { setError(message(entry)); } finally { setBusy(false); }
  }

  async function patch(id: string, body: Record<string, unknown>) {
    setBusy(true); setError('');
    try {
      await api(path + '/' + id, session.token, json('PATCH', body));
      await refresh();
    } catch (entry) { setError(message(entry)); } finally { setBusy(false); }
  }

  async function remove(id: string) {
    if (!window.confirm(t('f1ConfirmDeleteCustomization'))) return;
    setBusy(true); setError('');
    try {
      await api(path + '/' + id, session.token, { method: 'DELETE' });
      await refresh();
    } catch (entry) { setError(message(entry)); } finally { setBusy(false); }
  }

  async function toggleVersions(id: string) {
    if (Object.hasOwn(versions, id)) {
      setVersions((current) => { const next = { ...current }; delete next[id]; return next; });
      return;
    }
    setBusy(true); setError('');
    try {
      const entries = await api<CustomizationResourceVersion[]>(path + '/' + id + '/versions', session.token);
      setVersions((current) => ({ ...current, [id]: entries }));
    } catch (entry) { setError(message(entry)); } finally { setBusy(false); }
  }

  async function rollback(id: string, version: number) {
    if (!window.confirm(t('f1ConfirmRestoreCustomization', { version }))) return;
    setBusy(true); setError('');
    try {
      await api(path + '/' + id + '/rollback', session.token, json('POST', { version }));
      setVersions((current) => { const next = { ...current }; delete next[id]; return next; });
      await refresh();
    } catch (entry) { setError(message(entry)); } finally { setBusy(false); }
  }

  async function emergencyDisable() {
    if (!window.confirm(t('f1ConfirmDisableCustomization'))) return;
    setBusy(true); setError('');
    try {
      await api(appPath(app.id) + '/customization/emergency-disable', session.token, json('POST'));
      await refresh();
    } catch (entry) { setError(message(entry)); } finally { setBusy(false); }
  }

  async function reorder(index: number, direction: -1 | 1) {
    const next = index + direction;
    if (next < 0 || next >= items.length) return;
    const reordered = [...items];
    [reordered[index], reordered[next]] = [reordered[next], reordered[index]];
    const updates = reordered.map((item, position) => ({ id: item.id, sortOrder: position }));
    setBusy(true); setError('');
    try {
      await api(path + '/reorder', session.token, json('POST', { items: updates }));
      await refresh();
    } catch (entry) { setError(message(entry)); } finally { setBusy(false); }
  }

  return <section className="stack">
    <h3>{t('f1DesktopCustomization')}</h3>
    <p className="muted">{t('f1CustomizationHelp')}</p>
    {error && <p role="alert" className="error">{error}</p>}
    <button type="button" className="danger" disabled={busy} onClick={() => void emergencyDisable()}>
      {t('f1DisableCustomization')}
    </button>
    <ul className="plain">{items.map((item, index) => <li className="stack" key={item.id}>
      <div className="inline spread"><strong>{item.name}</strong><span className="muted">{item.kind} · v{item.version}</span></div>
      <code>{item.sha256}</code>
      <div className="inline">
        <button type="button" disabled={busy} onClick={() => void patch(item.id, { enabled: !item.enabled })}>{t(item.enabled ? 'f1Disable' : 'f1Enable')}</button>
        <button type="button" disabled={busy} onClick={() => void toggleVersions(item.id)}>
          {t(Object.hasOwn(versions, item.id) ? 'f1HideVersions' : 'f1VersionHistory')}
        </button>
        <button type="button" disabled={busy || index === 0} onClick={() => void reorder(index, -1)}>{t('f1MoveUp')}</button>
        <button type="button" disabled={busy || index === items.length - 1} onClick={() => void reorder(index, 1)}>{t('f1MoveDown')}</button>
        <button type="button" disabled={busy} onClick={() => void remove(item.id)}>{t('f1Delete')}</button>
      </div>
      {versions[item.id] && <ol aria-label={t('f1ItemVersions', { name: item.name })} className="plain">
        {versions[item.id].map((version) => <li className="inline spread" key={version.version}>
          <span>v{version.version} · {version.kind} · {formatMemberTimestamp(version.createdAt, session.profile)}</span>
          <button type="button" disabled={busy || version.version === item.version}
            onClick={() => void rollback(item.id, version.version)}>{t('f1RestoreVersion')}{version.version}</button>
        </li>)}
      </ol>}
    </li>)}</ul>
    <form className="stack" onSubmit={submit}>
      <label>{t('f1Name')} <input name="name" required maxLength={120} /></label>
      <label>{t('f1Type')} <select name="kind"><option value="javascript">{t('f1JavaScript')}</option><option value="css">{t('f1Css')}</option></select></label>
      <label>{t('f1Content')} <textarea name="content" required maxLength={2097152} rows={12} /></label>
      <label>{t('f1SortOrder')} <input name="sortOrder" type="number" min={0} max={100000} defaultValue={0} /></label>
      <label className="option"><input name="enabled" type="checkbox" defaultChecked /> {t('f1Enabled')}</label>
      <button className="primary" type="submit" disabled={busy}>{t('f1Upload')}</button>
    </form>
  </section>;
}

/** CORE-B6 (F7): the settings page is the natural home for deleting the
 * application, but it offered no entry at all (5C: all five gate groups
 * searched the settings tabs in vain). This section soft-deletes the app
 * through the existing lifecycle endpoint: the app lands in the app
 * recycle bin, from where it can be restored for 14 days or permanently
 * purged (the existing purge-task channel). The server enforces the
 * management scope; this section only renders inside Settings, which
 * itself requires app.can.manage. */
function DeleteAppSection({ app, token }: { app: App; token: string }) {
  const { t } = useLanguage();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function remove() {
    setBusy(true); setError('');
    try {
      await api(appPath(app.id), token, json('DELETE'));
      window.location.assign('/');
    } catch (entry) { setError(message(entry)); setBusy(false); }
  }
  return <section className="stack danger-zone" aria-label={t('f1DeleteAppSection')}>
    <h3>{t('f1DeleteAppSection')}</h3>
    <p className="muted">{t('f1DeleteAppHelp')}</p>
    {error && <p role="alert" className="error">{error}</p>}
    {confirming ? <div className="inline">
      <span>{t('f1DeleteAppConfirm', { name: app.name })}</span>
      <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>{t('f1DeleteAppSubmit')}</button>
      <button type="button" disabled={busy} onClick={() => setConfirming(false)}>{t('f1Cancel')}</button>
    </div> : <div className="inline">
      <button type="button" className="danger" disabled={busy} onClick={() => setConfirming(true)}>{t('f1DeleteApp')}</button>
    </div>}
  </section>;
}

export function Settings({ app, session, narrow, onClose, reload, initialTab, onAddRecord }: {
  app: App; session: Session; narrow: boolean; onClose: () => void; reload: () => Promise<void>;
  initialTab?: (typeof tabs)[number];
  onAddRecord?: () => void;
}) {
  const { token } = session;
  const { language, t } = useLanguage();
  const path = appPath(app.id);
  const [tab, setTab] = useState<(typeof tabs)[number]>(initialTab ?? 'Form');
  const [viewPending, setViewPending] = useState(false);
  const [legacyViews, setLegacyViews] = useState(false);
  const [draft, setDraft] = useState<Draft>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // A3: publish outcomes render through the shared structured report
  // component -- never as a raw JSON dump.
  const [preflight, setPreflight] = useState<{ problems?: PublishProblem[]; warnings?: PublishProblem[];
    skippedDependencies?: string[]; softDeletedRecords?: number;
    migrationReport?: { migrated?: number; incompatibleValues?: PublishProblem[] };
    resolvedDependencies?: unknown[] }>();
  const [migration, setMigration] = useState('');
  const [workflowFallback, setWorkflowFallback] = useState(false);
  // Batch 1 segment B (P2-01): a settings-tab publish refused for the
  // impact gate shows the itemised impact panel (never a bare error code or
  // a raw JSON dump); confirming re-publishes with the guard and the
  // per-item acknowledgements.
  const [impact, setImpact] = useState<PublishImpactData>();
  const [unacknowledged, setUnacknowledged] = useState<ImpactUnknown[]>([]);
  const [shareColleagues, setShareColleagues] = useState(false);
  // CORE-B9 item 2: app icon selection (domain keys or null). Seeded
  // from the app row; a legacy out-of-domain value shows as "none" in
  // the picker and is only replaced when the admin picks a new icon.
  const [iconChoice, setIconChoice] = useState<string | null>(
    isAppIconKey(app.icon) ? app.icon : null);
  const definitions = (draft?.version ? draft.fields : draft?.publishedFields ?? app.fields)
    .map((field) => localizedField(field, language));
  const layout = draft?.formLayout ?? app.formLayout;
  const views: ViewConfiguration = {
    defaultId: draft ? draft.defaultId : app.defaultId,
    views: draft ? draft.views : app.views,
  };
  async function refreshDraft() {
    const next = await api<Draft>(path + '/draft', token);
    setDraft(next);
    return next;
  }
  useEffect(() => { void refreshDraft().catch((error) => setError(message(error))); }, [app.id]);

  async function run(action: () => Promise<void>) {
    setError('');
    setNotice('');
    setBusy(true);
    try { await action(); } catch (error) { setError(message(error)); } finally { setBusy(false); }
  }

  async function publishFromSettings(guard?: { current: PublishImpactData; acknowledged: string[] }) {
    setPreflight(undefined);
    const migrationBody = migration || workflowFallback ? { migration: { incompatible: migration || 'reject',
      ...(workflowFallback && { workflowAssignees: 'administrator-pool' }) } } : {};
    const guardBody = guard ? {
      expectedBaseVersion: guard.current.baseVersion,
      ...(guard.current.impactDigest ? { expectedImpactDigest: guard.current.impactDigest } : {}),
      acknowledgeLowRiskUnknowns: guard.acknowledged,
      shareWithColleagues: shareColleagues,
    } : {};
    const body = { ...migrationBody, ...guardBody };
    try {
      const result = await api<{ migrationReport?: { migrated?: number; incompatibleValues?: PublishProblem[] };
        resolvedDependencies?: unknown[]; warnings?: PublishProblem[]; softDeletedRecords?: number }>(path + '/publish', token,
        json('POST', Object.keys(body).length ? body : undefined));
      setPreflight({ migrationReport: result.migrationReport, resolvedDependencies: result.resolvedDependencies,
        warnings: result.warnings, softDeletedRecords: result.softDeletedRecords });
      setWorkflowFallback(false);
      setMigration('');
      setImpact(undefined); setUnacknowledged([]); setShareColleagues(false);
      await refreshDraft(); await reload(); setNotice(active === 'Views' && !legacyViews ? t('viewPublished') : t('f1SchemaPublished'));
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        const conflict = error.body as { impact?: PublishImpactData; staleImpact?: boolean;
          blockingUnknowns?: unknown[]; unacknowledgedUnknowns?: ImpactUnknown[] } | undefined;
        await refreshDraft();
        if (conflict?.impact && (conflict.staleImpact || conflict.blockingUnknowns || conflict.unacknowledgedUnknowns)) {
          // CORE-B6 (F2): same default rule as the designer -- when the
          // panel is shown and the projected audience is everyone, the
          // share checkbox starts ticked and the impact is recomputed
          // with that value, so the confirm sends the displayed digest.
          if (!shareColleagues && conflict.impact.audience?.viewEveryone && conflict.impact.audience?.createEveryone) {
            const shared = await api<PublishImpactData>(path + '/publish/impact', token, json('POST', { shareWithColleagues: true }));
            setShareColleagues(true);
            setImpact(shared);
          } else {
            setImpact(conflict.impact);
          }
          setUnacknowledged(conflict.staleImpact ? [] : conflict.unacknowledgedUnknowns ?? []);
          throw new Error(conflict.staleImpact ? t('tcImpactStale') : t('publishConflictNotice'));
        }
        setPreflight(error.body);
      }
      throw error;
    }
  }

  async function changeShare(value: boolean) {
    await run(async () => {
      // CORE-B1: unchecking must also remove a colleague preset that
      // already sits on the draft (creation default). The checkbox stays
      // the user's explicit intent and is never re-synced from the
      // projected audience: publishFromSettings sends the checkbox value,
      // so it must remain exactly the value this impact was computed
      // with, or the server digest check fails as stale.
      if (!value && await removeColleaguePresetFromDraft(path, token)) await refreshDraft();
      setShareColleagues(value);
      const next = await api<PublishImpactData>(path + '/publish/impact', token, json('POST', { shareWithColleagues: value }));
      setImpact(next);
    });
  }

  const active = narrow ? 'Form' : tab;
  return <section className="panel stack">
    {active !== 'Form' && <div className="inline spread"><h2>{t('f1AppSettings')}</h2>
      <div className="inline"><LanguageSwitcher /><button type="button" onClick={onClose}>{t('f1BackToRecords')}</button></div></div>}
    {!narrow && <nav className="tabs" aria-label={t('f1AppSettings')}>{tabs.map((item) =>
      <button key={item} aria-current={active === item ? 'page' : undefined} onClick={() => { setTab(item); setViewPending(false); setLegacyViews(false); }}>{t(tabLabels[item])}</button>)}</nav>}
    {active !== 'Form' && notice && <p role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {active === 'Form' && draft && <FormDesigner
      app={app}
      session={session}
      definitions={definitions}
      layout={layout}
      views={views}
      hasUnpublished={!!draft.version}
      narrow={narrow}
      refreshDraft={refreshDraft}
      draftRevision={draft.revision ?? 0}
      draftLayoutRevision={draft.layoutRevision ?? 0}
      reload={reload}
      onClose={onClose}
      onAddRecord={onAddRecord}
      onOpenPermissions={() => setTab('Permissions')}
      draftState={draft?.state}
    />}
    {active === 'Views' && <ViewSettings app={app} configuration={views} fields={definitions} path={path}
      session={session} refresh={async () => { await refreshDraft(); }} onPending={setViewPending} onLegacy={setLegacyViews} />}
    {active === 'Charts' && <ChartSettings app={app} token={token} fields={definitions} path={path} refresh={async () => { await refreshDraft(); }} />}
    {active === 'Categories' && <CategorySettings app={app} token={token} />}
    {active === 'Workflow' && <WorkflowSettings app={app} token={token} fields={definitions} />}
    {active === 'Automation' && <AutomationSettings app={app} token={token} />}
    {active === 'Notifications' && <NotificationSettings appId={app.id} token={token} fields={definitions} onSaved={async () => { await refreshDraft(); }} />}
    {active === 'Permissions' && <PermissionsSettings app={app} fields={definitions} session={session} refresh={async () => { await refreshDraft(); }}
      permissionUnreflected={draft?.state?.permissionChanged ?? false}
      onOpenDesigner={() => setTab('Form')} />}
    {active === 'Customization' && <CustomizationSettings app={app} session={session} />}
    {active === 'Customization' && <CustomizationGovernanceAppPanel app={app} session={session} />}
    {active === 'General' && <form className="stack" onSubmit={(event) => {
      event.preventDefault(); const data = new FormData(event.currentTarget);
      void run(async () => {
        await api(path + '/settings', token, json('PATCH', {
          name: data.get('name'), description: data.get('description'), icon: iconChoice, localDrafts: data.has('drafts'), commentsEnabled: data.has('commentsEnabled'),
          inlineEditEnabled: data.has('inlineEdit'), thumbnailsEnabled: data.has('thumbnails'), adminMemo: data.get('adminMemo'),
          historyDisabled: data.has('historyDisabled'), maintenanceMode: data.has('maintenanceMode'),
          searchExcluded: data.has('searchExcluded'),
          fiscalYearStartMonth: Number(data.get('fiscalYearStartMonth') ?? 1),
        }));
        await reload(); setNotice(t('f1SettingsSaved'));
      });
    }}>
      <p>{t('f1AppCode')} <code>{app.code}</code></p>
      <label>{t('f1Name')} <input name="name" defaultValue={app.name} required /></label>
      <label>{t('f1Description')} <textarea name="description" defaultValue={app.description} /></label>
      <div><span>{t('b9AppIcon')}</span><AppIconPicker value={iconChoice} onChange={setIconChoice} /></div>
      <label>{t('f1AdminMemo')} <textarea name="adminMemo" defaultValue={app.adminMemo ?? ''} maxLength={4000}
        placeholder={t('f1AdminMemoHelp')} /></label>
      <label className="option"><input type="checkbox" name="drafts" defaultChecked={app.localDrafts} /> {t('f1LocalDrafts')}</label>
      <label className="option"><input type="checkbox" name="commentsEnabled" defaultChecked={app.commentsEnabled} /> {t('f1EnableComments')}</label>
      <label className="option"><input type="checkbox" name="inlineEdit" defaultChecked={app.inlineEditEnabled} /> {t('f1InlineEditing')}</label>
      <label className="option"><input type="checkbox" name="thumbnails" defaultChecked={app.thumbnailsEnabled !== false} /> {t('f1ShowThumbnails')}</label>
      <label className="option"><input type="checkbox" name="historyDisabled" defaultChecked={app.historyDisabled} /> {t('f1DisableHistory')}</label>
      <label className="option"><input type="checkbox" name="maintenanceMode" defaultChecked={app.maintenanceMode} /> {t('f1MaintenanceMode')}</label>
      <label className="option"><input type="checkbox" name="searchExcluded" defaultChecked={app.searchExcluded} /> {t('n4SearchExcluded')}</label>
      <label>{t('f1FiscalStart')} <select name="fiscalYearStartMonth" defaultValue={app.fiscalYearStartMonth ?? 1}>
        {Array.from({ length: 12 }, (_, index) => {
          const month = index + 1;
          return <option key={month} value={month}>{t('f1Month', { month })}</option>;
        })}</select></label>
      <button className="primary" disabled={busy}>{t('f1SaveSettings')}</button>
    </form>}
    {active === 'General' && <ReferencedByList path={path} token={token} />}
    {active === 'General' && <form className="stack" onSubmit={(event) => {
      event.preventDefault(); const data = new FormData(event.currentTarget);
      void run(async () => {
        const copy = await api<AppSummary>(path + '/copy', token, json('POST', {
          name: data.get('copyName'), code: data.get('copyCode'),
        }));
        setNotice(t('f1AppDuplicated', { name: copy.name }));
      });
    }}>
      <h3>{t('f1DuplicateApp')}</h3>
      <p className="muted">{t('f1DuplicateAppHelp')}</p>
      <label>{t('f1NewName')} <input name="copyName" required defaultValue={app.name + t('viewCopyName')} /></label>
      <label>{t('f1NewAppCode')} <input name="copyCode" required pattern="[a-z][a-z0-9_\-]{0,63}" /></label>
      <button disabled={busy}>{t('f1DuplicateAppSubmit')}</button>
    </form>}
    {active === 'General' && <AppSpaceSettings appId={app.id} token={token} />}
    {active === 'General' && <DeleteAppSection app={app} token={token} />}
    {active === 'Actions' && <ActionsSettings app={app} session={session} fields={definitions} />}
    {active === 'Integrations' && <IntegrationsPanel app={app} session={session} openTab={(tab) => setTab(tab as (typeof tabs)[number])} />}
    {active === 'Indexes' && <IndexSettings app={app} session={session} />}
    {active === 'Public forms' && <PublicFormsSettings app={app} session={session} />}
    {active === 'Import / export' && <div className="stack"><CsvSettings key={app.id} app={app} session={session} /><ExportPanel app={app} session={session} /></div>}
    {(active === 'Views' || active === 'Categories' || active === 'Permissions' || active === 'Notifications') && draft?.version && <div className="inline">
      <button className="primary" disabled={busy || (active === 'Views' && viewPending)} onClick={() => void run(async () => {
        setImpact(undefined); setUnacknowledged([]); setShareColleagues(false);
        await publishFromSettings();
      })}>{active === 'Views' && !legacyViews ? t('viewPublish') : t('f1PreflightPublish')}</button>
      {active === 'Views' && viewPending && <p>{t('viewPending')}</p>}
      <label>{t('f1DataMigration')} <select value={migration} onChange={(event) => setMigration(event.target.value)}>
        <option value="">{t('f1NoneSelected')}</option>
        <option value="reject">{t('f1CompatibleMigration')}</option>
        <option value="clear-optional">{t('f1ClearIncompatible')}</option>
      </select></label>
      <label className="option"><input type="checkbox" checked={workflowFallback} onChange={(event) =>
        setWorkflowFallback(event.target.checked)} /> {t('f1RerouteWorkflow')}</label>
    </div>}
    {active !== 'Form' && impact && <PublishImpactPanel impact={impact} shareColleagues={shareColleagues}
      onShareChange={(value) => void changeShare(value)} busy={busy} unacknowledged={unacknowledged}
      onCancel={() => { setImpact(undefined); setUnacknowledged([]); setShareColleagues(false); }}
      onConfirm={(acknowledged) => void run(async () => { await publishFromSettings({ current: impact, acknowledged }); })} />}
    {active !== 'Form' && preflight !== undefined && <div className="stack">
      <PublishProblemsReport problems={[...(preflight.problems ?? []), ...(preflight.migrationReport?.incompatibleValues ?? [])]}
        warnings={preflight.warnings} skippedDependencies={preflight.skippedDependencies}
        softDeletedRecords={preflight.softDeletedRecords} />
      {preflight.migrationReport?.migrated !== undefined && <p className="muted">{t('f1PublicationReport')}：{preflight.migrationReport.migrated}</p>}
    </div>}
  </section>;
}

function CsvSettings({ app, session }: { app: App; session: Session }) {
  const { t } = useLanguage();
  const path = appPath(app.id) + '/csv';
  const [job, setJob] = useState<{ id: string; imported: number; remaining: number; failed: number }>();
  const [error, setError] = useState('');
  type MappingSummary = { id: string; name: string };
  type SavedMapping = MappingSummary & { mapping: Record<string, string | null> };
  const [savedMappings, setSavedMappings] = useState<MappingSummary[]>([]);
  const [mappingId, setMappingId] = useState('');
  const [mappingName, setMappingName] = useState('');
  const [mappingText, setMappingText] = useState(() => JSON.stringify(
    Object.fromEntries(app.fields.map(({ code, fieldId }) => [code, fieldId])), null, 2,
  ));
  const [mappingBusy, setMappingBusy] = useState(false);
  const [mappingsLoading, setMappingsLoading] = useState(true);
  const mappingsPath = path + '/mappings';

  useEffect(() => {
    let active = true;
    void api<MappingSummary[]>(mappingsPath, session.token)
      .then((items) => { if (active) setSavedMappings(items); })
      .catch((error) => { if (active) setError(message(error)); })
      .finally(() => { if (active) setMappingsLoading(false); });
    return () => { active = false; };
  }, [mappingsPath, session.token]);

  async function changeMapping(action: () => Promise<void>) {
    setError('');
    setMappingBusy(true);
    try {
      await action();
    } catch (error) {
      setError(message(error));
    } finally {
      setMappingBusy(false);
    }
  }

  function useMapping(saved: SavedMapping) {
    setMappingText(JSON.stringify(saved.mapping, null, 2));
    setMappingId(saved.id);
  }

  async function preflight(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    const data = new FormData(event.currentTarget);
    try {
      setJob(await api(path + '/preflight', session.token, json('POST', {
        csv: data.get('csv'),
        ...(mappingId ? { mappingId } : { mapping: JSON.parse(mappingText) }),
      })));
    } catch (error) {
      setError(message(error));
    }
  }

  return <div className="stack">
    <CsvExport path={path + '/export'} token={session.token} onError={setError} />
    <form className="stack" onSubmit={(event) => void preflight(event)}>
      <label>{t('f1CsvText')} <textarea name="csv" rows={4} required /></label>
      <div className="inline">
        <label>{t('f1SavedMapping')} <select value={mappingId} disabled={mappingBusy} onChange={(event) => {
          const id = event.target.value;
          if (!id) { setMappingId(''); return; }
          void changeMapping(async () => useMapping(await api<SavedMapping>(mappingsPath + '/' + id, session.token)));
        }}>
          <option value="">{t('f1ManualJson')}</option>
          {savedMappings.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <button type="button" disabled={!mappingId || mappingBusy} onClick={() => void changeMapping(async () => {
          await api(mappingsPath + '/' + mappingId, session.token, { method: 'DELETE' });
          setSavedMappings((items) => items.filter(({ id }) => id !== mappingId));
          setMappingId('');
        })}>{t('f1DeleteMapping')}</button>
      </div>
      <label>{t('f1ColumnMapping')} <textarea name="mapping" rows={5} required value={mappingText}
        disabled={mappingBusy} onChange={(event) => {
          setMappingText(event.target.value);
          setMappingId('');
        }} /></label>
      <div className="inline">
        <label>{t('f1MappingName')} <input value={mappingName} maxLength={128} onChange={(event) => setMappingName(event.target.value)} /></label>
        <button type="button" disabled={!mappingName.trim() || mappingBusy || mappingsLoading} onClick={() => void changeMapping(async () => {
          const saved = await api<SavedMapping>(mappingsPath, session.token, json('POST', {
            name: mappingName, mapping: JSON.parse(mappingText),
          }));
          setSavedMappings((items) => [...items, { id: saved.id, name: saved.name }]);
          useMapping(saved);
          setMappingName('');
        })}>{t('f1SaveMapping')}</button>
      </div>
      <button className="primary" type="submit" disabled={mappingBusy}>{t('f1CsvPreflight')}</button>
    </form>
    {job && <div className="stack" role="status">
      <p>{job.imported} {t('f1Imported')} {job.remaining} {t('f1Ready')} {job.failed} {t('f1Failed')}</p>
      <div className="inline">
        {!!job.failed && <button onClick={() => void download(path + '/' + job.id + '/errors', session.token, 'import-errors.csv')
          .catch((error) => setError(message(error)))}>{t('f1DownloadErrorRows')}</button>}
        {!!job.remaining && <button onClick={() => void api<typeof job>(path + '/' + job.id + '/apply', session.token, json('POST', {
          offset: job.imported,
        })).then(setJob).catch((error) => setError(message(error)))}>{t('f1ImportNextBatch')}</button>}
      </div>
    </div>}
    {error && <p role="alert" className="error">{error}</p>}
  </div>;
}

/** R7-B (Q10): applications whose Lookup / related-record fields point at this app. */
function ReferencedByList({ path, token }: { path: string; token: string }) {
  const { t } = useLanguage();
  const [rows, setRows] = useState<{
    appId: string; appName: string; fieldId: string; fieldName: string; kind: 'lookup' | 'related';
  }[]>();
  useEffect(() => {
    let cancelled = false;
    void api<{ references: typeof rows }>(path + '/referenced-by', token)
      .then((output) => { if (!cancelled) setRows(output.references ?? []); })
      .catch(() => { if (!cancelled) setRows([]); });
    return () => { cancelled = true; };
  }, [path, token]);
  return <section aria-label={t('f1ReferencedBy')} className="stack">
    <h3>{t('f1ReferencedBy')}</h3>
    {rows === undefined ? <p>{t('f1Loading')}</p> : rows.length === 0
      ? <p>{t('f1NoReferences')}</p>
      : <ul>{rows.map((row) => <li key={row.appId + '/' + row.fieldId}>
          {row.appName} · {row.fieldName} ({t(row.kind === 'lookup' ? 'f1FieldLookup' : 'f1FieldRelated')})</li>)}</ul>}
  </section>;
}
