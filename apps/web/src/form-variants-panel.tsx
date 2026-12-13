import { useEffect, useState } from 'react';
import {
  isRecordInput, type AclSubject, type FormLayout, type FormVariantDefinition,
  type FormVariantInterface, type FormVariantLayout, type RecordData,
} from '@suzubase/shared-types';
import { api, appPath, json, type App, type Field, type Session } from './api';
import type { SelectorOptions } from './selector-options';
import { useLanguage } from './i18n';
import { FormGrid } from './form-layout';
import { RuntimeField } from './forms';

/**
 * J1 designer surface for form variants: definitions live on the
 * draft version and take effect on publish. The editor is structural
 * (field subset + per-field interface mode on top of the base layout
 * row order); subject-based resolution is a SuzuBase extension and is
 * labelled as such in docs/form-variants.md.
 */
export function FormVariantsPanel({ app, session, definitions, layout, refreshDraft }: {
  app: App; session: Session; definitions: Field[]; layout: FormLayout;
  refreshDraft: () => Promise<unknown>;
}) {
  const { t } = useLanguage();
  const token = session.token;
  const path = appPath(app.id) + '/draft/form-variants';
  const [state, setState] = useState<'loading' | 'gate-off' | 'ready'>('loading');
  const [variants, setVariants] = useState<FormVariantDefinition[]>([]);
  const [directory, setDirectory] = useState<SelectorOptions>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [name, setName] = useState('');
  const [color, setColor] = useState('');
  const [priority, setPriority] = useState(100);
  const [enabled, setEnabled] = useState(true);
  const [everyone, setEveryone] = useState(false);
  const [subjectIds, setSubjectIds] = useState<{ user: string[]; group: string[]; organization: string[] }>({
    user: [], group: [], organization: [],
  });
  const [included, setIncluded] = useState<Set<string>>(new Set());
  const [uiByField, setUiByField] = useState<Map<string, FormVariantInterface>>(new Map());
  const [previewValues, setPreviewValues] = useState<RecordData>({});

  const inputFields = definitions.filter((field) => isRecordInput(field.type) || field.type === 'layout');
  // Required record-input fields are locked into every variant (the
  // API rejects a variant that drops one), so they are unioned into
  // the effective selection wherever the layout is derived.
  const requiredIds = new Set(inputFields.filter((field) => field.required && isRecordInput(field.type)).map((field) => field.fieldId));

  async function load() {
    try {
      const result = await api<{ variants: FormVariantDefinition[] }>(path, token);
      setVariants(result.variants);
      setState('ready');
    } catch {
      setState('gate-off');
    }
    try {
      setDirectory(await api<SelectorOptions>(appPath(app.id) + '/selector-options', token));
    } catch { /* subject pickers stay empty; everyone still works */ }
  }
  useEffect(() => { void load(); }, []);

  function startNew() {
    setEditingId(undefined);
    setName(''); setColor(''); setPriority(100); setEnabled(true);
    setEveryone(false);
    setSubjectIds({ user: [], group: [], organization: [] });
    setIncluded(new Set(inputFields.filter((field) => field.required).map((field) => field.fieldId)));
    setUiByField(new Map());
    setPreviewValues({});
    setError('');
  }

  function startEdit(variant: FormVariantDefinition) {
    setEditingId(variant.id);
    setName(variant.name); setColor(variant.color ?? ''); setPriority(variant.priority);
    setEnabled(variant.enabled);
    setEveryone(variant.subjects.some((subject) => subject.kind === 'everyone'));
    setSubjectIds({
      user: variant.subjects.filter((s) => s.kind === 'user').map((s) => (s as { id: string }).id),
      group: variant.subjects.filter((s) => s.kind === 'group').map((s) => (s as { id: string }).id),
      organization: variant.subjects.filter((s) => s.kind === 'organization').map((s) => (s as { id: string }).id),
    });
    const ids = new Set<string>();
    const ui = new Map<string, FormVariantInterface>();
    for (const row of variant.layout) {
      if (row.groupFieldId) ids.add(row.groupFieldId);
      for (const cell of row.cells) {
        ids.add(cell.fieldId);
        if (cell.ui) ui.set(cell.fieldId, cell.ui);
      }
    }
    setIncluded(ids);
    setUiByField(ui);
    setPreviewValues({});
    setError('');
  }

  function derivedLayout(): FormVariantLayout {
    const effective = new Set([...included, ...requiredIds]);
    const rows: FormVariantLayout = [];
    const placed = new Set<string>();
    for (const row of layout) {
      const cells = row.cells.filter((cell) => effective.has(cell.fieldId)).map((cell) => {
        placed.add(cell.fieldId);
        const ui = uiByField.get(cell.fieldId);
        return { fieldId: cell.fieldId, width: cell.width, ...(ui ? { ui } : {}) };
      });
      if (cells.length) {
        rows.push({
          id: row.id, ...(row.groupFieldId && effective.has(row.groupFieldId) ? { groupFieldId: row.groupFieldId } : {}),
          cells,
        });
        if (row.groupFieldId) placed.add(row.groupFieldId);
      }
    }
    for (const field of inputFields) {
      if (!effective.has(field.fieldId) || placed.has(field.fieldId)) continue;
      const ui = uiByField.get(field.fieldId);
      rows.push({ id: crypto.randomUUID(), cells: [{ fieldId: field.fieldId, width: 12, ...(ui ? { ui } : {}) }] });
    }
    return rows;
  }

  function subjects(): AclSubject[] {
    return [
      ...(everyone ? [{ kind: 'everyone' } as AclSubject] : []),
      ...subjectIds.user.map((id) => ({ kind: 'user', id } as AclSubject)),
      ...subjectIds.group.map((id) => ({ kind: 'group', id } as AclSubject)),
      ...subjectIds.organization.map((id) => ({ kind: 'organization', id } as AclSubject)),
    ];
  }

  async function save() {
    setBusy(true); setError(''); setNotice('');
    try {
      const body = {
        name, color: color || null, layout: derivedLayout(), subjects: subjects(),
        priority, enabled,
      };
      if (editingId) await api(path + '/' + editingId, token, json('PUT', body));
      else await api(path, token, json('POST', body));
      await load();
      await refreshDraft();
      setNotice(t('variantSaved'));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally { setBusy(false); }
  }

  async function remove() {
    if (!editingId) return;
    setBusy(true); setError(''); setNotice('');
    try {
      await api(path + '/' + editingId, token, json('DELETE'));
      await load();
      await refreshDraft();
      startNew();
      setNotice(t('variantDeleted'));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally { setBusy(false); }
  }

  function uiOptions(field: Field): { value: string; label: string }[] {
    const options = [{ value: '', label: t('variantInterfaceStandard') }];
    if (field.type === 'radio' || field.type === 'select' || field.type === 'checkbox' || field.type === 'multiselect') {
      options.push({ value: 'large-choice', label: t('variantInterfaceLargeChoice') });
    }
    if (field.type === 'number') options.push({ value: 'count', label: t('variantInterfaceCount') });
    if (field.type === 'attachment') options.push({ value: 'signature', label: t('variantInterfaceSignature') });
    return options;
  }

  if (state === 'loading') return <section className="panel stack"><p role="status">…</p></section>;
  if (state === 'gate-off') {
    return <section className="panel stack" aria-label={t('variantPanelTitle')}>
      <h3>{t('variantPanelTitle')}</h3>
      <p className="muted">{t('variantGateOff')}</p>
    </section>;
  }

  const previewFields = inputFields.filter((field) => included.has(field.fieldId));
  const previewLayout = derivedLayout();
  return <section className="panel stack variant-panel" aria-label={t('variantPanelTitle')}>
    <h3>{t('variantPanelTitle')}</h3>
    <p className="muted">{t('variantPanelHelp')}</p>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="error">{error}</p>}
    <div className="inline">
      <button type="button" disabled={busy} onClick={startNew}>{t('variantNew')}</button>
      {variants.map((variant) => <button type="button" key={variant.id} disabled={busy}
        aria-current={editingId === variant.id ? 'true' : undefined}
        onClick={() => startEdit(variant)}>
        <span className="variant-dot" style={variant.color ? { background: variant.color } : undefined} />
        {variant.name}
      </button>)}
    </div>
    <div className="stack variant-editor">
      <label>{t('variantName')}
        <input value={name} onChange={(event) => setName(event.target.value)} maxLength={120} /></label>
      <div className="inline">
        <label>{t('variantColor')}
          <input type="color" value={color || '#3366cc'} onChange={(event) => setColor(event.target.value)} /></label>
        <label>{t('variantPriority')}
          <input type="number" min={0} value={priority}
            onChange={(event) => setPriority(Number(event.target.value))} /></label>
        <label className="option">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          {t('variantEnabled')}</label>
      </div>
      <fieldset className="stack">
        <legend>{t('variantSubjects')}</legend>
        <label className="option">
          <input type="checkbox" checked={everyone} onChange={(event) => setEveryone(event.target.checked)} />
          {t('variantEveryone')}</label>
        {(['user', 'group', 'organization'] as const).map((kind) => <label key={kind}>{kind}
          <select multiple size={4} aria-label={kind} value={subjectIds[kind]}
            onChange={(event) => setSubjectIds((previous) => ({
              ...previous,
              [kind]: Array.from(event.target.selectedOptions).map((option) => option.value),
            }))}>
            {(directory?.[kind] ?? []).map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
          </select></label>)}
      </fieldset>
      <fieldset className="stack">
        <legend>{t('variantFields')}</legend>
        {inputFields.map((field) => <div key={field.fieldId} className="inline spread">
          <label className="option">
            <input type="checkbox" checked={field.required || included.has(field.fieldId)} disabled={field.required}
              onChange={(event) => setIncluded((previous) => {
                const next = new Set(previous);
                if (event.target.checked) next.add(field.fieldId); else next.delete(field.fieldId);
                return next;
              })} /> {field.name}{field.required ? ' *' : ''}</label>
          {included.has(field.fieldId) && uiOptions(field).length > 1 && <span className="inline">
            <label>{t('variantInterface')}
              <select aria-label={field.name + ' ' + t('variantInterface')} value={uiByField.get(field.fieldId)?.kind ?? ''}
                onChange={(event) => setUiByField((previous) => {
                  const next = new Map(previous);
                  const kind = event.target.value;
                  if (!kind) next.delete(field.fieldId);
                  else next.set(field.fieldId, { kind: kind as FormVariantInterface['kind'], ...(next.get(field.fieldId)?.step ? { step: next.get(field.fieldId)!.step } : {}) });
                  return next;
                })}>
                {uiOptions(field).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select></label>
            {uiByField.get(field.fieldId)?.kind === 'count' && <label>{t('variantStep')}
              <input type="number" min={0} step="any" aria-label={field.name + ' ' + t('variantStep')} value={uiByField.get(field.fieldId)?.step ?? 1}
                onChange={(event) => setUiByField((previous) => {
                  const next = new Map(previous);
                  next.set(field.fieldId, { kind: 'count', step: Number(event.target.value) });
                  return next;
                })} /></label>}
          </span>}
        </div>)}
      </fieldset>
      <div className="inline">
        <button type="button" className="primary" disabled={busy || !name.trim()} onClick={() => void save()}>
          {t('variantSave')}</button>
        {editingId && <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>
          {t('variantDelete')}</button>}
      </div>
    </div>
    {previewFields.length > 0 && <div className="stack variant-preview">
      <h4>{t('variantPreview')}</h4>
      <div className="variant-form">
        <FormGrid fields={previewFields} layout={previewLayout} render={(field) => <div className="form-field">
          <label htmlFor={'preview-' + field.fieldId} id={'preview-' + field.fieldId + '-label'}>
            {field.attributes?.hideName ? '' : field.name}{field.required ? ' *' : ''}</label>
          <RuntimeField field={field} value={previewValues[field.fieldId] ?? ''} session={session} app={app}
            disabled={field.type === 'attachment'} controlId={'preview-' + field.fieldId}
            variantUi={uiByField.get(field.fieldId)}
            onChange={(value) => setPreviewValues((previous) => ({ ...previous, [field.fieldId]: value }))}
            onPending={() => undefined} />
        </div>} />
      </div>
    </div>}
  </section>;
}
