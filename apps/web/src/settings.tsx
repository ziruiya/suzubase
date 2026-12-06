import { directoryType, type DirectoryType, type SelectorOptions } from './selector-options';
import { calculationDisplayFormats, isRecordInput, multiOptionFieldTypes, type FieldAttributes, type FieldType, type FormLayout, type ViewConfiguration } from '@suzubase/shared-types';
import { useEffect, useState, type FormEvent } from 'react';
import { FormDesigner } from './form-designer';
import { localizedField, LanguageSwitcher, useLanguage } from './i18n';
import { PermissionsSettings } from './permissions-settings';
import { NotificationSettings } from './notification-settings';
import { WorkflowSettings } from './workflow-settings';
import { AutomationSettings } from './automation-settings';
import { AppSpaceSettings } from './spaces';
import { ViewSettings } from './view-settings';
import { IndexSettings } from './index-settings';
import { CsvExport } from './csv-export';
import { ExportPanel } from './import-export';
import { CategorySettings } from './category-settings';
import { api, ApiError, appPath, download, json, message, type App, type AppSummary, type Field, type Session } from './api';
import { ActionsSettings } from './actions-settings';
import { IntegrationsPanel } from './integrations';
import { ChartSettings } from './charts';

type Draft = ViewConfiguration & { version: number | null; status: string | null; fields: Field[]; publishedFields: Field[]; formLayout: FormLayout };

const attributeLengthTypes = new Set(['text', 'multiline', 'url', 'phone', 'email']);
const attributeDefaultTypes = new Set(['text', 'multiline', 'url', 'phone', 'email', 'number', 'radio', 'select', 'checkbox', 'multiselect', 'date', 'time', 'datetime', 'user', 'organization', 'group']);

function SelectorCandidatePicker({ type, selected = [], path, token }: {
  type: DirectoryType; selected?: string[]; path: string; token: string;
}) {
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
    <p role="status">{error || 'Loading selector candidates…'}</p>
  </>;
  const options = directory[type];
  return <label>Allowed candidates (leave empty to allow the entire directory)
    <select multiple name="attr.selectorCandidates" defaultValue={selected}>
      {options.map(({ id, name, disabled }) => <option key={id} value={id}>
        {name}{disabled ? '（已停用）' : ''}
      </option>)}
      {selected.filter((id) => !options.some((option) => option.id === id)).map((id) =>
        <option key={id} value={id}>{id} (unavailable)</option>)}
    </select>
  </label>;
}

/** R1-00 designer controls for FieldDefinition.attributes (uncontrolled, FormData-driven like the rest of this file). */
export function AttributeFields({ type, initial, path, token }: {
  type: FieldType; initial?: FieldAttributes | null; path: string; token: string;
}) {
  const attributes = initial ?? undefined;
  const defaultText = Array.isArray(attributes?.defaultValue) ? attributes.defaultValue.join('\n')
    : attributes?.defaultValue === '$$now' ? '' : attributes?.defaultValue ?? '';
  return <fieldset><legend>Field attributes</legend>
    {isRecordInput(type) && <label className="option"><input type="checkbox" name="attr.hideName" defaultChecked={attributes?.hideName} /> Hide field name</label>}
    {directoryType(type) && <SelectorCandidatePicker key={type} type={type} selected={attributes?.selectorCandidates} path={path} token={token} />}
    {attributeDefaultTypes.has(type) && <>
      {multiOptionFieldTypes.has(type)
        ? <label>Default value, one option value per line <textarea name="attr.default" defaultValue={defaultText} /></label>
        : <label>Default value <input name="attr.default" defaultValue={defaultText} /></label>}
      {['date', 'time', 'datetime'].includes(type) && <label className="option"><input type="checkbox" name="attr.defaultNow" defaultChecked={attributes?.defaultValue === '$$now'} /> Default to current date/time</label>}
    </>}
    {attributeLengthTypes.has(type) && <>
      <label>Minimum length <input name="attr.minLength" type="number" min={0} max={100000} defaultValue={attributes?.minLength} /></label>
      <label>Maximum length <input name="attr.maxLength" type="number" min={0} max={100000} defaultValue={attributes?.maxLength} /></label>
    </>}
    {type === 'number' && <>
      <label>Minimum value <input name="attr.minValue" defaultValue={attributes?.minValue} /></label>
      <label>Maximum value <input name="attr.maxValue" defaultValue={attributes?.maxValue} /></label>
    </>}
    {(type === 'number' || type === 'calculation') && <>
      <label>Decimal places <input name="attr.decimalPlaces" type="number" min={0} max={30} defaultValue={attributes?.decimalPlaces} /></label>
      <label>Rounding <select name="attr.roundingMode" defaultValue={attributes?.roundingMode ?? 'half-up'}>
        <option value="half-up">Round half up</option><option value="floor">Round down</option>
        <option value="ceil">Round up</option></select></label>
      <label className="option"><input type="checkbox" name="attr.grouping" defaultChecked={attributes?.thousandsSeparator} /> Thousands separator</label>
      <label>Unit symbol <input name="attr.unit" maxLength={16} defaultValue={attributes?.unit?.symbol} /></label>
      <label>Unit position <select name="attr.unitPosition" defaultValue={attributes?.unit?.position ?? 'suffix'}>
        <option value="suffix">After value</option><option value="prefix">Before value</option></select></label>
    </>}
    {type === 'calculation' && <>
      <label>Display format <select name="attr.displayFormat" defaultValue={attributes?.displayFormat ?? ''}>
        <option value="">Plain number</option>
        {calculationDisplayFormats.map((format) => <option key={format} value={format}>{format}</option>)}
      </select></label>
      <label className="option"><input type="checkbox" name="attr.hideFormula" defaultChecked={attributes?.hideFormula} /> Hide formula</label>
    </>}
    {(type === 'radio' || type === 'checkbox') && <label>Arrangement <select name="attr.arrangement" defaultValue={attributes?.arrangement ?? 'horizontal'}>
      <option value="horizontal">Horizontal</option><option value="vertical">Vertical</option></select></label>}
    {type === 'attachment' && <label>Thumbnail size <select name="attr.thumbnailSize" defaultValue={attributes?.thumbnailSize ?? ''}>
      <option value="">Default</option><option>50</option><option>150</option><option>250</option><option>500</option></select></label>}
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
const tabs = ['Form', 'Views', 'Charts', 'Categories', 'Workflow', 'Automation', 'Notifications', 'Permissions', 'Customization', 'General', 'Actions', 'Integrations', 'Import / export', 'Indexes'] as const;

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
    if (!window.confirm('Delete this customization resource?')) return;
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
    if (!window.confirm(`Restore version ${version} as the current customization?`)) return;
    setBusy(true); setError('');
    try {
      await api(path + '/' + id + '/rollback', session.token, json('POST', { version }));
      setVersions((current) => { const next = { ...current }; delete next[id]; return next; });
      await refresh();
    } catch (entry) { setError(message(entry)); } finally { setBusy(false); }
  }

  async function emergencyDisable() {
    if (!window.confirm('Emergency-disable every customization resource for this app?')) return;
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
    <h3>Desktop customization</h3>
    <p className="muted">Desktop-only. JavaScript runs in an isolated sandbox and cannot access SuzuBase credentials or APIs directly. This is not kintone JS API compatibility.</p>
    {error && <p role="alert" className="error">{error}</p>}
    <button type="button" className="danger" disabled={busy} onClick={() => void emergencyDisable()}>
      Emergency disable all customization
    </button>
    <ul className="plain">{items.map((item, index) => <li className="stack" key={item.id}>
      <div className="inline spread"><strong>{item.name}</strong><span className="muted">{item.kind} · v{item.version}</span></div>
      <code>{item.sha256}</code>
      <div className="inline">
        <button type="button" disabled={busy} onClick={() => void patch(item.id, { enabled: !item.enabled })}>{item.enabled ? 'Disable' : 'Enable'}</button>
        <button type="button" disabled={busy} onClick={() => void toggleVersions(item.id)}>
          {Object.hasOwn(versions, item.id) ? 'Hide versions' : 'Version history'}
        </button>
        <button type="button" disabled={busy || index === 0} onClick={() => void reorder(index, -1)}>Move up</button>
        <button type="button" disabled={busy || index === items.length - 1} onClick={() => void reorder(index, 1)}>Move down</button>
        <button type="button" disabled={busy} onClick={() => void remove(item.id)}>Delete</button>
      </div>
      {versions[item.id] && <ol aria-label={`${item.name} versions`} className="plain">
        {versions[item.id].map((version) => <li className="inline spread" key={version.version}>
          <span>v{version.version} · {version.kind} · {new Date(version.createdAt).toLocaleString()}</span>
          <button type="button" disabled={busy || version.version === item.version}
            onClick={() => void rollback(item.id, version.version)}>Restore v{version.version}</button>
        </li>)}
      </ol>}
    </li>)}</ul>
    <form className="stack" onSubmit={submit}>
      <label>Name <input name="name" required maxLength={120} /></label>
      <label>Type <select name="kind"><option value="javascript">JavaScript</option><option value="css">CSS</option></select></label>
      <label>Content <textarea name="content" required maxLength={2097152} rows={12} /></label>
      <label>Sort order <input name="sortOrder" type="number" min={0} max={100000} defaultValue={0} /></label>
      <label className="option"><input name="enabled" type="checkbox" defaultChecked /> Enabled</label>
      <button className="primary" type="submit" disabled={busy}>Upload</button>
    </form>
  </section>;
}

export function Settings({ app, session, narrow, onClose, reload, initialTab }: {
  app: App; session: Session; narrow: boolean; onClose: () => void; reload: () => Promise<void>;
  initialTab?: (typeof tabs)[number];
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
  const [preflight, setPreflight] = useState<unknown>();
  const [migration, setMigration] = useState('');
  const [workflowFallback, setWorkflowFallback] = useState(false);
  const definitions = (draft?.version ? draft.fields : draft?.publishedFields ?? app.fields)
    .map((field) => localizedField(field, language));
  const layout = draft?.formLayout ?? app.formLayout;
  const views: ViewConfiguration = {
    defaultId: draft ? draft.defaultId : app.defaultId,
    views: draft ? draft.views : app.views,
  };
  async function refreshDraft() {
    setDraft(await api<Draft>(path + '/draft', token));
  }
  useEffect(() => { void refreshDraft().catch((error) => setError(message(error))); }, [app.id]);

  async function run(action: () => Promise<void>) {
    setError('');
    setNotice('');
    setBusy(true);
    try { await action(); } catch (error) { setError(message(error)); } finally { setBusy(false); }
  }

  const active = narrow ? 'Form' : tab;
  return <section className="panel stack">
    {active !== 'Form' && <div className="inline spread"><h2>App settings</h2>
      <div className="inline"><LanguageSwitcher /><button type="button" onClick={onClose}>Back to records</button></div></div>}
    {!narrow && <nav className="tabs" aria-label="App settings">{tabs.map((item) =>
      <button key={item} aria-current={active === item ? 'page' : undefined} onClick={() => { setTab(item); setViewPending(false); setLegacyViews(false); }}>{item === 'Views' ? t('viewsTab') : item}</button>)}</nav>}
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
      reload={reload}
      onClose={onClose}
    />}
    {active === 'Views' && <ViewSettings app={app} configuration={views} fields={definitions} path={path}
      session={session} refresh={refreshDraft} onPending={setViewPending} onLegacy={setLegacyViews} />}
    {active === 'Charts' && <ChartSettings app={app} token={token} fields={definitions} path={path} refresh={refreshDraft} />}
    {active === 'Categories' && <CategorySettings app={app} token={token} />}
    {active === 'Workflow' && <WorkflowSettings app={app} token={token} fields={definitions} />}
    {active === 'Automation' && <AutomationSettings app={app} token={token} />}
    {active === 'Notifications' && <NotificationSettings appId={app.id} token={token} fields={definitions} onSaved={refreshDraft} />}
    {active === 'Permissions' && <PermissionsSettings app={app} fields={definitions} session={session} refresh={refreshDraft} />}
    {active === 'Customization' && <CustomizationSettings app={app} session={session} />}
    {active === 'General' && <form className="stack" onSubmit={(event) => {
      event.preventDefault(); const data = new FormData(event.currentTarget);
      void run(async () => {
        await api(path + '/settings', token, json('PATCH', {
          name: data.get('name'), description: data.get('description'), localDrafts: data.has('drafts'), commentsEnabled: data.has('commentsEnabled'),
          inlineEditEnabled: data.has('inlineEdit'), thumbnailsEnabled: data.has('thumbnails'), adminMemo: data.get('adminMemo'),
          historyDisabled: data.has('historyDisabled'), maintenanceMode: data.has('maintenanceMode'),
          fiscalYearStartMonth: Number(data.get('fiscalYearStartMonth') ?? 1),
        }));
        await reload(); setNotice('Settings saved.');
      });
    }}>
      <p>App code · <code>{app.code}</code></p>
      <label>Name <input name="name" defaultValue={app.name} required /></label>
      <label>Description <textarea name="description" defaultValue={app.description} /></label>
      <label>Administrator memo <textarea name="adminMemo" defaultValue={app.adminMemo ?? ''} maxLength={4000}
        placeholder="Internal notes for administrators — never shown to ordinary members" /></label>
      <label className="option"><input type="checkbox" name="drafts" defaultChecked={app.localDrafts} /> Enable local record drafts</label>
      <label className="option"><input type="checkbox" name="commentsEnabled" defaultChecked={app.commentsEnabled} /> Enable comments</label>
      <label className="option"><input type="checkbox" name="inlineEdit" defaultChecked={app.inlineEditEnabled} /> Enable inline editing in the record list (double-click a value)</label>
      <label className="option"><input type="checkbox" name="thumbnails" defaultChecked={app.thumbnailsEnabled !== false} /> Show image attachment thumbnails (size per attachment field)</label>
      <label className="option"><input type="checkbox" name="historyDisabled" defaultChecked={app.historyDisabled} /> Do not record history (changes create no restorable versions; earlier versions stay readable)</label>
      <label className="option"><input type="checkbox" name="maintenanceMode" defaultChecked={app.maintenanceMode} /> Maintenance mode (only this app's managers can open it)</label>
      <label>Fiscal year starts in <select name="fiscalYearStartMonth" defaultValue={app.fiscalYearStartMonth ?? 1}>
        {['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
          .map((label, index) => <option key={label} value={index + 1}>{label}</option>)}</select></label>
      <button className="primary" disabled={busy}>Save settings</button>
    </form>}
    {active === 'General' && <ReferencedByList path={path} token={token} />}
    {active === 'General' && <form className="stack" onSubmit={(event) => {
      event.preventDefault(); const data = new FormData(event.currentTarget);
      void run(async () => {
        const copy = await api<AppSummary>(path + '/copy', token, json('POST', {
          name: data.get('copyName'), code: data.get('copyCode'),
        }));
        setNotice('Application duplicated as ' + copy.name + '. Find it in the application list.');
      });
    }}>
      <h3>Duplicate this application</h3>
      <p className="muted">Copies the structure, views, workflow and record actions. Records are not copied; lookups keep pointing at the original target applications.</p>
      <label>New name <input name="copyName" required defaultValue={app.name + ' (copy)'} /></label>
      <label>New app code <input name="copyCode" required pattern="[a-z][a-z0-9_\-]{0,63}" /></label>
      <button disabled={busy}>Duplicate application</button>
    </form>}
    {active === 'General' && <AppSpaceSettings appId={app.id} token={token} />}
    {active === 'Actions' && <ActionsSettings app={app} session={session} fields={definitions} />}
    {active === 'Integrations' && <IntegrationsPanel app={app} session={session} openTab={(tab) => setTab(tab as (typeof tabs)[number])} />}
    {active === 'Indexes' && <IndexSettings app={app} session={session} />}
    {active === 'Import / export' && <div className="stack"><CsvSettings key={app.id} app={app} session={session} /><ExportPanel app={app} session={session} /></div>}
    {(active === 'Views' || active === 'Categories' || active === 'Permissions' || active === 'Notifications') && draft?.version && <div className="inline">
      <button className="primary" disabled={busy || (active === 'Views' && viewPending)} onClick={() => void run(async () => {
        setPreflight(undefined);
        try {
          const result = await api<{ migrationReport?: unknown; resolvedDependencies?: unknown[] }>(path + '/publish', token,
            json('POST', migration || workflowFallback ? { migration: { incompatible: migration || 'reject',
              ...(workflowFallback && { workflowAssignees: 'administrator-pool' }) } } : undefined));
          setPreflight(result.resolvedDependencies?.length ? {
            migrationReport: result.migrationReport, resolvedDependencies: result.resolvedDependencies,
          } : result.migrationReport);
          setWorkflowFallback(false);
          setMigration('');
          await refreshDraft(); await reload(); setNotice(active === 'Views' && !legacyViews ? t('viewPublished') : 'Draft preflight passed and the schema was published.');
        } catch (error) {
          if (error instanceof ApiError && error.status === 409) {
            setPreflight(error.body);
            await refreshDraft();
          }
          throw error;
        }
      })}>{active === 'Views' && !legacyViews ? t('viewPublish') : 'Preflight and publish'}</button>
      {active === 'Views' && viewPending && <p>{t('viewPending')}</p>}
      {!narrow && <label>Data migration <select value={migration} onChange={(event) => setMigration(event.target.value)}>
        <option value="">None selected</option>
        <option value="reject">Migrate compatible values</option>
        <option value="clear-optional">Clear incompatible optional values and save a report</option>
      </select></label>}
      {!narrow && <label className="option"><input type="checkbox" checked={workflowFallback} onChange={(event) =>
        setWorkflowFallback(event.target.checked)} /> Route affected open workflows to the administrator pool</label>}
    </div>}
    {active !== 'Form' && preflight !== undefined && <details open><summary>Publication report</summary><pre>{JSON.stringify(preflight, null, 2)}</pre></details>}
  </section>;
}

function CsvSettings({ app, session }: { app: App; session: Session }) {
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
      <label>CSV text <textarea name="csv" rows={4} required /></label>
      <div className="inline">
        <label>Saved mapping <select value={mappingId} disabled={mappingBusy} onChange={(event) => {
          const id = event.target.value;
          if (!id) { setMappingId(''); return; }
          void changeMapping(async () => useMapping(await api<SavedMapping>(mappingsPath + '/' + id, session.token)));
        }}>
          <option value="">Manual JSON</option>
          {savedMappings.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <button type="button" disabled={!mappingId || mappingBusy} onClick={() => void changeMapping(async () => {
          await api(mappingsPath + '/' + mappingId, session.token, { method: 'DELETE' });
          setSavedMappings((items) => items.filter(({ id }) => id !== mappingId));
          setMappingId('');
        })}>Delete saved mapping</button>
      </div>
      <label>Column mapping (JSON) <textarea name="mapping" rows={5} required value={mappingText}
        disabled={mappingBusy} onChange={(event) => {
          setMappingText(event.target.value);
          setMappingId('');
        }} /></label>
      <div className="inline">
        <label>Mapping name <input value={mappingName} maxLength={128} onChange={(event) => setMappingName(event.target.value)} /></label>
        <button type="button" disabled={!mappingName.trim() || mappingBusy || mappingsLoading} onClick={() => void changeMapping(async () => {
          const saved = await api<SavedMapping>(mappingsPath, session.token, json('POST', {
            name: mappingName, mapping: JSON.parse(mappingText),
          }));
          setSavedMappings((items) => [...items, { id: saved.id, name: saved.name }]);
          useMapping(saved);
          setMappingName('');
        })}>Save mapping</button>
      </div>
      <button className="primary" type="submit" disabled={mappingBusy}>Run CSV preflight</button>
    </form>
    {job && <div className="stack" role="status">
      <p>{job.imported} imported · {job.remaining} ready · {job.failed} failed</p>
      <div className="inline">
        {!!job.failed && <button onClick={() => void download(path + '/' + job.id + '/errors', session.token, 'import-errors.csv')
          .catch((error) => setError(message(error)))}>Download error rows</button>}
        {!!job.remaining && <button onClick={() => void api<typeof job>(path + '/' + job.id + '/apply', session.token, json('POST', {
          offset: job.imported,
        })).then(setJob).catch((error) => setError(message(error)))}>Import next batch</button>}
      </div>
    </div>}
    {error && <p role="alert" className="error">{error}</p>}
  </div>;
}

/** R7-B (Q10): applications whose Lookup / related-record fields point at this app. */
function ReferencedByList({ path, token }: { path: string; token: string }) {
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
  return <section aria-label="Referenced by" className="stack">
    <h3>Referenced by</h3>
    {rows === undefined ? <p>Loading…</p> : rows.length === 0
      ? <p>No other application references this one.</p>
      : <ul>{rows.map((row) => <li key={row.appId + '/' + row.fieldId}>
          {row.appName} · {row.fieldName} ({row.kind === 'lookup' ? 'Lookup' : 'Related records'})</li>)}</ul>}
  </section>;
}
