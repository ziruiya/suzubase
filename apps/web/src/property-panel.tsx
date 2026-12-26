import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  calculationDisplayFormats, fieldContract, isRecordInput, multiOptionFieldTypes, optionFieldTypes,
  type FieldAttributes, type FieldOption, type FieldType, type FormLayout, type Formula, type ViewConfiguration,
} from '@suzubase/shared-types';
import { api, appPath, message, type App, type Field } from './api';
import {
  generateUniqueCode, generateUniqueName, generateOptionValue, isDuplicableField, parseOptionLines, type ComponentDefinition,
} from './component-catalog';
import { FormulaEditor, readFormula } from './formula-editor';
import { useLanguage, type MessageKey } from './i18n';
import { LookupSettings } from './lookup';
import { RelatedSettings } from './related';
import { directoryType, type DirectoryType, type SelectorOptions } from './selector-options';
import { TableSettings, tableSettings } from './table-settings';

const lengthTypes = new Set<FieldType>(['text', 'multiline', 'url', 'phone', 'email']);
const defaultTypes = new Set<FieldType>([
  'text', 'multiline', 'url', 'phone', 'email', 'number', 'radio', 'select', 'checkbox', 'multiselect',
  'date', 'time', 'datetime', 'user', 'organization', 'group',
]);

const displayFormatLabels: Record<(typeof calculationDisplayFormats)[number], MessageKey> = {
  plain: 'formatPlain',
  grouped: 'formatGrouped',
  date: 'formatDate',
  datetime: 'formatDatetime',
  time: 'formatTime',
  durationHm: 'formatDurationHm',
  durationDhm: 'formatDurationDhm',
};

function SelectorCandidatePicker({ type, selected, onChange, path, token }: {
  type: DirectoryType; selected: string[]; onChange: (next: string[]) => void; path: string; token: string;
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
  if (!directory) return <p role="status" className="muted">{error || t('selectorLoading')}</p>;
  const options = directory[type];
  return <label>{t('selectorCandidatesLabel')}
    <select multiple value={selected} onChange={(event) =>
      onChange(Array.from(event.target.selectedOptions, (option) => option.value))}>
      {options.map(({ id, name, disabled }) => <option key={id} value={id}>
        {name}{disabled ? t('inactiveOption') : ''}
      </option>)}
      {selected.filter((id) => !options.some((option) => option.id === id)).map((id) =>
        <option key={id} value={id}>{t('selectorUnavailable')}</option>)}
    </select>
  </label>;
}

function formulaReferencesField(formula: Formula | null | undefined, targetFieldId: string): boolean {
  if (!formula) return false;
  return formula.some((token) =>
    (token.kind === 'field' && token.fieldId === targetFieldId) ||
    (token.kind === 'function' && token.args.some((arg) => formulaReferencesField(arg, targetFieldId))),
  );
}

function computeFieldImpact(field: Field, fields: Field[], layout: FormLayout, views: ViewConfiguration) {
  const formulaRefs = fields.some((other) => other.fieldId !== field.fieldId && formulaReferencesField(other.formula, field.fieldId));
  const lookupRefs = fields.some((other) =>
    other.fieldId !== field.fieldId && (
      other.lookup?.localKeyFieldId === field.fieldId ||
      other.lookup?.copies.some((copy) => copy.targetFieldId === field.fieldId)
    ),
  );
  const relatedRefs = fields.some((other) => other.fieldId !== field.fieldId && other.related?.localFieldId === field.fieldId);
  const viewRefs = views.views.some((view) =>
    view.columns.some((col) => col.fieldId === field.fieldId) ||
    (view.aggregateFields ?? []).includes(field.fieldId) ||
    view.pastDateFieldId === field.fieldId ||
    view.sort?.fieldId === field.fieldId ||
    view.conditions.some((cond) => cond.fieldId === field.fieldId) ||
    view.calendar?.dateFieldId === field.fieldId ||
    view.calendar?.titleFieldId === field.fieldId,
  );
  const groupRefs = field.layoutElement?.kind === 'group' && layout.some((row) => row.groupFieldId === field.fieldId);
  return { formulaRefs, lookupRefs, relatedRefs, viewRefs, groupRefs };
}

function isFieldInDefaultListView(field: Field, views: ViewConfiguration): boolean {
  if (field.type === 'layout' || field.type === 'related') return false;
  const defaultView = views.views.find((view) => view.id === views.defaultId);
  if (!defaultView || defaultView.columns.length === 0) return true;
  return defaultView.columns.some((col) => col.fieldId === field.fieldId);
}

/** Bulk option editing (Dot -12 乙): paste one option per line. Two explicit
 * modes — append (existing options stay) and replace (only the pasted lines
 * stay selectable). Replace never silently drops a saved option: an option
 * that falls out of the pasted set is deactivated (its value stays on the
 * option, so existing records keep their stored value untouched) and is
 * listed in the preview before the user confirms. Options that were added
 * in this session and never saved are the only ones actually removed, and
 * they are listed too. */
function BulkOptionsEditor({ options, savedValues, onApply }: {
  options: FieldOption[];
  savedValues: Set<string>;
  onApply: (next: FieldOption[]) => void;
}) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [mode, setMode] = useState<'append' | 'replace'>('append');
  const [confirmed, setConfirmed] = useState(false);

  if (!open) {
    return <button type="button" onClick={() => { setText(''); setMode('append'); setConfirmed(false); setOpen(true); }}>
      {t('bulkEditBtn')}
    </button>;
  }

  const parsed = parseOptionLines(text);
  const existingLabels = new Set(options.map((opt) => opt.label.trim()));
  const addedLabels = parsed.labels.filter((label) => !existingLabels.has(label));
  const deactivated = mode === 'replace'
    ? options.filter((opt) => savedValues.has(opt.value) && !parsed.labels.includes(opt.label.trim()) && !opt.disabled)
    : [];
  const droppedNew = mode === 'replace'
    ? options.filter((opt) => !savedValues.has(opt.value) && !parsed.labels.includes(opt.label.trim()))
    : [];
  const needsConfirm = deactivated.length > 0 || droppedNew.length > 0;
  const canApply = parsed.labels.length > 0 && (mode === 'append' ? addedLabels.length > 0 : true) && (!needsConfirm || confirmed);

  function apply() {
    const usedValues = options.map((opt) => opt.value);
    const freshOption = (label: string): FieldOption => {
      const value = generateOptionValue(usedValues);
      usedValues.push(value);
      return { value, label, disabled: false };
    };
    if (mode === 'append') {
      onApply([...options, ...addedLabels.map(freshOption)]);
    } else {
      const byLabel = new Map<string, FieldOption[]>();
      for (const opt of options) {
        const key = opt.label.trim();
        byLabel.set(key, [...(byLabel.get(key) ?? []), opt]);
      }
      const next: FieldOption[] = parsed.labels.map((label) => {
        const match = (byLabel.get(label) ?? []).shift();
        return match ? { ...match, disabled: false } : freshOption(label);
      });
      for (const opt of options) {
        if (!savedValues.has(opt.value)) continue;
        if (parsed.labels.includes(opt.label.trim())) continue;
        next.push({ ...opt, disabled: true });
      }
      onApply(next);
    }
    setOpen(false);
    setText('');
    setConfirmed(false);
  }

  return <div className="bulk-options stack">
    <label>{t('bulkEditModeLabel')}
      <select aria-label={t('bulkEditModeLabel')} value={mode} onChange={(event) => { setMode(event.target.value as 'append' | 'replace'); setConfirmed(false); }}>
        <option value="append">{t('bulkEditAppend')}</option>
        <option value="replace">{t('bulkEditReplace')}</option>
      </select>
    </label>
    <label>{t('bulkEditTextLabel')}
      <textarea aria-label={t('bulkEditTextLabel')} rows={5} value={text}
        placeholder={t('bulkEditTextHint')} onChange={(event) => setText(event.target.value)} />
    </label>
    {parsed.duplicates.length > 0 && <p className="muted">{t('bulkDuplicatesNote', { labels: parsed.duplicates.join('、') })}</p>}
    {parsed.skippedEmpty > 0 && <p className="muted">{t('bulkEmptyNote', { count: parsed.skippedEmpty })}</p>}
    {parsed.labels.length > 0 && <div className="bulk-preview stack">
      <p>{t('bulkPreviewResult', { count: mode === 'append' ? options.filter((o) => !o.disabled).length + addedLabels.length : parsed.labels.length })}</p>
      {addedLabels.length > 0 && <p>{t('bulkPreviewAdded', { labels: addedLabels.join('、') })}</p>}
      {deactivated.length > 0 && <p>{t('bulkPreviewDeactivated', { labels: deactivated.map((opt) => opt.label).join('、') })}</p>}
      {droppedNew.length > 0 && <p>{t('bulkPreviewDropped', { labels: droppedNew.map((opt) => opt.label).join('、') })}</p>}
      {mode === 'replace' && <p className="muted">{t('bulkRecordsNote')}</p>}
      {needsConfirm && <label className="option">
        <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
        {t('bulkConfirmLabel')}
      </label>}
    </div>}
    <div className="inline">
      <button type="button" className="primary" disabled={!canApply} onClick={apply}>
        {mode === 'replace' ? t('bulkEditReplaceApply') : t('bulkEditApply')}
      </button>
      <button type="button" onClick={() => setOpen(false)}>{t('entryCancel')}</button>
    </div>
  </div>;
}

function SelectedFieldEditor({
  field, fields, layout, views, app, token, busy, onSave, onDelete, onDuplicate, onLocalEdit, onLocalClean,
}: {
  field: Field;
  fields: Field[];
  layout: FormLayout;
  views: ViewConfiguration;
  app: App;
  token: string;
  busy: boolean;
  onSave: (patch: Record<string, unknown>, listVisible?: boolean) => Promise<void>;
  onDelete: () => Promise<void>;
  onDuplicate?: () => Promise<void>;
  onLocalEdit?: (oldKey: string | undefined, newKey: string, invalid: boolean) => void;
  onLocalClean?: (key: string) => void;
}) {
  const { t, language } = useLanguage();
  const path = appPath(app.id);
  const initialAttrs = field.attributes ?? {};
  const [name, setName] = useState(field.name);
  const [editedType, setEditedType] = useState<FieldType>(field.type);
  const [required, setRequired] = useState(field.required);
  const [showInList, setShowInList] = useState(() => isFieldInDefaultListView(field, views));
  // R2 merge fix: the list-visibility baseline for the autosave patch must be
  // the last SERVER-CONFIRMED visibility, captured at mount and advanced only
  // when a save carrying listVisible confirms. Deriving it from the live
  // field/views props on every collect made the collected key flip shape the
  // moment refreshDraft absorbed a confirmed visibility change (listVisible
  // dropped out of the patch), so the post-render effect re-registered a
  // phantom local edit after every such save — and if the panel unmounted
  // before the next poller tick, that registration leaked into the shared
  // save service forever (settleSaves then spun its full timeout on every
  // field switch, and the publish barrier timed out outright).
  const confirmedListRef = useRef<boolean | null>(null);
  // NOTE (R2 merge fix review): the unmount flush below intentionally
  // keeps re-collecting from the form at cleanup time. A cached-build
  // flush was tried and reverted: on a load-latest resync (editorEpoch
  // remount, A-M03) the retiring editor must NOT re-send its dropped
  // edits, and the tracked A-M03 contract relies on the retiring editor
  // going silent. Genuine field switches are covered by the settleSaves
  // barrier + autosave poller, which flush while the editor is mounted.
  const [options, setOptions] = useState<FieldOption[]>(() => field.options);
  const serverOptionMap = new Map(field.options.map((opt) => [opt.value, opt]));
  const [layoutText, setLayoutText] = useState(field.layoutElement?.text ?? field.name);

  // Advanced attributes state
  const [hideName, setHideName] = useState(!!initialAttrs.hideName);
  // CORE-B9 item 4: field help text, edited here in the real designer
  // property panel (the legacy AttributeFields form in settings.tsx is
  // not mounted by any surface).
  const [helpText, setHelpText] = useState(initialAttrs.helpText ?? '');
  const [uniqueValue, setUniqueValue] = useState(field.uniqueValue);
  const [searchMode, setSearchMode] = useState(field.searchMode ?? '');
  // CORE-B4: text fields gain an explicit auto-calculation entry point.
  // The toggle mirrors the stored formula at mount; switching it off
  // renders a hidden empty formula input so the patch clears the formula.
  const [autoCalc, setAutoCalc] = useState(Boolean(field.formula));
  const [selectorCandidates, setSelectorCandidates] = useState<string[]>(initialAttrs.selectorCandidates ?? []);
  const [defaultNow, setDefaultNow] = useState(initialAttrs.defaultValue === '$$now');
  const [defaultScalar, setDefaultScalar] = useState(() =>
    typeof initialAttrs.defaultValue === 'string' && initialAttrs.defaultValue !== '$$now' ? initialAttrs.defaultValue : '');
  const [defaultMulti, setDefaultMulti] = useState<string[]>(() =>
    Array.isArray(initialAttrs.defaultValue) ? initialAttrs.defaultValue : []);
  const [minLength, setMinLength] = useState(initialAttrs.minLength !== undefined ? String(initialAttrs.minLength) : '');
  const [maxLength, setMaxLength] = useState(initialAttrs.maxLength !== undefined ? String(initialAttrs.maxLength) : '');
  const [minValue, setMinValue] = useState(initialAttrs.minValue ?? '');
  const [maxValue, setMaxValue] = useState(initialAttrs.maxValue ?? '');
  const [decimalPlaces, setDecimalPlaces] = useState(initialAttrs.decimalPlaces !== undefined ? String(initialAttrs.decimalPlaces) : '');
  const [roundingMode, setRoundingMode] = useState<NonNullable<FieldAttributes['roundingMode']>>(initialAttrs.roundingMode ?? 'half-up');
  const [thousandsSeparator, setThousandsSeparator] = useState(!!initialAttrs.thousandsSeparator);
  const [unitSymbol, setUnitSymbol] = useState(initialAttrs.unit?.symbol ?? '');
  const [unitPosition, setUnitPosition] = useState<'prefix' | 'suffix'>(initialAttrs.unit?.position ?? 'suffix');
  const [displayFormat, setDisplayFormat] = useState(initialAttrs.displayFormat ?? '');
  const [hideFormula, setHideFormula] = useState(!!initialAttrs.hideFormula);
  const [arrangement, setArrangement] = useState<'horizontal' | 'vertical'>(initialAttrs.arrangement ?? 'horizontal');
  const [thumbnailSize, setThumbnailSize] = useState(initialAttrs.thumbnailSize ? String(initialAttrs.thumbnailSize) : '');

  const [error, setError] = useState('');

  // Delete confirmation & impact state
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [checkingImpact, setCheckingImpact] = useState(false);
  const [recordCount, setRecordCount] = useState<string | null>(null);

  const isOptionType = optionFieldTypes.has(editedType);
  const canRequire = isRecordInput(editedType) && editedType !== 'table'
    && !(editedType === 'text' && (Boolean(field.formula) || autoCalc));
  const canShowInList = editedType !== 'layout' && editedType !== 'related';

  function buildAttributes(): FieldAttributes | null {
    const attrs: FieldAttributes = {};
    if (initialAttrs.labels) {
      const label = field.layoutElement?.kind === 'group' ? layoutText.trim() || name.trim() : name.trim();
      if (label) attrs.labels = { ...initialAttrs.labels, [language]: label };
    }
    if (directoryType(editedType) && selectorCandidates.length) {
      attrs.selectorCandidates = selectorCandidates;
    }
    if (isRecordInput(editedType) && hideName) attrs.hideName = true;
    if (isRecordInput(editedType) && helpText.trim()) attrs.helpText = helpText.trim();
    if (defaultTypes.has(editedType)) {
      if (['date', 'time', 'datetime'].includes(editedType) && defaultNow) {
        attrs.defaultValue = '$$now';
      } else if (multiOptionFieldTypes.has(editedType)) {
        const valid = defaultMulti.filter((val) => options.some((opt) => opt.value === val && !opt.disabled));
        if (valid.length) attrs.defaultValue = valid;
      } else if (defaultScalar.trim()) {
        attrs.defaultValue = defaultScalar.trim();
      }
    }
    if (lengthTypes.has(editedType)) {
      if (minLength !== '') attrs.minLength = Number(minLength);
      if (maxLength !== '') attrs.maxLength = Number(maxLength);
    }
    if (editedType === 'number') {
      if (minValue.trim()) attrs.minValue = minValue.trim();
      if (maxValue.trim()) attrs.maxValue = maxValue.trim();
    }
    if (editedType === 'number' || editedType === 'calculation') {
      if (decimalPlaces !== '') attrs.decimalPlaces = Number(decimalPlaces);
      if (roundingMode !== 'half-up') attrs.roundingMode = roundingMode;
      if (thousandsSeparator) attrs.thousandsSeparator = true;
      if (unitSymbol.trim()) attrs.unit = { symbol: unitSymbol.trim(), position: unitPosition };
    }
    if (editedType === 'calculation') {
      if (displayFormat) attrs.displayFormat = displayFormat as FieldAttributes['displayFormat'];
      if (hideFormula) attrs.hideFormula = true;
    }
    if ((editedType === 'radio' || editedType === 'checkbox') && arrangement !== 'horizontal') {
      attrs.arrangement = arrangement;
    }
    if (editedType === 'attachment' && thumbnailSize) {
      attrs.thumbnailSize = Number(thumbnailSize) as FieldAttributes['thumbnailSize'];
    }
    return Object.keys(attrs).length ? attrs : null;
  }

  function buildPatch(values: FormData): { patch: Record<string, unknown>; listVisible?: boolean } {
      const formula = editedType === 'calculation' || (editedType === 'text' && values.has('formula'))
        ? readFormula(values, 'formula', t('invalidFormula'))
        : undefined;
      const attributes = buildAttributes();
      const patch: Record<string, unknown> = {
        name: attributes?.labels?.ja ?? name.trim(),
        type: editedType,
        required: canRequire ? required : false,
        uniqueValue: fieldContract[editedType].unique && !(editedType === 'text' && formula) ? uniqueValue : false,
        options: isOptionType ? options.map((opt) => ({
          value: opt.value,
          label: opt.label.trim() || opt.value,
          disabled: opt.disabled,
        })) : [],
        attributes,
        ...(editedType === 'table' && { table: (() => {
          const table = tableSettings(values, t('invalidFormula'));
          return { ...table, fields: table.fields.map((child) => {
            const original = field.table?.fields.find(({ fieldId }) => fieldId === child.fieldId);
            const attrs = original?.attributes;
            if (!attrs) return child;
            const labels = attrs.labels && { ...attrs.labels, [language]: child.name };
            return { ...child, name: labels?.ja ?? child.name, attributes: child.type === 'number' ? { ...attrs, labels } : { labels } };
          }) };
        })() }),
        ...(editedType === 'related' && { related: JSON.parse(String(values.get('related'))) }),
        ...(editedType === 'lookup' && { lookup: JSON.parse(String(values.get('lookup'))) }),
        ...((editedType === 'calculation' || (editedType === 'text' && formula !== undefined)) && { formula: formula ?? null }),
        ...(editedType === 'layout' && field.layoutElement && {
          layoutElement: field.layoutElement.kind === 'separator' || field.layoutElement.kind === 'blank'
            ? { kind: field.layoutElement.kind }
            : { kind: field.layoutElement.kind, text: attributes?.labels?.ja ?? (layoutText.trim() || name.trim()) },
        }),
        ...(editedType === 'text' && searchMode && { searchMode }),
      };
    if (confirmedListRef.current === null) confirmedListRef.current = isFieldInDefaultListView(field, views);
    const initialInList = confirmedListRef.current;
    return { patch, listVisible: canShowInList && showInList !== initialInList ? showInList : undefined };
  }

  // TRACK-S: field settings autosave. Local state is never reset from props
  // after mount, so a failed save can never lose the user's input; the shared
  // designer save channel (draft-save.ts) owns the visible save status.
  const formRef = useRef<HTMLFormElement>(null);
  const lastSentRef = useRef<string | null>(null);
  // Set by the A-M04 props-sync effect when it adopts a server-confirmed
  // value into untouched local state: the next collected build IS the
  // server state, so the post-render effect rebases lastSentRef to it
  // instead of registering a phantom edit (which would re-send the change
  // and block the designer's revision adoption with a stale base).
  const rebaseRef = useRef(false);
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const onLocalEditRef = useRef(onLocalEdit);
  onLocalEditRef.current = onLocalEdit;
  const onLocalCleanRef = useRef(onLocalClean);
  onLocalCleanRef.current = onLocalClean;
  const [localInvalid, setLocalInvalid] = useState(false);
  // R2-A (A-M02): every input registers a local-dirty entry IMMEDIATELY
  // (stable per-field key), long before the 700ms autosave poller runs.
  // Invalid input (empty name, unbuildable patch) registers as invalid so
  // the global status can never read 'saved' while it is on screen.
  function noteLocalEdit() {
    if (!onLocalEditRef.current) return;
    let invalid = !nameRef.current.trim();
    if (!invalid && !collectRef.current()) invalid = true;
    setLocalInvalid(invalid);
    onLocalEditRef.current('panel:' + field.fieldId, 'panel:' + field.fieldId, invalid);
  }
  const nameRef = useRef(name);
  nameRef.current = name;
  const savingRef = useRef(false);

  function collect() {
    if (!formRef.current) return null;
    try {
      const built = buildPatch(new FormData(formRef.current));
      // The change key covers the PATCH only. listVisible is a transient
      // side-write: once confirmed it drops out of the built patch (the
      // baseline in buildPatch advances), so folding it into the key made
      // every visibility save look unsent forever after — the poller then
      // re-sent the patch with a stale base revision, the resulting 409
      // paused the whole fields channel, and later saves were never sent.
      return { key: JSON.stringify(built.patch), ...built };
    } catch (err) {
      setError(message(err));
      return null;
    }
  }
  const collectRef = useRef(collect);
  collectRef.current = collect;

  // Autosave poller: some sub-editors (formula, table, lookup) keep their own
  // internal state and do not re-render this component or fire form change
  // events, so change detection polls the collected patch instead of relying
  // on renders. The pristine snapshot (baseline) is never sent.
  useEffect(() => {
    if (lastSentRef.current === null) {
      const baseline = collectRef.current();
      if (baseline) lastSentRef.current = baseline.key;
    }
    const timer = setInterval(() => {
      if (savingRef.current) return;
      if (!nameRef.current.trim()) return; // invalid input stays local, unsent and unlost
      const current = collectRef.current();
      if (!current || (current.key === lastSentRef.current && current.listVisible === undefined)) return;
      savingRef.current = true;
      void onSaveRef.current(current.patch, current.listVisible)
        .then(() => {
          lastSentRef.current = current.key;
          if (current.listVisible !== undefined) confirmedListRef.current = current.listVisible;
          setError('');
        })
        .catch((err) => setError(message(err)))
        .finally(() => { savingRef.current = false; });
    }, 700);
    return () => clearInterval(timer);
  }, []);

  // R2-A (A-M02): post-render registration — the form onChange handler can
  // run before React state settles, so re-check after every render: any
  // collected patch that differs from the last server-confirmed snapshot
  // (or cannot be built at all) is a live local edit, and an empty name is
  // a live INVALID local edit. Neither may ever read as 'saved'.
  useEffect(() => {
    if (!onLocalEditRef.current) return;
    if (lastSentRef.current === null) return;
    const built = collectRef.current();
    if (built && rebaseRef.current) {
      rebaseRef.current = false;
      lastSentRef.current = built.key;
    }
    if (!built) {
      setLocalInvalid(true);
      onLocalEditRef.current('panel:' + field.fieldId, 'panel:' + field.fieldId, true);
      return;
    }
    const invalid = !(typeof built.patch.name === 'string' && built.patch.name.trim().length > 0);
    setLocalInvalid(invalid);
    if (built.key === lastSentRef.current && built.listVisible === undefined && !invalid) {
      // The collected patch IS the last server-confirmed snapshot: any
      // registration made while the save/refresh was still in flight is
      // now stale and must be cleared, or the status would stick at
      // 'unsaved' forever even though the server confirmed the edit.
      onLocalCleanRef.current?.('panel:' + field.fieldId);
      return;
    }
    onLocalEditRef.current('panel:' + field.fieldId, 'panel:' + field.fieldId, invalid);
  });

  // Flush on unmount (field switch): a pending edit for THIS field still saves.
  useEffect(() => () => {
    const current = collectRef.current();
    if (!current || lastSentRef.current === null
      || (current.key === lastSentRef.current && current.listVisible === undefined)) return;
    if (typeof current.patch.name === 'string' && !current.patch.name.trim()) return;
    void onSaveRef.current(current.patch, current.listVisible).catch(() => undefined);
  }, []);
  async function startDelete() {
    setConfirmDelete(true);
    setCheckingImpact(true);
    try {
      const result = await api<{ count: string }>(path + '/records/aggregates', token);
      setRecordCount(result.count);
    } catch {
      setRecordCount(null);
    } finally {
      setCheckingImpact(false);
    }
  }

  // R2-A (A-M04): the canvas and this panel share ONE field state. When
  // the field prop changes (e.g. a confirmed canvas inline rename) and the
  // corresponding local state still equals the previous server value
  // (untouched here), adopt the new server value — a later full patch from
  // this panel must never resurrect the old name/options/required.
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const requiredRef = useRef(required);
  requiredRef.current = required;
  const serverPrevRef = useRef({ name: field.name, required: field.required, options: JSON.stringify(field.options) });
  useEffect(() => {
    const prev = serverPrevRef.current;
    if (field.name !== prev.name && nameRef.current === prev.name) { rebaseRef.current = true; setName(field.name); }
    if (field.required !== prev.required && requiredRef.current === prev.required) { rebaseRef.current = true; setRequired(field.required); }
    const nextOptions = JSON.stringify(field.options);
    if (nextOptions !== prev.options && JSON.stringify(optionsRef.current) === prev.options) { rebaseRef.current = true; setOptions(field.options); }
    serverPrevRef.current = { name: field.name, required: field.required, options: nextOptions };
  }, [field.name, field.required, field.options]);

  const impact = computeFieldImpact(field, fields, layout, views);
  const initialInList = isFieldInDefaultListView(field, views);

  return <div className="stack property-editor">
    <form ref={formRef} className="stack" onChange={() => noteLocalEdit()} onSubmit={(event) => event.preventDefault()}>
      {localInvalid && <p role="alert" className="error" data-testid="draft-invalid-input">{t('draftInvalidInput')}</p>}
      {/* Tier 1: 基本設定 */}
      <section className="property-tier property-tier-basic stack" aria-label={t('tierBasic')}>
        <h4>{t('tierBasic')}</h4>
        <label>{t('fieldNameLabel')}
          <input required maxLength={120} value={name} onChange={(event) => {
            setName(event.target.value);
          }} />
        </label>
        {canRequire && <label className="option">
          <input type="checkbox" checked={required} onChange={(event) => {
            setRequired(event.target.checked);
          }} /> {t('requiredLabel')}
        </label>}
        {canShowInList && <label className="option">
          <input type="checkbox" checked={showInList} onChange={(event) => {
            setShowInList(event.target.checked);
          }} /> {t('showInListLabel')}
        </label>}

        {isOptionType && <>
          <label>{t('presentationLabel')}
            <select value={editedType} onChange={(event) => {
              setEditedType(event.target.value as FieldType);
            }}>
              <option value="select">{language === 'ja' ? '選択肢（単一）' : '下拉单选'}</option>
              <option value="radio">{language === 'ja' ? '選択肢（ボタン）' : '单选按钮'}</option>
              <option value="checkbox">{language === 'ja' ? 'チェックボックス' : '复选框'}</option>
              <option value="multiselect">{language === 'ja' ? '複数選択リスト' : '多选列表'}</option>
            </select>
          </label>
          <div className="stack">
            <span className="field-sublabel">{t('optionsHeading')}</span>
            {options.map((option, index) => {
              const serverOption = serverOptionMap.get(option.value);
              const lockedDisabled = !!serverOption?.disabled;
              return <div key={option.value} className="option-row inline">
                <input required aria-label={`${t('optionLabelPlaceholder')} ${index + 1}`}
                  value={option.label}
                  placeholder={t('optionLabelPlaceholder')}
                  onChange={(event) => {
                    setOptions((prev) => prev.map((entry, pos) => pos === index ? { ...entry, label: event.target.value } : entry));
                  }} />
                {serverOption ? <label className="option">
                  <input type="checkbox" checked={option.disabled} disabled={lockedDisabled}
                    onChange={(event) => {
                      setOptions((prev) => prev.map((entry, pos) => pos === index ? { ...entry, disabled: event.target.checked } : entry));
                    }} /> {t('deactivateOption')}
                </label> : options.length > 1 && <button type="button" onClick={() => {
                  setOptions((prev) => prev.filter((_, pos) => pos !== index));
                }}>{t('removeNewOption')}</button>}
              </div>;
            })}
            <button type="button" onClick={() => {
              const value = generateOptionValue(options.map((opt) => opt.value));
              setOptions((prev) => [...prev, {
                value,
                label: `${language === 'ja' ? '選択肢' : '选项'}${prev.length + 1}`,
                disabled: false,
              }]);
            }}>{t('addOptionBtn')}</button>
            <BulkOptionsEditor options={options} savedValues={new Set(field.options.map((opt) => opt.value))}
              onApply={(next) => setOptions(next)} />
          </div>
        </>}

        {(editedType === 'number' || editedType === 'calculation') && <label>{t('decimalPlacesLabel')}
          <input type="number" min={0} max={10} value={decimalPlaces} onChange={(event) => {
            setDecimalPlaces(event.target.value);
          }} />
        </label>}

        {editedType === 'calculation' && <>
          <FormulaEditor key={field.fieldId + ':calc'}
            initial={field.formula} fields={fields.filter((other) => other.fieldId !== field.fieldId)} required />
          <small className="muted">{t('calculationHint')}</small>
        </>}

        {editedType === 'text' && <div className="stack">
          <label className="option">
            <input type="checkbox" checked={autoCalc} onChange={(event) => setAutoCalc(event.target.checked)} /> {t('autoCalculate')}
          </label>
          <small className="muted">{t('autoCalculateHint')}</small>
          {autoCalc
            ? <FormulaEditor key={field.fieldId + ':textcalc'}
                initial={field.formula} fields={fields.filter((other) => other.fieldId !== field.fieldId)} required={false} />
            : <input type="hidden" name="formula" value="" />}
        </div>}

        {editedType === 'layout' && (field.layoutElement?.kind === 'label' || field.layoutElement?.kind === 'group') &&
          <label>{t('displayTextLabel')}
            <input maxLength={120} value={layoutText} onChange={(event) => {
              setLayoutText(event.target.value);
            }} />
          </label>}

        {editedType === 'lookup' && <LookupSettings token={token}
          fields={fields.filter((other) => other.fieldId !== field.fieldId)} initial={field.lookup} currentAppId={app.id} />}
        {editedType === 'related' && <RelatedSettings token={token}
          fields={fields.filter((other) => other.fieldId !== field.fieldId)} initial={field.related} />}
        {editedType === 'table' && <TableSettings initial={field.table} />}
        {editedType === 'autoNumber' && field.autoNumber && <div className="stack">
          <p className="muted">{t('autoNumberImmutableNote')}</p>
          <p className="muted">
            {t('autoNumberPrefixLabel')}: {field.autoNumber.prefix || '—'} · {t('autoNumberPaddingLabel')}: {field.autoNumber.padding}
          </p>
        </div>}
      </section>

      {/* Tier 2: 詳細設定 (default collapsed) */}
      <details className="property-tier property-tier-advanced">
        <summary>{t('tierAdvanced')}</summary>
        <div className="stack property-tier-body">
          <div className="stack">
            <label>{t('managementNumberLabel')}
              <input readOnly disabled value={field.code} />
            </label>
            <small className="muted">{t('managementNumberHelp')}</small>
          </div>

          {isRecordInput(editedType) && <label className="option">
            <input type="checkbox" checked={hideName} onChange={(event) => setHideName(event.target.checked)} /> {t('hideNameLabel')}
          </label>}

          {isRecordInput(editedType) && <label>{t('b9FieldHelpText')}
            <input name="helpText" maxLength={1000} value={helpText}
              onChange={(event) => setHelpText(event.target.value)} />
          </label>}

          {fieldContract[editedType].unique && !(editedType === 'text' && (Boolean(field.formula) || autoCalc)) && <label className="option">
            <input type="checkbox" checked={uniqueValue} onChange={(event) => setUniqueValue(event.target.checked)} /> {t('uniqueValueLabel')}
          </label>}

          {directoryType(editedType) && <SelectorCandidatePicker key={editedType} type={editedType}
            selected={selectorCandidates} onChange={setSelectorCandidates} path={path} token={token} />}

          {defaultTypes.has(editedType) && <>
            {multiOptionFieldTypes.has(editedType) ? <div className="stack">
              <span className="field-sublabel">{t('defaultValueLabel')}</span>
              <small className="muted">{t('defaultMultiHelp')}</small>
              {options.filter((opt) => !opt.disabled).map((opt) => <label key={opt.value} className="option">
                <input type="checkbox" checked={defaultMulti.includes(opt.value)} onChange={(event) =>
                  setDefaultMulti((prev) => event.target.checked ? [...prev, opt.value] : prev.filter((val) => val !== opt.value))} />
                {opt.label}
              </label>)}
            </div> : isOptionType ? <label>{t('defaultValueLabel')}
              <select value={defaultScalar} onChange={(event) => setDefaultScalar(event.target.value)}>
                <option value="">{t('chooseOption')}</option>
                {options.filter((opt) => !opt.disabled).map((opt) =>
                  <option key={opt.value} value={opt.value}>{opt.label}</option>)}
              </select>
            </label> : <label>{t('defaultValueLabel')}
              <input value={defaultScalar} disabled={defaultNow} onChange={(event) => setDefaultScalar(event.target.value)} />
            </label>}
            {['date', 'time', 'datetime'].includes(editedType) && <label className="option">
              <input type="checkbox" checked={defaultNow} onChange={(event) => setDefaultNow(event.target.checked)} /> {t('defaultNowLabel')}
            </label>}
          </>}

          {lengthTypes.has(editedType) && <>
            <label>{t('minLengthLabel')} <input type="number" min={0} max={100000} value={minLength}
              onChange={(event) => setMinLength(event.target.value)} /></label>
            <label>{t('maxLengthLabel')} <input type="number" min={0} max={100000} value={maxLength}
              onChange={(event) => setMaxLength(event.target.value)} /></label>
          </>}

          {editedType === 'number' && <>
            <label>{t('minValueLabel')} <input value={minValue} onChange={(event) => setMinValue(event.target.value)} /></label>
            <label>{t('maxValueLabel')} <input value={maxValue} onChange={(event) => setMaxValue(event.target.value)} /></label>
          </>}

          {(editedType === 'number' || editedType === 'calculation') && <>
            <label>{t('roundingModeLabel')} <select value={roundingMode}
              onChange={(event) => setRoundingMode(event.target.value as NonNullable<FieldAttributes['roundingMode']>)}>
              <option value="half-up">{t('roundingHalfUp')}</option>
              <option value="floor">{t('roundingFloor')}</option>
              <option value="ceil">{t('roundingCeil')}</option>
            </select></label>
            <label className="option">
              <input type="checkbox" checked={thousandsSeparator} onChange={(event) => setThousandsSeparator(event.target.checked)} /> {t('thousandsSeparatorLabel')}
            </label>
            <label>{t('unitSymbolLabel')} <input maxLength={8} value={unitSymbol} onChange={(event) => setUnitSymbol(event.target.value)} /></label>
            <label>{t('unitPositionLabel')} <select value={unitPosition}
              onChange={(event) => setUnitPosition(event.target.value === 'prefix' ? 'prefix' : 'suffix')}>
              <option value="suffix">{t('unitSuffix')}</option>
              <option value="prefix">{t('unitPrefix')}</option>
            </select></label>
          </>}

          {editedType === 'calculation' && <>
            <label>{t('displayFormatLabel')} <select value={displayFormat}
              onChange={(event) => setDisplayFormat(event.target.value)}>
              <option value="">{t('formatPlain')}</option>
              {calculationDisplayFormats.map((fmt) => <option key={fmt} value={fmt}>{t(displayFormatLabels[fmt])}</option>)}
            </select></label>
            <label className="option">
              <input type="checkbox" checked={hideFormula} onChange={(event) => setHideFormula(event.target.checked)} /> {t('hideFormulaLabel')}
            </label>
          </>}

          {(editedType === 'radio' || editedType === 'checkbox') && <label>{t('arrangementLabel')}
            <select value={arrangement} onChange={(event) => setArrangement(event.target.value === 'vertical' ? 'vertical' : 'horizontal')}>
              <option value="horizontal">{t('arrangementHorizontal')}</option>
              <option value="vertical">{t('arrangementVertical')}</option>
            </select>
          </label>}

          {editedType === 'attachment' && <label>{t('thumbnailSizeLabel')}
            <select value={thumbnailSize} onChange={(event) => setThumbnailSize(event.target.value)}>
              <option value="">{t('thumbnailDefault')}</option>
              <option value="50">50</option>
              <option value="150">150</option>
              <option value="250">250</option>
              <option value="500">500</option>
            </select>
          </label>}

          {editedType === 'text' && <label>{t('searchModeLabel')}
            <select value={searchMode} onChange={(event) => setSearchMode(event.target.value)}>
              <option value="">{t('searchModeNone')}</option>
              <option value="name">{t('searchModeName')}</option>
              <option value="kana">{t('searchModeKana')}</option>
              <option value="customer-id">{t('searchModeCustomerId')}</option>
            </select>
          </label>}
        </div>
      </details>

      {error && <p role="alert" className="error">{error}</p>}
    </form>

    {/* CORE-B3 (S5): duplicate is a first-class field action beside the
        settings themselves; it goes through the same composite create as
        a fresh field, so permissions and dependency rules are the
        server's, unchanged. */}
    {onDuplicate && isDuplicableField(field) && <section className="property-tier stack">
      <button type="button" disabled={busy} onClick={() => void onDuplicate()}>{t('duplicateFieldBtn')}</button>
    </section>}

    {/* Tier 3: 削除 */}
    <section className="property-tier property-tier-delete stack" aria-label={t('tierDelete')}>
      {!confirmDelete ? <button type="button" className="subtle-danger" disabled={busy} onClick={() => void startDelete()}>
        {t('deleteFieldBtn')}
      </button> : <div className="delete-confirm stack" role="region" aria-label={t('deleteConfirmTitle')}>
        <strong>{t('deleteConfirmTitle')}</strong>
        {checkingImpact ? <p className="muted">{t('deleteCheckingImpact')}</p> : <ul className="impact-list">
          {recordCount !== null && Number(recordCount) > 0
            ? <li>{t('deleteRecordCountPrefix')}{recordCount}{t('deleteRecordCountUnit')} — {t('deleteImpactRecords')}</li>
            : recordCount !== null && <li>{t('deleteImpactNoRecords')}</li>}
          {impact.formulaRefs && <li>{t('deleteImpactFormula')}</li>}
          {impact.lookupRefs && <li>{t('deleteImpactLookup')}</li>}
          {impact.relatedRefs && <li>{t('deleteImpactRelated')}</li>}
          {impact.viewRefs && <li>{t('deleteImpactView')}</li>}
          {impact.groupRefs && <li>{t('deleteImpactGroup')}</li>}
        </ul>}
        <div className="inline">
          <button type="button" className="danger" disabled={busy} onClick={() => void onDelete()}>{t('deleteConfirmBtn')}</button>
          <button type="button" disabled={busy} onClick={() => setConfirmDelete(false)}>{t('deleteCancelBtn')}</button>
        </div>
      </div>}
    </section>
  </div>;
}

function PendingFieldConfigurator({
  pending, fields, app, token, busy, onComplete, onDiscard,
}: {
  pending: ComponentDefinition;
  fields: Field[];
  app: App;
  token: string;
  busy: boolean;
  onComplete: (payload: Record<string, unknown>) => Promise<void>;
  onDiscard: () => void;
}) {
  const { t, language } = useLanguage();
  const [name, setName] = useState(() => generateUniqueName(pending.name[language], fields.map((f) => f.name)));
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    const values = new FormData(event.currentTarget);
    try {
      const code = generateUniqueCode(pending.type, fields.map((f) => f.code));
      const payload: Record<string, unknown> = {
        name: name.trim(),
        code,
        type: pending.type,
        required: false,
        ...(pending.type === 'lookup' && { lookup: JSON.parse(String(values.get('lookup'))) }),
        ...(pending.type === 'related' && { related: JSON.parse(String(values.get('related'))) }),
      };
      await onComplete(payload);
    } catch (err) {
      setError(message(err));
    }
  }

  return <form className="stack" onSubmit={(event) => void submit(event)}>
    <h4>{t('tierBasic')}</h4>
    <p className="muted">{t('pendingConfigureNote')}</p>
    <label>{t('fieldNameLabel')}
      <input required maxLength={120} value={name} onChange={(event) => setName(event.target.value)} />
    </label>
    {pending.type === 'lookup' && <LookupSettings token={token} fields={fields} currentAppId={app.id} />}
    {pending.type === 'related' && <RelatedSettings token={token} fields={fields} />}
    {error && <p role="alert" className="error">{error}</p>}
    <div className="inline">
      <button type="submit" className="primary" disabled={busy}>{t('saveAndAddBtn')}</button>
      <button type="button" disabled={busy} onClick={onDiscard}>{t('discardPendingBtn')}</button>
    </div>
  </form>;
}

export function PropertyPanel({
  app, token, fields, layout, views, selectedField, pendingItem, busy,
  onSaveField, onDeleteField, onDuplicateField, onCompletePending, onDiscardPending,
  editorEpoch = 0, onLocalEdit, onLocalClean,
}: {
  app: App;
  token: string;
  fields: Field[];
  layout: FormLayout;
  views: ViewConfiguration;
  selectedField?: Field;
  pendingItem?: ComponentDefinition;
  busy: boolean;
  onSaveField: (fieldId: string, patch: Record<string, unknown>, listVisible?: boolean, editKey?: string) => Promise<void>;
  onDeleteField: (fieldId: string) => Promise<void>;
  onDuplicateField?: (field: Field) => Promise<void>;
  onCompletePending: (payload: Record<string, unknown>) => Promise<void>;
  onDiscardPending: () => void;
  editorEpoch?: number;
  onLocalEdit?: (oldKey: string | undefined, newKey: string, invalid: boolean) => void;
  onLocalClean?: (key: string) => void;
}) {
  const { t, language } = useLanguage();

  return <aside className="property-panel stack" aria-label={t('propertyPanelTitle')}>
    <h3>{t('propertyPanelTitle')}</h3>
    {pendingItem ? (
      <PendingFieldConfigurator key={pendingItem.id} pending={pendingItem} fields={fields} app={app} token={token}
        busy={busy} onComplete={onCompletePending} onDiscard={onDiscardPending} />
    ) : selectedField ? (
      <SelectedFieldEditor
        key={selectedField.fieldId + (selectedField.attributes?.labels ? language : '') + ':' + editorEpoch}
        field={selectedField}
        fields={fields}
        layout={layout}
        views={views}
        app={app}
        token={token}
        busy={busy}
        onSave={(patch, listVisible) => onSaveField(selectedField.fieldId, patch, listVisible, 'panel:' + selectedField.fieldId)}
        onLocalEdit={onLocalEdit}
        onLocalClean={onLocalClean}
        onDelete={() => onDeleteField(selectedField.fieldId)}
        onDuplicate={onDuplicateField ? () => onDuplicateField(selectedField) : undefined}
      />
    ) : (
      <div className="stack property-empty">
        <section className="app-info-card stack" aria-label={t('appInfoHeading')}>
          <h4>{t('appInfoHeading')}</h4>
          <div className="inline">
            <span className="app-icon" aria-hidden="true">{app.icon || app.name.slice(0, 1) || 'S'}</span>
            <div className="stack app-info-text">
              <strong>{app.name}</strong>
              <small className="muted">{app.description || t('appNoDescription')}</small>
            </div>
          </div>
        </section>
        <section className="how-to-pick stack" aria-label={t('howToPickTitle')}>
          <h4>{t('howToPickTitle')}</h4>
          <p className="muted">{t('howToPickIntro')}</p>
          <ul className="how-to-pick-list">
            <li>{t('howToPickText')}</li>
            <li>{t('howToPickChoice')}</li>
            <li>{t('howToPickNumber')}</li>
            <li>{t('howToPickLink')}</li>
          </ul>
        </section>
      </div>
    )}
  </aside>;
}
