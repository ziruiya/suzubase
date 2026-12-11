import { useLanguage } from './i18n';
import { useEffect, useState } from 'react';
import {
  fieldContract, workflowComparisonOperators, workflowInstructionsMaxLength, type AssigneeSource, type WorkflowAction, type WorkflowCondition,
  type WorkflowDefinition, type WorkflowGraph, type WorkflowState,
} from '@suzubase/shared-types';
import { api, appPath, json, message, type App, type Field } from './api';
import { directoryType, type SelectorOptions } from './selector-options';
import { WorkflowDiagram } from './workflow-diagram';

type Settings = { enabled: boolean; versions: Pick<WorkflowDefinition, 'version' | 'status'>[]; draft: WorkflowDefinition | null };
type RuleProps = { fields: Field[]; directory?: SelectorOptions };

function Rules({ rules, change, fields, directory }: RuleProps & {
  rules: AssigneeSource[]; change: (rules: AssigneeSource[]) => void;
}) {
  const { t } = useLanguage();
  return <fieldset className="stack">
    <legend>{t('f1Assignees')}</legend>
    {rules.map((rule, index) => {
      const update = (next: AssigneeSource) => change(rules.map((entry, i) => i === index ? next : entry));
      const choices = directoryType(rule.kind) ? directory?.[rule.kind].filter(({ disabled }) => !disabled) :
        rule.kind === 'user-field' ? fields.filter(({ type }) => type === 'user').map(({ fieldId, name }) => ({ id: fieldId, name })) : undefined;
      return <div className="inline" key={index}>
        <label>{t('f1Source')} <select value={rule.kind} onChange={(event) => {
          const kind = event.target.value as AssigneeSource['kind'];
          update(kind === 'creator' || kind === 'previous' ? { kind } : { kind, id: '' });
        }}>
          <option value="creator">{t('f1Creator')}</option><option value="previous">{t('f1PreviousAssignees')}</option>
          <option value="user">{t('f1User')}</option><option value="organization">{t('f1Organization')}</option><option value="group">{t('f1Group')}</option>
          <option value="user-field">{t('f1UserField')}</option>
        </select></label>
        {'id' in rule && <label>{t('f1AssigneeSource')} <select required value={rule.id} onChange={(event) => update({ ...rule, id: event.target.value })}>
          <option value="">{t('f1SelectSource')}</option>
          {rule.id && !choices?.some(({ id }) => id === rule.id) && <option value={rule.id}>{rule.id}</option>}
          {choices?.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></label>}
        <button type="button" onClick={() => change(rules.filter((_, i) => i !== index))}>{t('f1RemoveSource')}</button>
      </div>;
    })}
    <button type="button" onClick={() => change([...rules, { kind: 'creator' }])}>{t('f1AddAssigneeSource')}</button>
  </fieldset>;
}

const operators = [
  ['eq', 'condEq'], ['ne', 'condNe'], ['empty', 'condEmpty'], ['nonempty', 'condNonempty'],
  ['current-user', 'condCurrentUser'], ['current-user-group', 'condCurrentUserGroup'],
  ['lt', 'f1LessThan'], ['lte', 'lte'], ['gt', 'f1GreaterThan'], ['gte', 'gte'],
] as const;

function ActionConditions({ conditions, fields, change }: {
  conditions: WorkflowCondition[]; fields: Field[]; change: (conditions: WorkflowCondition[]) => void;
}) {
  const { t } = useLanguage();
  const supported = fields.filter(({ type }) => fieldContract[type].filter);
  return <fieldset className="stack">
    <legend>{t('f1AllConditions')}</legend>
    {conditions.map((condition, index) => {
      const update = (next: WorkflowCondition) => change(conditions.map((entry, i) => i === index ? next : entry));
      const field = fields.find(({ fieldId }) => fieldId === condition.fieldId);
      return <div className="inline" key={index}>
        <label>{t('f1Field')} <select required value={condition.fieldId} onChange={(event) => update({
          fieldId: event.target.value, operator: 'eq', value: '',
        })}><option value="">{t('f1ChooseField')}</option>{supported.map(({ fieldId, name }) => <option key={fieldId} value={fieldId}>{name}</option>)}</select></label>
        <label>{t('f1Operator')} <select value={condition.operator} onChange={(event) => {
          const operator = event.target.value as WorkflowCondition['operator'];
          const fieldId = condition.fieldId;
          update(operator === 'empty' || operator === 'nonempty' || operator === 'current-user' || operator === 'current-user-group'
            ? { fieldId, operator } : { fieldId, operator, value: 'value' in condition ? condition.value : '' });
        }}>{operators.filter(([operator]) => {
          if (operator === 'current-user') return field?.type === 'user';
          if (operator === 'current-user-group') return field?.type === 'group';
          return field?.type === 'number' || !workflowComparisonOperators.some((item) => item === operator);
        }).map(([operator, label]) => <option value={operator} key={operator}>{t(label)}</option>)}</select></label>
        {'value' in condition && <label>{t('viewValue')} <input value={condition.value} onChange={(event) => update({ ...condition, value: event.target.value })} /></label>}
        <button type="button" onClick={() => change(conditions.filter((_, i) => i !== index))}>{t('viewRemoveFilter')}</button>
      </div>;
    })}
    {!!supported.length && <button type="button" onClick={() => change([...conditions, { fieldId: '', operator: 'eq', value: '' }])}>{t('viewAddFilter')}</button>}
  </fieldset>;
}

const emptyGraph: WorkflowGraph = { states: [], actions: [] };

export function WorkflowSettings({ app, token, fields }: { app: App; token: string; fields: Field[] }) {
  const { t } = useLanguage();
  const path = appPath(app.id) + '/workflow';
  const [settings, setSettings] = useState<Settings>();
  const [graph, setGraph] = useState<WorkflowGraph>(emptyGraph);
  const [selected, setSelected] = useState<WorkflowDefinition>();
  const [directory, setDirectory] = useState<SelectorOptions>();
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const abort = new AbortController();
    const request = { signal: abort.signal };
    void api<Settings>(path, token, request).then((result) => {
      setSettings(result);
      setGraph(result.draft ?? emptyGraph);
    }).catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    void api<SelectorOptions>(path + '/directory', token, request).then(setDirectory)
      .catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    return () => abort.abort();
  }, [path, app.id, token]);

  function change(next: WorkflowGraph) {
    setGraph(next);
    setDirty(true);
    setNotice('');
  }
  function updateState(next: WorkflowState) {
    change({ ...graph, states: graph.states.map((state) => state.id === next.id ? next :
      next.initial ? { ...state, initial: false } : state) });
  }
  function updateAction(next: WorkflowAction) {
    change({ ...graph, actions: graph.actions.map((action) => action.id === next.id ? next : action) });
  }
  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await operation(); } catch (error) { setError(message(error)); } finally { setBusy(false); }
  }
  async function refresh(nextNotice: string) {
    const result = await api<Settings>(path, token);
    setSettings(result);
    setGraph(result.draft ?? emptyGraph);
    setDirty(false);
    setNotice(nextNotice);
  }

  return <section className="stack" aria-label={t('f1WorkflowSettings')}>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {settings && <>
      <label className="option"><input type="checkbox" checked={settings.enabled}
        disabled={busy || !settings.versions.some(({ status }) => status === 'published')} onChange={(event) => {
          const enabled = event.target.checked;
          void run(async () => {
            await api(path + '/enabled', token, json('PATCH', { enabled }));
            setSettings({ ...settings, enabled });
          });
        }} /> {t('f1EnableWorkflow')}</label>
      {settings.versions.filter(({ status }) => status === 'published').map(({ version }) =>
        <button type="button" key={version} disabled={busy} onClick={() => void run(async () =>
          setSelected(await api<WorkflowDefinition>(path + '/versions/' + version, token)))}>{t('f1ViewPublishedVersion')} {version}</button>)}
      {selected && <details open>
        <summary>{t('f1PublishedVersionLabel')} {selected.version}</summary>
        <ul>{selected.states.map((state) => <li key={state.id}>{state.name}{state.initial && ' · ' + t('f1InitialState')}{state.terminal && ' · ' + t('f1TerminalState')}</li>)}</ul>
        <ul>{selected.actions.map((action) => <li key={action.id}>{action.name} · {
          selected.states.find(({ id }) => id === action.fromStateId)?.name} → {
          selected.states.find(({ id }) => id === action.toStateId)?.name}</li>)}</ul>
        <button type="button" disabled={busy || dirty || !!settings.draft} onClick={() =>
          change({ states: selected.states, actions: selected.actions })}>{t('f1UseAsDraft')}</button>
        <button type="button" onClick={() => setSelected(undefined)}>{t('f1CloseVersion')}</button>
      </details>}
      <form className="stack" onSubmit={(event) => {
        event.preventDefault();
        void run(async () => {
          await api(path + '/draft', token, json('PUT', { states: graph.states, actions: graph.actions }));
          await refresh(t('f1WorkflowDraftSaved'));
        });
      }}>
        <h3>{settings.draft ? t('f1WorkflowDraftVersion', { version: settings.draft.version }) : t('f1NewWorkflowDraft')}</h3>
        {graph.states.length > 0 && <WorkflowDiagram
          states={graph.states}
          actions={graph.actions.map((action) => ({ ...action, eventType: action.eventType ?? 'transitioned' }))}
          label={t('f1cWorkflowDiagram')} />}
        {graph.states.map((state) => <fieldset key={state.id} className="stack">
          <legend>{state.name || t('viewWorkflow')}</legend>
          <label>{t('f1Name')} <input required value={state.name} onChange={(event) => updateState({ ...state, name: event.target.value })} /></label>
          <label>{t('f1ExecutorInstructions')} <textarea value={state.instructions ?? ''} maxLength={workflowInstructionsMaxLength}
            onChange={(event) => updateState({ ...state, instructions: event.target.value || undefined })} /></label>
          <label>{t('f1StateIdentifier')} <input required pattern="[a-z][a-z0-9_\-]{0,63}" value={state.code} onChange={(event) =>
            updateState({ ...state, code: event.target.value })} /></label>
          <label className="option"><input type="checkbox" checked={state.initial} onChange={(event) =>
            updateState({ ...state, initial: event.target.checked })} /> {t('f1InitialState')}</label>
          <label className="option"><input type="checkbox" checked={state.terminal} onChange={(event) =>
            updateState({ ...state, terminal: event.target.checked })} /> {t('f1TerminalState')}</label>
          <Rules rules={state.assignees} fields={fields} directory={directory} change={(assignees) => updateState({ ...state, assignees })} />
          <button type="button" onClick={() => change({
            states: graph.states.filter(({ id }) => id !== state.id),
            actions: graph.actions.filter(({ fromStateId, toStateId }) => fromStateId !== state.id && toStateId !== state.id),
          })}>{t('f1RemoveState')}</button>
        </fieldset>)}
        <button type="button" onClick={() => change({ ...graph, states: [...graph.states, {
          id: crypto.randomUUID(), name: '', code: '', initial: !graph.states.length, terminal: false, assignees: [],
        }] })}>{t('f1AddState')}</button>
        {graph.actions.map((action) => <fieldset className="stack" key={action.id}>
          <legend>{action.name || t('f1WorkflowAction')}</legend>
          <label>{t('f1Name')} <input required value={action.name} onChange={(event) => updateAction({ ...action, name: event.target.value })} /></label>
          <label>{t('f1ExecutorInstructions')} <textarea value={action.instructions ?? ''} maxLength={workflowInstructionsMaxLength}
            onChange={(event) => updateAction({ ...action, instructions: event.target.value || undefined })} /></label>
          {(['fromStateId', 'toStateId'] as const).map((key) => <label key={key}>{key === 'fromStateId' ? t('f1WorkflowFrom') : t('f1WorkflowTo')}
            <select required value={action[key]} onChange={(event) => updateAction({ ...action, [key]: event.target.value })}>
              <option value="">{t('f1ChooseState')}</option>
              {graph.states.filter((state) => key === 'toStateId' || !state.terminal).map(({ id, name }) =>
                <option key={id} value={id}>{name}</option>)}
            </select>
          </label>)}
          <label>{t('f1HistoryEventType')} <select value={action.eventType ?? 'transitioned'} onChange={(event) =>
            updateAction({ ...action, eventType: event.target.value as WorkflowAction['eventType'] })}>
            <option value="transitioned">{t('f1ApprovedTransition')}</option><option value="rejected">{t('f1Rejected')}</option>
          </select></label>
          <label>{t('f1ExecutorMode')} <select value={action.executorMode ?? 'any'} onChange={(event) =>
            updateAction({ ...action, executorMode: event.target.value as WorkflowAction['executorMode'] })}>
            <option value="any">{t('f1FirstExecutor')}</option>
            <option value="all">{t('f1AllExecutors')}</option>
          </select></label>
          <label className="option"><input type="checkbox" checked={action.automationAllowed ?? false} onChange={(event) =>
            updateAction({ ...action, automationAllowed: event.target.checked })} /> {t('f1AutomationMayRun')}</label>
          <label>{t('f1cCommentMode')} <select value={action.commentMode ?? 'optional'} onChange={(event) =>
            updateAction({ ...action, commentMode: event.target.value as WorkflowAction['commentMode'] })}>
            <option value="optional">{t('f1cCommentOptional')}</option>
            <option value="required">{t('f1cCommentRequired')}</option>
            <option value="disabled">{t('f1cCommentDisabled')}</option>
          </select></label>
          <label className="option"><input type="checkbox" checked={action.buttonHidden ?? false} onChange={(event) =>
            updateAction({ ...action, buttonHidden: event.target.checked })} /> {t('f1cHideActionButton')}</label>
          <ActionConditions conditions={action.conditions} fields={fields} change={(conditions) => updateAction({ ...action, conditions })} />
          <Rules rules={action.assignees} fields={fields} directory={directory} change={(assignees) => updateAction({ ...action, assignees })} />
          <button type="button" onClick={() => change({ ...graph, actions: graph.actions.filter(({ id }) => id !== action.id) })}>{t('f1RemoveAction')}</button>
        </fieldset>)}
        <button type="button" disabled={!graph.states.length} onClick={() => change({ ...graph, actions: [...graph.actions, {
          id: crypto.randomUUID(), name: '', fromStateId: '', toStateId: '', conditions: [], assignees: [],
          eventType: 'transitioned', executorMode: 'any', automationAllowed: false,
        }] })}>{t('f1AddAction')}</button>
        <div className="inline">
          <button type="submit" disabled={busy || !dirty}>{t('f1SaveWorkflowDraft')}</button>
          <button type="button" disabled={busy || dirty || !settings.draft} onClick={() => void run(async () => {
            await api(path + '/publish', token, json('POST'));
            await refresh(t('f1WorkflowPublished'));
          })}>{t('f1PublishWorkflow')}</button>
        </div>
      </form>
    </>}
  </section>;
}
