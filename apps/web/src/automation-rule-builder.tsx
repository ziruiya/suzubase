import { useLanguage } from './i18n';
import { useEffect, useState, type FormEvent } from 'react';
import { api, appPath, json, message, type App, type AppSummary } from './api';

// P3-D wave3 (brief section 6): the automation management surface must let
// a business administrator complete the whole lifecycle without code --
// build a rule from trigger / condition / action forms, confirm the
// generated permission grant, dry-run against a real record, publish,
// enable, inspect runs and recover failures. Before this component the
// settings page only exposed run monitoring; rule creation was API-only.

type RuleRow = {
  id: string; name: string; enabled: boolean;
  currentVersion: number | null; archivedAt: string | null;
};
type Finding = { code: string; severity: string; message?: string };
type Preflight = { publishable: boolean; findings: Finding[] };
type WorkflowGraphShape = {
  states: { id: string; name: string }[];
  actions: { id: string; name: string; automationAllowed?: boolean }[];
};
type WorkflowSettingsShape = { published?: WorkflowGraphShape | null; draft?: WorkflowGraphShape | null };

const emptyGroup = { operator: 'and' as const, groups: [] as never[] };
const operators = ['eq', 'ne', 'gt', 'lt', 'gte', 'lte', 'contains', 'not_contains', 'empty', 'nonempty', 'in', 'contains_any', 'contains_all', 'changed_to'] as const;
const operatorLabels = {"eq": "eq", "ne": "ne", "gt": "f1GreaterThan", "lt": "f1LessThan", "gte": "gte", "lte": "lte", "contains": "contains", "not_contains": "notContains", "empty": "empty", "nonempty": "nonempty", "in": "f1ValueIn", "contains_any": "any", "contains_all": "f1ContainsAll", "changed_to": "f1ChangedTo"} as const;
const actionTypes = ['NOTIFY', 'UPDATE_FIELDS', 'CREATE_RECORD', 'ADVANCE_WORKFLOW', 'WEBHOOK',
  'CONNECTOR_TEAMS_POST', 'CONNECTOR_OUTLOOK_EVENT', 'CONNECTOR_OUTLOOK_MAIL',
  'CONNECTOR_ONEDRIVE_UPLOAD', 'CONNECTOR_ONEDRIVE_DOWNLOAD',
  'CONNECTOR_SHAREPOINT_UPLOAD', 'CONNECTOR_SHAREPOINT_DOWNLOAD',
  'CONNECTOR_SHAREPOINT_CREATE_FOLDER', 'CONNECTOR_SHAREPOINT_APPEND_ITEM',
  'CONNECTOR_EXCEL_APPEND_ROW', 'CONNECTOR_EXCEL_UPDATE_ROW', 'CONNECTOR_EXCEL_SET_CELL'] as const;
type ActionType = typeof actionTypes[number];
const actionLabels = {"NOTIFY": "f1SendNotice", "UPDATE_FIELDS": "f1AutomationUpdateFields", "CREATE_RECORD": "f1AutomationCreateRecord", "ADVANCE_WORKFLOW": "f1AutomationAdvanceWorkflow", "WEBHOOK": "f1AutomationSendWebhook", "CONNECTOR_TEAMS_POST": "j5AutomationTeamsPost", "CONNECTOR_OUTLOOK_EVENT": "j5AutomationOutlookEvent", "CONNECTOR_OUTLOOK_MAIL": "j5AutomationOutlookMail", "CONNECTOR_ONEDRIVE_UPLOAD": "j5AutomationOneDriveUpload", "CONNECTOR_ONEDRIVE_DOWNLOAD": "j5AutomationOneDriveDownload", "CONNECTOR_SHAREPOINT_UPLOAD": "j5AutomationSharePointUpload", "CONNECTOR_SHAREPOINT_DOWNLOAD": "j5AutomationSharePointDownload", "CONNECTOR_SHAREPOINT_CREATE_FOLDER": "j5AutomationSharePointCreateFolder", "CONNECTOR_SHAREPOINT_APPEND_ITEM": "j5AutomationSharePointAppendItem", "CONNECTOR_EXCEL_APPEND_ROW": "j5AutomationExcelAppendRow", "CONNECTOR_EXCEL_UPDATE_ROW": "j5AutomationExcelUpdateRow", "CONNECTOR_EXCEL_SET_CELL": "j5AutomationExcelSetCell"} as const;
const fileSourceKeys = ['filename', 'fileid', 'fileurl', 'filesize', 'filemodified', 'changekind', 'file'] as const;

type ActionDraft = {
  key: number; type: ActionType;
  recipientFieldId: string; recipientUserIds: string; title: string; body: string;
  updateFieldId: string; updateMode: string; updateValue: string; updateSourceFieldId: string;
  targetAppId: string; mapTargetFieldId: string; mapMode: string; mapValue: string; mapSourceFieldId: string;
  workflowActionId: string; endpointId: string;
  connectorConnectionId: string; connectorTeamId: string; connectorChannelId: string;
  connectorCalendarId: string; connectorMessage: string; connectorSubject: string;
  connectorBody: string; connectorStart: string; connectorEnd: string;
  connectorDuration: string; connectorTimeZone: string; connectorRecipients: string;
  connectorErrorEmail: boolean;
  connectorSourceFieldId: string; connectorFolderPath: string; connectorItemId: string;
  connectorItemPath: string; connectorTargetFieldId: string;
  connectorDriveId: string; connectorSiteId: string; connectorListId: string;
  connectorParentItemId: string; connectorFolderName: string;
  connectorItemFieldName: string; connectorItemFieldMode: string;
  connectorItemFieldValue: string; connectorItemSourceFieldId: string;
  connectorTableName: string; connectorKeyColumn: string; connectorWorksheet: string;
  connectorCellAddress: string; connectorCellValue: string;
  connectorExcelColumn: string; connectorExcelMode: string; connectorExcelValue: string;
  connectorExcelSourceFieldId: string;
};
const newAction = (key: number): ActionDraft => ({
  key, type: 'NOTIFY',
  recipientFieldId: '', recipientUserIds: '', title: '', body: '',
  updateFieldId: '', updateMode: 'set', updateValue: '', updateSourceFieldId: '',
  targetAppId: '', mapTargetFieldId: '', mapMode: 'source', mapValue: '', mapSourceFieldId: '',
  workflowActionId: '', endpointId: '',
  connectorConnectionId: '', connectorTeamId: '', connectorChannelId: '',
  connectorCalendarId: '', connectorMessage: '', connectorSubject: '',
  connectorBody: '', connectorStart: '', connectorEnd: '',
  connectorDuration: '', connectorTimeZone: 'Asia/Tokyo', connectorRecipients: '',
  connectorErrorEmail: false,
  connectorSourceFieldId: '', connectorFolderPath: '', connectorItemId: '',
  connectorItemPath: '', connectorTargetFieldId: '',
  connectorDriveId: '', connectorSiteId: '', connectorListId: '',
  connectorParentItemId: '', connectorFolderName: '',
  connectorItemFieldName: '', connectorItemFieldMode: 'source',
  connectorItemFieldValue: '', connectorItemSourceFieldId: '',
  connectorTableName: '', connectorKeyColumn: '', connectorWorksheet: '',
  connectorCellAddress: '', connectorCellValue: '',
  connectorExcelColumn: '', connectorExcelMode: 'source', connectorExcelValue: '',
  connectorExcelSourceFieldId: '',
});

let actionKey = 1;

export function AutomationRuleBuilder({ app, token }: { app: App; token: string }) {
  const { t } = useLanguage();
  const path = appPath(app.id) + '/automation';
  const fields = app.fields ?? [];
  const [rules, setRules] = useState<RuleRow[]>([]);
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [targetFields, setTargetFields] = useState<Record<string, App['fields']>>({});
  const [workflow, setWorkflow] = useState<WorkflowGraphShape>();
  const [endpoints, setEndpoints] = useState<{ id: string; name: string; url: string }[]>([]);
  const [connections, setConnections] = useState<{ id: string; name: string; service: string; status: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Builder form state.
  const [name, setName] = useState('');
  const [group, setGroup] = useState('');
  const [triggerType, setTriggerType] = useState('record.created');
  const [triggerFieldId, setTriggerFieldId] = useState('');
  const [triggerNewValue, setTriggerNewValue] = useState('');
  const [toStateId, setToStateId] = useState('');
  const [allowManual, setAllowManual] = useState(false);
  const [cadence, setCadence] = useState('weekly');
  const [weekday, setWeekday] = useState('1');
  const [monthDay, setMonthDay] = useState('1');
  const [localTime, setLocalTime] = useState('09:00');
  const [timezone, setTimezone] = useState('Asia/Tokyo');
  const [offsetDays, setOffsetDays] = useState('-3');
  const [missedRunPolicy, setMissedRunPolicy] = useState('');
  const [watchConnectionId, setWatchConnectionId] = useState('');
  const [watchDriveId, setWatchDriveId] = useState('');
  const [watchFolderItemId, setWatchFolderItemId] = useState('');
  const [watchKindAdded, setWatchKindAdded] = useState(true);
  const [watchKindChanged, setWatchKindChanged] = useState(true);
  const [watchMapTargetFieldId, setWatchMapTargetFieldId] = useState('');
  const [watchMapMode, setWatchMapMode] = useState('source');
  const [watchMapValue, setWatchMapValue] = useState('');
  const [watchMapSourceKey, setWatchMapSourceKey] = useState('filename');
  const [excelWatchItemId, setExcelWatchItemId] = useState('');
  const [excelWatchItemPath, setExcelWatchItemPath] = useState('');
  const [excelWatchTableName, setExcelWatchTableName] = useState('');
  const [excelWatchKeyColumn, setExcelWatchKeyColumn] = useState('');
  const [excelWatchMapTargetFieldId, setExcelWatchMapTargetFieldId] = useState('');
  const [excelWatchMapMode, setExcelWatchMapMode] = useState('source');
  const [excelWatchMapValue, setExcelWatchMapValue] = useState('');
  const [excelWatchMapSource, setExcelWatchMapSource] = useState('');
  const [condFieldId, setCondFieldId] = useState('');
  const [condOperator, setCondOperator] = useState('eq');
  const [condValue, setCondValue] = useState('');
  const [actions, setActions] = useState<ActionDraft[]>([newAction(actionKey++)]);

  // Lifecycle state (per selected rule).
  const [selectedRuleId, setSelectedRuleId] = useState('');
  const [selectedVersion, setSelectedVersion] = useState('1');
  const [readable, setReadable] = useState<string[]>([]);
  const [writable, setWritable] = useState<string[]>([]);
  const [grantTargets, setGrantTargets] = useState<string[]>([]);
  const [grantOps, setGrantOps] = useState<string[]>([]);
  const [preflight, setPreflight] = useState<Preflight>();
  const [dryRunRecordId, setDryRunRecordId] = useState('');
  const [dryRunResult, setDryRunResult] = useState<unknown>();

  async function loadRules() {
    setRules(await api<RuleRow[]>(path + '/rules', token));
  }
  useEffect(() => {
    const abort = new AbortController();
    const request = { signal: abort.signal };
    void api<RuleRow[]>(path + '/rules', token, request).then(setRules).catch(() => undefined);
    void api<AppSummary[]>('/apps', token, request).then(setApps).catch(() => undefined);
    void api<{ id: string; name: string; url: string }[]>(path + '/webhook-endpoints', token, request)
      .then(setEndpoints).catch(() => undefined);
    void api<{ connections: { id: string; name: string; service: string; status: string }[] }>('/tenant/connector-connections', token, request)
      .then((view) => setConnections(view.connections)).catch(() => undefined);
    void api<WorkflowSettingsShape>(appPath(app.id) + '/workflow', token, request)
      .then((result) => setWorkflow(result.published ?? result.draft ?? undefined)).catch(() => undefined);
    return () => abort.abort();
  }, [path, token, app.id]);

  async function run(operation: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('');
    try { await operation(); } catch (e) { setError(message(e)); } finally { setBusy(false); }
  }

  async function loadTargetFields(appId: string) {
    if (!appId || targetFields[appId]) return;
    const full = await api<App>('/apps/' + appId, token);
    setTargetFields((prev) => ({ ...prev, [appId]: full.fields ?? [] }));
  }

  function buildConfig() {
    const trigger: Record<string, unknown> = { eventType: triggerType };
    if (triggerType === 'record.updated') {
      if (triggerFieldId) trigger.fieldId = triggerFieldId;
      if (triggerFieldId && triggerNewValue) trigger.newValue = triggerNewValue;
    }
    if (triggerType.startsWith('workflow.')) trigger.toStateId = toStateId;
    if (allowManual) trigger.allowManual = true;
    if (triggerType === 'schedule.fixed') {
      const schedule: Record<string, unknown> = { cadence, localTime, timezone };
      if (cadence === 'weekly') schedule.weekdays = [Number(weekday)];
      if (cadence === 'monthly') schedule.monthDay = Number(monthDay);
      if (missedRunPolicy) schedule.missedRunPolicy = missedRunPolicy;
      trigger.schedule = schedule;
    }
    if (triggerType === 'schedule.dateRelative') {
      trigger.dateRelative = {
        source: 'field', fieldId: triggerFieldId, offsetDays: Number(offsetDays), localTime, timezone,
      };
    }
    if (triggerType === 'connector.fileChanged') {
      const kinds = [...(watchKindAdded ? ['added'] : []), ...(watchKindChanged ? ['changed'] : [])];
      trigger.connectorFileWatch = {
        connectionId: watchConnectionId,
        ...(watchDriveId.trim() ? { driveId: watchDriveId.trim() } : {}),
        ...(watchFolderItemId.trim() ? { folderItemId: watchFolderItemId.trim() } : {}),
        ...(kinds.length && kinds.length < 2 ? { kinds } : {}),
        fileMappings: [{
          targetFieldId: watchMapTargetFieldId, mode: watchMapMode,
          ...(watchMapMode === 'source' ? { sourceFieldId: watchMapSourceKey } : { value: watchMapValue }),
        }],
      };
    }
    if (triggerType === 'connector.excelRowAdded') {
      trigger.connectorExcelWatch = {
        connectionId: watchConnectionId,
        ...(excelWatchItemId.trim() ? { itemId: excelWatchItemId.trim() } : {}),
        ...(excelWatchItemPath.trim() ? { itemPath: excelWatchItemPath.trim() } : {}),
        tableName: excelWatchTableName, keyColumn: excelWatchKeyColumn,
        rowMappings: [{
          targetFieldId: excelWatchMapTargetFieldId, mode: excelWatchMapMode,
          ...(excelWatchMapMode === 'source' ? { sourceFieldId: excelWatchMapSource } : { value: excelWatchMapValue }),
        }],
      };
    }
    const conditionGroup = condFieldId
      ? { operator: 'and', groups: [{ conditions: [{ fieldId: condFieldId, operator: condOperator, ...(condOperator !== 'empty' && condOperator !== 'nonempty' && { value: condValue }) }] }] }
      : emptyGroup;
    return {
      schemaVersion: 1,
      ...(group.trim() ? { group: group.trim() } : {}),
      trigger,
      conditions: { eventSnapshot: conditionGroup, currentState: conditionGroup },
      actions: actions.map((draft) => {
        const actionId = crypto.randomUUID();
        if (draft.type === 'NOTIFY') return {
          actionId, type: draft.type, notify: {
            ...(draft.recipientFieldId ? { recipientFieldId: draft.recipientFieldId } : {}),
            ...(draft.recipientUserIds.trim() ? { recipientUserIds: draft.recipientUserIds.split(',').map((v) => v.trim()).filter(Boolean) } : {}),
            ...(draft.title ? { title: draft.title } : {}),
            ...(draft.body ? { body: draft.body } : {}),
          },
        };
        if (draft.type === 'UPDATE_FIELDS') return {
          actionId, type: draft.type, updates: [{
            fieldId: draft.updateFieldId, mode: draft.updateMode,
            ...(draft.updateMode === 'copy' ? { sourceFieldId: draft.updateSourceFieldId } : {}),
            ...(draft.updateMode === 'set' || draft.updateMode === 'increment' || draft.updateMode === 'decrement' ? { value: draft.updateValue } : {}),
          }],
        };
        if (draft.type === 'CREATE_RECORD') return {
          actionId, type: draft.type, targetAppId: draft.targetAppId, mappings: [{
            targetFieldId: draft.mapTargetFieldId, mode: draft.mapMode,
            ...(draft.mapMode === 'source' ? { sourceFieldId: draft.mapSourceFieldId } : { value: draft.mapValue }),
          }],
        };
        if (draft.type === 'ADVANCE_WORKFLOW') return { actionId, type: draft.type, workflowActionId: draft.workflowActionId };
        if (draft.type.startsWith('CONNECTOR_')) return {
          actionId, type: draft.type, connector: {
            connectionId: draft.connectorConnectionId,
            ...(draft.connectorTeamId ? { teamId: draft.connectorTeamId } : {}),
            ...(draft.connectorChannelId ? { channelId: draft.connectorChannelId } : {}),
            ...(draft.connectorCalendarId ? { calendarId: draft.connectorCalendarId } : {}),
            ...(draft.connectorMessage ? { message: draft.connectorMessage } : {}),
            ...(draft.connectorSubject ? { subject: draft.connectorSubject } : {}),
            ...(draft.connectorBody ? { body: draft.connectorBody } : {}),
            ...(draft.connectorStart ? { start: draft.connectorStart } : {}),
            ...(draft.connectorEnd ? { end: draft.connectorEnd } : {}),
            ...(draft.connectorDuration ? { durationMinutes: Number(draft.connectorDuration) } : {}),
            ...(draft.connectorTimeZone ? { timeZone: draft.connectorTimeZone } : {}),
            ...(draft.connectorRecipients.trim() ? { toRecipients: draft.connectorRecipients.split(',').map((v) => v.trim()).filter(Boolean) } : {}),
            ...(draft.connectorErrorEmail ? { errorNotifyEmail: true } : {}),
            ...(draft.connectorSourceFieldId ? { sourceFieldId: draft.connectorSourceFieldId } : {}),
            ...(draft.connectorFolderPath ? { folderPath: draft.connectorFolderPath } : {}),
            ...(draft.connectorItemId ? { itemId: draft.connectorItemId } : {}),
            ...(draft.connectorItemPath ? { itemPath: draft.connectorItemPath } : {}),
            ...(draft.connectorTargetFieldId ? { targetFieldId: draft.connectorTargetFieldId } : {}),
            ...(draft.connectorDriveId ? { driveId: draft.connectorDriveId } : {}),
            ...(draft.connectorSiteId ? { siteId: draft.connectorSiteId } : {}),
            ...(draft.connectorListId ? { listId: draft.connectorListId } : {}),
            ...(draft.connectorParentItemId ? { parentItemId: draft.connectorParentItemId } : {}),
            ...(draft.connectorFolderName ? { folderName: draft.connectorFolderName } : {}),
            ...(draft.type === 'CONNECTOR_SHAREPOINT_APPEND_ITEM' && draft.connectorItemFieldName ? { itemFields: [{
              name: draft.connectorItemFieldName, mode: draft.connectorItemFieldMode,
              ...(draft.connectorItemFieldMode === 'source'
                ? { sourceFieldId: draft.connectorItemSourceFieldId }
                : { value: draft.connectorItemFieldValue }),
            }] } : {}),
            ...(draft.connectorTableName ? { tableName: draft.connectorTableName } : {}),
            ...(draft.connectorKeyColumn ? { keyColumn: draft.connectorKeyColumn } : {}),
            ...(draft.connectorWorksheet ? { worksheet: draft.connectorWorksheet } : {}),
            ...(draft.connectorCellAddress ? { cellAddress: draft.connectorCellAddress } : {}),
            ...(draft.connectorCellValue ? { cellValue: draft.connectorCellValue } : {}),
            ...((draft.type === 'CONNECTOR_EXCEL_APPEND_ROW' || draft.type === 'CONNECTOR_EXCEL_UPDATE_ROW') && draft.connectorExcelColumn ? { excelColumns: [{
              column: draft.connectorExcelColumn, mode: draft.connectorExcelMode,
              ...(draft.connectorExcelMode === 'source' ? { sourceFieldId: draft.connectorExcelSourceFieldId } : { value: draft.connectorExcelValue }),
            }] } : {}),
          },
        };
        return { actionId, type: draft.type, webhook: { endpointId: draft.endpointId } };
      }),
    };
  }

  function createRule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      const saved = await api<{ rule: RuleRow; version: { version: number } }>(path + '/rules', token,
        json('POST', { name, config: buildConfig() }));
      setSelectedRuleId(saved.rule.id);
      setSelectedVersion(String(saved.version.version));
      // Pre-fill the grant form from the actions just configured: the
      // administrator confirms this generated summary instead of writing
      // any permission configuration by hand.
      const config = buildConfig();
      const readableIds = new Set<string>();
      if (triggerFieldId) readableIds.add(triggerFieldId);
      if (condFieldId) readableIds.add(condFieldId);
      for (const a of actions) {
        if (a.type.startsWith('CONNECTOR_')) {
          for (const text of [a.connectorMessage, a.connectorSubject, a.connectorBody,
            a.connectorFolderPath, a.connectorItemPath, a.connectorFolderName]) {
            for (const match of text.matchAll(/\{\{([0-9a-f-]{36})\}\}/gi)) readableIds.add(match[1].toLowerCase());
          }
          if ((a.type === 'CONNECTOR_ONEDRIVE_UPLOAD' || a.type === 'CONNECTOR_SHAREPOINT_UPLOAD') && a.connectorSourceFieldId) readableIds.add(a.connectorSourceFieldId);
          if (a.type === 'CONNECTOR_SHAREPOINT_APPEND_ITEM' && a.connectorItemFieldMode === 'source' && a.connectorItemSourceFieldId) readableIds.add(a.connectorItemSourceFieldId);
          if ((a.type === 'CONNECTOR_EXCEL_APPEND_ROW' || a.type === 'CONNECTOR_EXCEL_UPDATE_ROW') && a.connectorExcelSourceFieldId) readableIds.add(a.connectorExcelSourceFieldId);
        }
        if (a.type === 'NOTIFY' && a.recipientFieldId) readableIds.add(a.recipientFieldId);
        if (a.type === 'UPDATE_FIELDS' && a.updateSourceFieldId) readableIds.add(a.updateSourceFieldId);
        if (a.type === 'CREATE_RECORD' && a.mapSourceFieldId) readableIds.add(a.mapSourceFieldId);
      }
      setReadable([...readableIds]);
      setWritable([...actions.filter((a) => a.type === 'UPDATE_FIELDS').map((a) => a.updateFieldId).filter(Boolean),
        ...actions.filter((a) => a.type === 'CONNECTOR_ONEDRIVE_DOWNLOAD' || a.type === 'CONNECTOR_SHAREPOINT_DOWNLOAD').map((a) => a.connectorTargetFieldId).filter(Boolean),
        ...(triggerType === 'connector.fileChanged' && watchMapTargetFieldId ? [watchMapTargetFieldId] : []),
        ...(triggerType === 'connector.excelRowAdded' && excelWatchMapTargetFieldId ? [excelWatchMapTargetFieldId] : [])]);
      setGrantTargets(actions.filter((a) => a.type === 'CREATE_RECORD').map((a) => a.targetAppId).filter(Boolean));
      setGrantOps([...new Set(config.actions.map((a) => a.type))]);
      await loadRules();
      setNotice(t('f1RuleDraftSaved', { name, version: saved.version.version }));
    });
  }

  const selectedRule = rules.find((rule) => rule.id === selectedRuleId);
  const createPart = grantTargets.length ? t('f1GrantSummaryCreatePart', { count: grantTargets.length }) : '';
  const opsText = grantOps.length
    ? grantOps.map((op) => (op in actionLabels ? t(actionLabels[op as ActionType]) : op)).join('、')
    : t('f1None');
  const grantSummary = selectedRule
    ? t('f1GrantSummary', { read: readable.length, write: writable.length, createPart, ops: opsText })
    : '';

  function approveGrant() {
    void run(async () => {
      await api(path + `/rules/${selectedRuleId}/grants`, token, json('POST', {
        version: Number(selectedVersion), sourceAppId: app.id,
        readableFieldIds: readable, targetAppIds: grantTargets, writableFieldIds: writable,
        allowedOperations: grantOps,
      }));
      setNotice(t('f1GrantApproved', { version: selectedVersion }));
    });
  }
  function doPreflight() {
    void run(async () => {
      const result = await api<Preflight>(path + `/rules/${selectedRuleId}/preflight`, token,
        json('POST', { version: Number(selectedVersion) }));
      setPreflight(result);
      setNotice(t(result.publishable ? 'f1RulePreflightPassed' : 'f1RulePreflightBlocked'));
    });
  }
  function doDryRun() {
    void run(async () => {
      const result = await api<unknown>(path + `/rules/${selectedRuleId}/dry-run`, token,
        json('POST', { version: Number(selectedVersion), recordId: dryRunRecordId.trim() }));
      setDryRunResult(result);
      setNotice(t('f1DryRunFinished'));
    });
  }
  function doPublish() {
    void run(async () => {
      await api(path + `/rules/${selectedRuleId}/publish`, token, json('POST', { version: Number(selectedVersion) }));
      await loadRules();
      setNotice(t('f1RuleVersionPublished', { version: selectedVersion }));
    });
  }
  function doEnable(enabled: boolean) {
    void run(async () => {
      await api(path + `/rules/${selectedRuleId}/enable`, token, json('POST', { enabled }));
      await loadRules();
      setNotice(enabled ? t('f1RuleEnabled') : t('f1RuleDisabled'));
    });
  }

  const fieldOptions = (list: { fieldId: string; name: string }[]) =>
    list.map((f) => <option key={f.fieldId} value={f.fieldId}>{f.name}</option>);
  const toggle = (list: string[], set: (v: string[]) => void, value: string, checked: boolean) =>
    set(checked ? [...list, value] : list.filter((v) => v !== value));

  return <section className="stack" aria-label={t('f1RuleManagement')}>
    <h3>{t('f1RuleManagement')}</h3>
    <p className="muted">{t('f1RuleManagementHelp')}</p>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}

    <form className="stack" onSubmit={createRule}>
      <h4>{t('f1NewRuleSteps')}</h4>
      <label>{t('f1Name')} <input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>{t('j5RuleGroup')} <input value={group} onChange={(e) => setGroup(e.target.value)} /></label>
      <label>{t('f1Trigger')} <select value={triggerType} onChange={(e) => setTriggerType(e.target.value)}>
        <option value="record.created">{t('f1TriggerCreated')}</option>
        <option value="record.updated">{t('f1TriggerUpdatedFields')}</option>
        <option value="record.deleted">{t('f1TriggerDeleted')}</option>
        <option value="workflow.transitioned">{t('f1TriggerState')}</option>
        <option value="workflow.rejected">{t('f1TriggerSentBack')}</option>
        <option value="schedule.fixed">{t('f1FixedSchedule')}</option>
        <option value="schedule.dateRelative">{t('f1FieldSchedule')}</option>
        <option value="connector.fileChanged">{t('j5TriggerFileChanged')}</option>
        <option value="connector.excelRowAdded">{t('j5TriggerExcelRowAdded')}</option>
      </select></label>
      {triggerType === 'connector.excelRowAdded' && <>
        <label>{t('j5ConnectorConnection')} <select value={watchConnectionId} onChange={(e) => setWatchConnectionId(e.target.value)} required>
          <option value=""></option>{connections.filter((c) => c.service === 'excel').map((c) => <option key={c.id} value={c.id}>{c.name} ({c.status})</option>)}
        </select></label>
        <label>{t('j5ConnectorItemId')} <input value={excelWatchItemId} onChange={(e) => setExcelWatchItemId(e.target.value)} /></label>
        <label>{t('j5ConnectorItemPath')} <input value={excelWatchItemPath} onChange={(e) => setExcelWatchItemPath(e.target.value)} /></label>
        <label>{t('j5ConnectorTable')} <input value={excelWatchTableName} onChange={(e) => setExcelWatchTableName(e.target.value)} required /></label>
        <label>{t('j5ConnectorKeyColumn')} <input value={excelWatchKeyColumn} onChange={(e) => setExcelWatchKeyColumn(e.target.value)} required /></label>
        <label>{t('f1TargetField')} <select value={excelWatchMapTargetFieldId} onChange={(e) => setExcelWatchMapTargetFieldId(e.target.value)} required>
          <option value="">{t('f1ChooseField')}</option>{fieldOptions(fields)}
        </select></label>
        <label>{t('f1ValueFrom')} <select value={excelWatchMapMode} onChange={(e) => setExcelWatchMapMode(e.target.value)}>
          <option value="source">{t('j5WatchColumnSource')}</option><option value="constant">{t('f1Constant')}</option>
        </select></label>
        {excelWatchMapMode === 'source'
          ? <label>{t('j5WatchColumnSource')} <input value={excelWatchMapSource} onChange={(e) => setExcelWatchMapSource(e.target.value)} /></label>
          : <label>{t('f1Constant')} <input value={excelWatchMapValue} onChange={(e) => setExcelWatchMapValue(e.target.value)} /></label>}
      </>}
      {triggerType === 'connector.fileChanged' && <>
        <label>{t('j5ConnectorConnection')} <select value={watchConnectionId} onChange={(e) => setWatchConnectionId(e.target.value)} required>
          <option value=""></option>{connections.filter((c) => c.service === 'onedrive' || c.service === 'sharepoint').map((c) => <option key={c.id} value={c.id}>{c.name} ({c.status})</option>)}
        </select></label>
        <label>{t('j5WatchDriveId')} <input value={watchDriveId} onChange={(e) => setWatchDriveId(e.target.value)} /></label>
        <label>{t('j5WatchFolder')} <input value={watchFolderItemId} onChange={(e) => setWatchFolderItemId(e.target.value)} /></label>
        <label className="option"><input type="checkbox" checked={watchKindAdded} onChange={(e) => setWatchKindAdded(e.target.checked)} /> {t('j5WatchKindAdded')}</label>
        <label className="option"><input type="checkbox" checked={watchKindChanged} onChange={(e) => setWatchKindChanged(e.target.checked)} /> {t('j5WatchKindChanged')}</label>
        <label>{t('f1TargetField')} <select value={watchMapTargetFieldId} onChange={(e) => setWatchMapTargetFieldId(e.target.value)} required>
          <option value="">{t('f1ChooseField')}</option>{fieldOptions(fields)}
        </select></label>
        <label>{t('f1ValueFrom')} <select value={watchMapMode} onChange={(e) => setWatchMapMode(e.target.value)}>
          <option value="source">{t('j5WatchSourceKey')}</option><option value="constant">{t('f1Constant')}</option>
        </select></label>
        {watchMapMode === 'source'
          ? <label>{t('j5WatchSourceKey')} <select value={watchMapSourceKey} onChange={(e) => setWatchMapSourceKey(e.target.value)}>
              {fileSourceKeys.map((key) => <option key={key} value={key}>{key}</option>)}
            </select></label>
          : <label>{t('f1Constant')} <input value={watchMapValue} onChange={(e) => setWatchMapValue(e.target.value)} /></label>}
      </>}
      {(triggerType === 'record.updated' || triggerType === 'schedule.dateRelative') &&
        <label>{t('f1Field')} <select value={triggerFieldId} onChange={(e) => setTriggerFieldId(e.target.value)} required>
          <option value="">{t('f1ChooseField')}</option>{fieldOptions(fields)}
        </select></label>}
      {triggerType === 'record.updated' &&
        <label>{t('f1NewValue')} <input value={triggerNewValue} onChange={(e) => setTriggerNewValue(e.target.value)} /></label>}
      {triggerType.startsWith('workflow.') &&
        <label>{t('f1TargetState')} <select value={toStateId} onChange={(e) => setToStateId(e.target.value)} required>
          <option value="">{t('f1ChooseState')}</option>
          {(workflow?.states ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select></label>}
      {triggerType === 'schedule.fixed' && <>
        <label>{t('f1Cadence')} <select value={cadence} onChange={(e) => setCadence(e.target.value)}>
          <option value="daily">{t('f1Daily')}</option><option value="weekly">{t('f1Weekly')}</option><option value="monthly">{t('f1Monthly')}</option>
        </select></label>
        {cadence === 'weekly' && <label>{t('f1Weekday')} <select value={weekday} onChange={(e) => setWeekday(e.target.value)}>
          {[1, 2, 3, 4, 5, 6, 0].map((d) => <option key={d} value={d}>{t((['f1Weekday0', 'f1Weekday1', 'f1Weekday2', 'f1Weekday3', 'f1Weekday4', 'f1Weekday5', 'f1Weekday6'] as const)[d])}</option>)}
        </select></label>}
        {cadence === 'monthly' && <label>{t('f1MonthDay')} <input type="number" min="1" max="31" value={monthDay} onChange={(e) => setMonthDay(e.target.value)} /></label>}
        <label>{t('f1MissedRuns')} <select value={missedRunPolicy} onChange={(e) => setMissedRunPolicy(e.target.value)}>
          <option value="">{t('f1SkipMissed')}</option>
          <option value="catch_up_latest">{t('f1RunLatestMissed')}</option>
        </select></label>
      </>}
      {triggerType === 'schedule.dateRelative' &&
        <label>{t('f1OffsetDays')} <input type="number" value={offsetDays} onChange={(e) => setOffsetDays(e.target.value)} /></label>}
      {(triggerType === 'schedule.fixed' || triggerType === 'schedule.dateRelative') && <>
        <label>{t('f1LocalTime')} <input type="time" value={localTime} onChange={(e) => setLocalTime(e.target.value)} /></label>
        <label>{t('f1TimeZone')} <input value={timezone} onChange={(e) => setTimezone(e.target.value)} /></label>
      </>}
      <label className="option"><input type="checkbox" checked={allowManual} onChange={(e) => setAllowManual(e.target.checked)} /> {t('f1AllowManual')}</label>

      <fieldset className="stack"><legend>{t('f1OptionalCondition')}</legend>
        <label>{t('f1Field')} <select value={condFieldId} onChange={(e) => setCondFieldId(e.target.value)}>
          <option value="">{t('f1NoCondition')}</option>{fieldOptions(fields)}
        </select></label>
        {condFieldId && <>
          <label>{t('f1Operator')} <select value={condOperator} onChange={(e) => setCondOperator(e.target.value)}>
            {operators.map((op) => <option key={op} value={op}>{t(operatorLabels[op])}</option>)}
          </select></label>
          <label>{t('viewValue')} <input value={condValue} onChange={(e) => setCondValue(e.target.value)} /></label>
        </>}
      </fieldset>

      <fieldset className="stack"><legend>{t('f1OrderedActions')}</legend>
        {actions.map((draft, index) => <div key={draft.key} className="stack">
          <label>{t('f1WorkflowAction')} {index + 1} <select value={draft.type} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, type: e.target.value as ActionType } : a))}>
            {actionTypes.map((kind) => <option key={kind} value={kind}>{t(actionLabels[kind])}</option>)}
          </select></label>
          {draft.type === 'NOTIFY' && <>
            <label>{t('f1RecipientUserField')} <select value={draft.recipientFieldId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, recipientFieldId: e.target.value } : a))}>
              <option value="">{t('f1RecipientUserIdAlternative')}</option>{fieldOptions(fields.filter((f) => f.type === 'user'))}
            </select></label>
            <label>{t('f1RecipientUserIds')} <input value={draft.recipientUserIds} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, recipientUserIds: e.target.value } : a))} /></label>
            <label>{t('f1Title')} <input value={draft.title} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, title: e.target.value } : a))} /></label>
            <label>{t('f1Body')} <input value={draft.body} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, body: e.target.value } : a))} /></label>
          </>}
          {draft.type === 'UPDATE_FIELDS' && <>
            <label>{t('f1Field')} <select value={draft.updateFieldId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, updateFieldId: e.target.value } : a))}>
              <option value="">{t('f1ChooseField')}</option>{fieldOptions(fields)}
            </select></label>
            <label>{t('f1Mode')} <select value={draft.updateMode} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, updateMode: e.target.value } : a))}>
              <option value="set">{t('f1SetValue')}</option><option value="increment">{t('f1AddNumber')}</option>
              <option value="decrement">{t('f1SubtractNumber')}</option><option value="clear">{t('f1ClearField')}</option><option value="copy">{t('f1CopyFromField')}</option>
            </select></label>
            {draft.updateMode === 'copy'
              ? <label>{t('f1SourceField')} <select value={draft.updateSourceFieldId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, updateSourceFieldId: e.target.value } : a))}>
                  <option value="">{t('f1ChooseField')}</option>{fieldOptions(fields)}
                </select></label>
              : draft.updateMode !== 'clear' && <label>{t('viewValue')} <input value={draft.updateValue} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, updateValue: e.target.value } : a))} /></label>}
          </>}
          {draft.type === 'CREATE_RECORD' && <>
            <p className="muted">{t('f1AutomationCreateRecordHelp')}</p>
            <label>{t('f1TargetApp')} <select value={draft.targetAppId} onChange={(e) => { const v = e.target.value; setActions(actions.map((a) => a.key === draft.key ? { ...a, targetAppId: v } : a)); void loadTargetFields(v); }}>
              <option value="">{t('f1ChooseAnApp')}</option>{apps.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select></label>
            <label>{t('f1TargetField')} <select value={draft.mapTargetFieldId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, mapTargetFieldId: e.target.value } : a))}>
              <option value="">{t('f1ChooseField')}</option>{fieldOptions(targetFields[draft.targetAppId] ?? [])}
            </select></label>
            <label>{t('f1ValueFrom')} <select value={draft.mapMode} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, mapMode: e.target.value } : a))}>
              <option value="source">{t('f1RecordField')}</option><option value="constant">{t('f1Constant')}</option>
            </select></label>
            {draft.mapMode === 'source'
              ? <label>{t('f1SourceField')} <select value={draft.mapSourceFieldId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, mapSourceFieldId: e.target.value } : a))}>
                  <option value="">{t('f1ChooseField')}</option>{fieldOptions(fields)}
                </select></label>
              : <label>{t('f1Constant')} <input value={draft.mapValue} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, mapValue: e.target.value } : a))} /></label>}
          </>}
          {draft.type === 'ADVANCE_WORKFLOW' &&
            <label>{t('f1WorkflowAction')} <select value={draft.workflowActionId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, workflowActionId: e.target.value } : a))}>
              <option value="">{t('f1ChooseAction')}</option>
              {(workflow?.actions ?? []).map((a) => <option key={a.id} value={a.id} disabled={!a.automationAllowed}>{a.name}{a.automationAllowed ? '' : t('f1AutomationNotAllowed')}</option>)}
            </select></label>}
          {draft.type === 'WEBHOOK' &&
            <label>{t('f1Endpoint')} <select value={draft.endpointId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, endpointId: e.target.value } : a))}>
              <option value="">{t('f1ChooseEndpoint')}</option>{endpoints.map((e) => <option key={e.id} value={e.id}>{e.name} — {e.url}</option>)}
            </select></label>}
          {draft.type.startsWith('CONNECTOR_') && <>
            <label>{t('j5ConnectorConnection')} <select value={draft.connectorConnectionId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorConnectionId: e.target.value } : a))}>
              <option value=""></option>{connections.filter((c) => c.service === (draft.type === 'CONNECTOR_TEAMS_POST' ? 'teams' : draft.type.startsWith('CONNECTOR_ONEDRIVE_') ? 'onedrive' : draft.type.startsWith('CONNECTOR_SHAREPOINT_') ? 'sharepoint' : draft.type.startsWith('CONNECTOR_EXCEL_') ? 'excel' : 'outlook')).map((c) => <option key={c.id} value={c.id}>{c.name} ({c.status})</option>)}
            </select></label>
            {draft.type === 'CONNECTOR_TEAMS_POST' && <>
              <label>{t('j5ConnectorTeam')} <input value={draft.connectorTeamId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorTeamId: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorChannel')} <input value={draft.connectorChannelId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorChannelId: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorMessage')} <input value={draft.connectorMessage} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorMessage: e.target.value } : a))} /></label>
            </>}
            {draft.type === 'CONNECTOR_OUTLOOK_EVENT' && <>
              <label>{t('j5ConnectorCalendar')} <input value={draft.connectorCalendarId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorCalendarId: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorSubject')} <input value={draft.connectorSubject} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorSubject: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorBody')} <input value={draft.connectorBody} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorBody: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorStart')} <input value={draft.connectorStart} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorStart: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorEnd')} <input value={draft.connectorEnd} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorEnd: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorDuration')} <input type="number" min="1" max="1440" value={draft.connectorDuration} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorDuration: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorTimeZone')} <input value={draft.connectorTimeZone} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorTimeZone: e.target.value } : a))} /></label>
            </>}
            {draft.type === 'CONNECTOR_OUTLOOK_MAIL' && <>
              <label>{t('j5ConnectorRecipients')} <input value={draft.connectorRecipients} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorRecipients: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorSubject')} <input value={draft.connectorSubject} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorSubject: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorBody')} <input value={draft.connectorBody} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorBody: e.target.value } : a))} /></label>
            </>}
            {draft.type === 'CONNECTOR_ONEDRIVE_UPLOAD' && <>
              <label>{t('j5ConnectorSourceField')} <select value={draft.connectorSourceFieldId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorSourceFieldId: e.target.value } : a))}>
                <option value="">{t('f1ChooseField')}</option>{fieldOptions(fields.filter((f) => f.type === 'attachment'))}
              </select></label>
              <label>{t('j5ConnectorFolderPath')} <input value={draft.connectorFolderPath} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorFolderPath: e.target.value } : a))} /></label>
            </>}
            {draft.type === 'CONNECTOR_ONEDRIVE_DOWNLOAD' && <>
              <label>{t('j5ConnectorItemId')} <input value={draft.connectorItemId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorItemId: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorItemPath')} <input value={draft.connectorItemPath} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorItemPath: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorTargetField')} <select value={draft.connectorTargetFieldId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorTargetFieldId: e.target.value } : a))}>
                <option value="">{t('f1ChooseField')}</option>{fieldOptions(fields.filter((f) => f.type === 'attachment'))}
              </select></label>
            </>}
            {draft.type === 'CONNECTOR_SHAREPOINT_UPLOAD' && <>
              <label>{t('j5ConnectorDriveId')} <input value={draft.connectorDriveId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorDriveId: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorSourceField')} <select value={draft.connectorSourceFieldId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorSourceFieldId: e.target.value } : a))}>
                <option value="">{t('f1ChooseField')}</option>{fieldOptions(fields.filter((f) => f.type === 'attachment'))}
              </select></label>
              <label>{t('j5ConnectorFolderPath')} <input value={draft.connectorFolderPath} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorFolderPath: e.target.value } : a))} /></label>
            </>}
            {draft.type === 'CONNECTOR_SHAREPOINT_DOWNLOAD' && <>
              <label>{t('j5ConnectorDriveId')} <input value={draft.connectorDriveId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorDriveId: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorItemId')} <input value={draft.connectorItemId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorItemId: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorItemPath')} <input value={draft.connectorItemPath} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorItemPath: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorTargetField')} <select value={draft.connectorTargetFieldId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorTargetFieldId: e.target.value } : a))}>
                <option value="">{t('f1ChooseField')}</option>{fieldOptions(fields.filter((f) => f.type === 'attachment'))}
              </select></label>
            </>}
            {draft.type === 'CONNECTOR_SHAREPOINT_CREATE_FOLDER' && <>
              <label>{t('j5ConnectorDriveId')} <input value={draft.connectorDriveId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorDriveId: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorParentItemId')} <input value={draft.connectorParentItemId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorParentItemId: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorFolderName')} <input value={draft.connectorFolderName} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorFolderName: e.target.value } : a))} /></label>
            </>}
            {draft.type === 'CONNECTOR_SHAREPOINT_APPEND_ITEM' && <>
              <label>{t('j5ConnectorSiteId')} <input value={draft.connectorSiteId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorSiteId: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorListId')} <input value={draft.connectorListId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorListId: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorListFieldName')} <input value={draft.connectorItemFieldName} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorItemFieldName: e.target.value } : a))} /></label>
              <label>{t('f1ValueFrom')} <select value={draft.connectorItemFieldMode} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorItemFieldMode: e.target.value } : a))}>
                <option value="source">{t('f1RecordField')}</option><option value="constant">{t('f1Constant')}</option>
              </select></label>
              {draft.connectorItemFieldMode === 'source'
                ? <label>{t('f1SourceField')} <select value={draft.connectorItemSourceFieldId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorItemSourceFieldId: e.target.value } : a))}>
                    <option value="">{t('f1ChooseField')}</option>{fieldOptions(fields)}
                  </select></label>
                : <label>{t('f1Constant')} <input value={draft.connectorItemFieldValue} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorItemFieldValue: e.target.value } : a))} /></label>}
            </>}
            {(draft.type === 'CONNECTOR_EXCEL_APPEND_ROW' || draft.type === 'CONNECTOR_EXCEL_UPDATE_ROW') && <>
              <label>{t('j5ConnectorItemId')} <input value={draft.connectorItemId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorItemId: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorItemPath')} <input value={draft.connectorItemPath} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorItemPath: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorTable')} <input value={draft.connectorTableName} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorTableName: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorKeyColumn')} <input value={draft.connectorKeyColumn} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorKeyColumn: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorExcelColumn')} <input value={draft.connectorExcelColumn} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorExcelColumn: e.target.value } : a))} /></label>
              <label>{t('f1ValueFrom')} <select value={draft.connectorExcelMode} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorExcelMode: e.target.value } : a))}>
                <option value="source">{t('f1RecordField')}</option><option value="constant">{t('f1Constant')}</option>
              </select></label>
              {draft.connectorExcelMode === 'source'
                ? <label>{t('f1SourceField')} <select value={draft.connectorExcelSourceFieldId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorExcelSourceFieldId: e.target.value } : a))}>
                    <option value="">{t('f1ChooseField')}</option>{fieldOptions(fields)}
                  </select></label>
                : <label>{t('f1Constant')} <input value={draft.connectorExcelValue} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorExcelValue: e.target.value } : a))} /></label>}
            </>}
            {draft.type === 'CONNECTOR_EXCEL_SET_CELL' && <>
              <label>{t('j5ConnectorItemId')} <input value={draft.connectorItemId} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorItemId: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorItemPath')} <input value={draft.connectorItemPath} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorItemPath: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorWorksheet')} <input value={draft.connectorWorksheet} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorWorksheet: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorCellAddress')} <input value={draft.connectorCellAddress} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorCellAddress: e.target.value } : a))} /></label>
              <label>{t('j5ConnectorCellValue')} <input value={draft.connectorCellValue} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorCellValue: e.target.value } : a))} /></label>
            </>}
            <label className="option"><input type="checkbox" checked={draft.connectorErrorEmail} onChange={(e) => setActions(actions.map((a) => a.key === draft.key ? { ...a, connectorErrorEmail: e.target.checked } : a))} /> {t('j5ConnectorErrorEmail')}</label>
          </>}
          {actions.length > 1 && <button type="button" disabled={busy} onClick={() => setActions(actions.filter((a) => a.key !== draft.key))}>{t('f1RemoveAction')}</button>}
        </div>)}
        <button type="button" disabled={busy} onClick={() => setActions([...actions, newAction(actionKey++)])}>{t('f1AddAction')}</button>
      </fieldset>
      <div className="inline"><button type="submit" className="primary" disabled={busy || !name}>{t('f1SaveRuleDraft')}</button></div>
    </form>

    <h4>{t('f1PublishRuleSteps')}</h4>
    <label>{t('f1Rule')} <select value={selectedRuleId} onChange={(e) => { setSelectedRuleId(e.target.value); const r = rules.find((x) => x.id === e.target.value); if (r?.currentVersion) setSelectedVersion(String(r.currentVersion)); }}>
      <option value="">{t('f1SelectRule')}</option>
      {rules.filter((r) => !r.archivedAt).map((r) => <option key={r.id} value={r.id}>{r.name} (v{r.currentVersion ?? '—'}, {t(r.enabled ? 'f1Enabled' : 'f1Disabled')})</option>)}
    </select></label>
    <label>{t('f1Version')} <input type="number" min="1" value={selectedVersion} onChange={(e) => setSelectedVersion(e.target.value)} /></label>
    {selectedRule && <>
      <fieldset className="stack"><legend>{t('f1PermissionGrantSummary')}</legend>
        <p>{grantSummary}</p>
        <p className="muted">{t('f1ReadableFields')}</p>
        {fields.map((f) => <label key={f.fieldId} className="option"><input type="checkbox" checked={readable.includes(f.fieldId)} onChange={(e) => toggle(readable, setReadable, f.fieldId, e.target.checked)} /> {f.name}</label>)}
        <p className="muted">{t('f1WritableFields')}</p>
        {fields.map((f) => <label key={f.fieldId} className="option"><input type="checkbox" checked={writable.includes(f.fieldId)} onChange={(e) => toggle(writable, setWritable, f.fieldId, e.target.checked)} /> {f.name}</label>)}
        <p className="muted">{t('f1LinkedCreateApps')}</p>
        {apps.filter((a) => a.id !== app.id).map((a) => <label key={a.id} className="option"><input type="checkbox" checked={grantTargets.includes(a.id)} onChange={(e) => toggle(grantTargets, setGrantTargets, a.id, e.target.checked)} /> {a.name}</label>)}
        <p className="muted">{t('f1AllowedOperations')}</p>
        {actionTypes.map((kind) => <label key={kind} className="option"><input type="checkbox" checked={grantOps.includes(kind)} onChange={(e) => toggle(grantOps, setGrantOps, kind, e.target.checked)} /> {t(actionLabels[kind])}</label>)}
        <div className="inline"><button type="button" className="primary" disabled={busy} onClick={approveGrant}>{t('f1ApproveGrant')}</button></div>
      </fieldset>
      <div className="inline">
        <button type="button" disabled={busy} onClick={doPreflight}>{t('f1RunPreflight')}</button>
        <button type="button" disabled={busy} onClick={doPublish}>{t('f1PublishVersion')}</button>
        <button type="button" disabled={busy} onClick={() => doEnable(!selectedRule.enabled)}>{selectedRule.enabled ? t('f1DisableRule') : t('f1EnableRule')}</button>
      </div>
      {preflight && <div>
        <p>{preflight.publishable ? t('f1Publishable') : t('f1NotPublishable')}</p>
        <ul>{preflight.findings.map((f, i) => <li key={i}>{f.severity}: {f.code}{f.message ? ' — ' + f.message : ''}</li>)}</ul>
      </div>}
      <div className="inline">
        <label>{t('f1DryRunRecord')} <input value={dryRunRecordId} onChange={(e) => setDryRunRecordId(e.target.value)} /></label>
        <button type="button" disabled={busy || !dryRunRecordId.trim()} onClick={doDryRun}>{t('f1DryRun')}</button>
      </div>
      {dryRunResult !== undefined && <details open><summary>{t('f1DryRunResult')}</summary><pre>{JSON.stringify(dryRunResult, null, 2)}</pre></details>}
      <p className="muted">{t('f1RunHistoryHelp')}</p>
    </>}
  </section>;
}
