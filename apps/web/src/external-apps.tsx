import { useEffect, useState } from 'react';
import { api, json, message, type Session } from './api';
import { useLanguage } from './i18n';

// X-W5 (batch 3-D): external application administration + live record
// browser (Directory tab). External records are read and written
// THROUGH to the external system on every operation; nothing is
// copied into SuzuBase. Contract: apps/api/src/external-apps.ts.
// Caveats: W1 rides the records list response; W2 must be acknowledged
// to create a connection (and to enable private-network access); W3
// is shown for applications without conflict detection.
const CAVEAT_W2 = {
  ja: 'この接続で使う外部アカウントがアクセスできるデータは、この接続を使うすべての利用者が（SuzuBase のアプリ権限の範囲内で）参照・更新できる場合があります。外部側では最小限の権限のアカウントを使用してください。行単位の権限は SuzuBase では制御できません。',
  zh: '使用本连接的外部账号所能访问的数据，可能被所有使用本连接的用户（在 SuzuBase 应用权限范围内）查看或更新。请在外部一侧使用最小权限账号。行级权限无法在 SuzuBase 一侧控制。',
};
const CAVEAT_W3 = {
  ja: 'この接続では、他の利用者が外部側で加えた変更との競合を検出できません。保存時に外部側の新しい内容で上書きされる場合があります。',
  zh: '本连接无法检测与他人在外部一侧所做修改的冲突。保存时可能覆盖外部一侧的较新内容。',
};

interface ConnectionView {
  id: string;
  name: string;
  kind: 'rest' | 'relational_db';
  config: Record<string, unknown>;
  credentialSet: boolean;
  enabled: boolean;
  allowPrivateNetwork: boolean;
  tlsWarning: boolean;
  createdAt: string;
  updatedAt: string;
}

interface ExternalAppFieldView {
  fieldId: string;
  code: string;
  externalName: string;
  externalType: string;
  writable: boolean;
  isPrimaryKey: boolean;
}

interface ExternalAppView {
  appId: string;
  code: string;
  name: string;
  connectionId: string;
  entity: Record<string, unknown>;
  primaryKeyExternal: string;
  conflictDetection: unknown;
  conflictUndetectable: boolean;
  validated: boolean;
  definitionVersion: number;
  fields: ExternalAppFieldView[];
}

interface RecordsPage {
  items: { id: string; data: Record<string, string | null>; conflictToken: string | null; rowError: { fieldCode: string; message: string } | null }[];
  next: string | null;
  caveat: { ja: string; zh: string };
}

export function ExternalAppsPanel({ session }: { session: Session }) {
  const { t, language } = useLanguage();
  const { token } = session;
  const [connections, setConnections] = useState<ConnectionView[]>([]);
  const [apps, setApps] = useState<ExternalAppView[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [kind, setKind] = useState<'rest' | 'relational_db'>('rest');
  const [privateNetwork, setPrivateNetwork] = useState(false);
  const [selectedApp, setSelectedApp] = useState('');
  const [page, setPage] = useState<RecordsPage | null>(null);
  const [recordError, setRecordError] = useState('');
  const [recordKey, setRecordKey] = useState('');
  const [recordData, setRecordData] = useState('{}');

  async function refresh() {
    try {
      const [connectionView, appView] = await Promise.all([
        api<{ connections: ConnectionView[] }>('/tenant/external-connections', token),
        api<{ apps: ExternalAppView[] }>('/tenant/external-apps', token),
      ]);
      setConnections(connectionView.connections);
      setApps(appView.apps);
    } catch (cause) { setError(message(cause)); }
  }

  useEffect(() => { void refresh(); }, [token]);

  async function createConnection(data: FormData) {
    setError(''); setNotice('');
    try {
      // XW5-P3-3: optional per-connection timeout (§3.1); an empty
      // field keeps the factory default of 10,000 ms.
      const timeoutRaw = String(data.get('timeoutMs') ?? '').trim();
      const timeoutMs = timeoutRaw ? Number(timeoutRaw) : undefined;
      const config = kind === 'rest'
        ? {
            ...(timeoutMs !== undefined && { timeoutMs }),
            baseUrl: String(data.get('baseUrl') ?? ''),
            authType: String(data.get('authType') ?? 'none'),
            ...(String(data.get('authHeaderName') ?? '') && { authHeaderName: String(data.get('authHeaderName')) }),
          }
        : {
            ...(timeoutMs !== undefined && { timeoutMs }),
            engine: String(data.get('engine') ?? 'postgresql'),
            host: String(data.get('host') ?? ''),
            port: Number(data.get('port') ?? 5432),
            database: String(data.get('database') ?? ''),
            authUser: String(data.get('authUser') ?? ''),
            tlsMode: String(data.get('tlsMode') ?? 'require'),
          };
      await api('/tenant/external-connections', token, json('POST', {
        name: String(data.get('name') ?? ''), kind, config,
        credential: String(data.get('credential') ?? '') || undefined,
        allowPrivateNetwork: kind === 'relational_db' && privateNetwork,
        caveatAcknowledged: true,
      }));
      setNotice(t('xw5Saved'));
      await refresh();
    } catch (cause) { setError(message(cause)); }
  }

  async function testConnection(connection: ConnectionView) {
    setError(''); setNotice('');
    try {
      const result = await api<{ ok: boolean; category: string | null; ddlWarning: boolean }>(
        '/tenant/external-connections/' + connection.id + '/test', token, json('POST', {}));
      setNotice(result.ok
        ? t('xw5TestOk') + (result.ddlWarning ? ' — ' + t('xw5DdlWarning') : '')
        : t('xw5TestFailed') + (result.category ? ': ' + result.category : ''));
      await refresh();
    } catch (cause) { setError(message(cause)); }
  }

  async function setEnabled(connection: ConnectionView, enabled: boolean) {
    setError('');
    try {
      await api('/tenant/external-connections/' + connection.id, token, json('PUT', { enabled }));
      await refresh();
    } catch (cause) { setError(message(cause)); }
  }

  async function createApp(data: FormData) {
    setError(''); setNotice('');
    try {
      let fields: unknown;
      try { fields = JSON.parse(String(data.get('fields') ?? '[]')); }
      catch { setError(t('xw5FieldsJson')); return; }
      const connection = connections.find((item) => item.id === String(data.get('connectionId') ?? ''));
      if (!connection) { setError(t('xw5ConnectionRequired')); return; }
      const entity = connection.kind === 'rest'
        ? {
            kind: 'rest',
            resourcePath: String(data.get('resourcePath') ?? ''),
            operations: {
              list: String(data.get('opList') ?? ''),
              get: String(data.get('opGet') ?? '') || undefined,
              create: String(data.get('opCreate') ?? '') || undefined,
              update: String(data.get('opUpdate') ?? '') || undefined,
              delete: String(data.get('opDelete') ?? '') || undefined,
            },
            listShape: String(data.get('listShape') ?? 'array'),
            paging: { type: String(data.get('pagingType') ?? 'none') },
          }
        : { kind: 'relational_db', table: String(data.get('table') ?? ''), readOnly: data.get('readOnly') === 'on' };
      await api('/tenant/external-apps', token, json('POST', {
        connectionId: connection.id,
        code: String(data.get('code') ?? ''),
        name: String(data.get('name') ?? ''),
        entity,
        primaryKeyExternal: String(data.get('primaryKey') ?? ''),
        fields,
      }));
      setNotice(t('xw5Saved'));
      await refresh();
    } catch (cause) { setError(message(cause)); }
  }

  async function verifyApp(app: ExternalAppView) {
    setError(''); setNotice('');
    try {
      const result = await api<{ validated: boolean; message: string | null }>(
        '/tenant/external-apps/' + app.appId + '/verify', token, json('POST', {}));
      setNotice(result.validated ? t('xw5Verified') : t('xw5VerifyFailed') + (result.message ? ': ' + result.message : ''));
      await refresh();
    } catch (cause) { setError(message(cause)); }
  }

  const selected = apps.find((app) => app.appId === selectedApp);

  async function loadRecords(appId: string) {
    setRecordError(''); setPage(null);
    try {
      setPage(await api<RecordsPage>('/tenant/external-apps/' + appId + '/records?limit=20', token));
    } catch (cause) { setRecordError(message(cause)); }
  }

  async function writeRecord(method: 'POST' | 'PUT' | 'DELETE') {
    if (!selected) return;
    setRecordError('');
    try {
      const byCode = new Map(selected.fields.map((field) => [field.code, field.fieldId]));
      let data: Record<string, string | null> = {};
      if (method !== 'DELETE') {
        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(recordData) as Record<string, unknown>; }
        catch { setRecordError(t('xw5FieldsJson')); return; }
        for (const [code, value] of Object.entries(parsed)) {
          const fieldId = byCode.get(code);
          if (!fieldId) { setRecordError(t('xw5FieldsJson')); return; }
          data[fieldId] = value === null ? null : String(value);
        }
      }
      const path = method === 'POST'
        ? '/tenant/external-apps/' + selected.appId + '/records'
        : '/tenant/external-apps/' + selected.appId + '/records/' + encodeURIComponent(recordKey);
      await api(path, token, json(method, method === 'DELETE' ? undefined : { data }));
      await loadRecords(selected.appId);
    } catch (cause) { setRecordError(message(cause)); }
  }

  const codeOf = (app: ExternalAppView | undefined, fieldId: string) =>
    app?.fields.find((field) => field.fieldId === fieldId)?.code ?? fieldId;

  return <section className="stack">
    <h2>{t('xw5TabExternalApps')}</h2>
    <p className="muted">{t('xw5Intro')}</p>
    {notice && <p role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}

    <h3>{t('xw5Connections')}</h3>
    <form className="stack" onSubmit={(event) => { event.preventDefault(); void createConnection(new FormData(event.currentTarget)); }}>
      <label>{t('xw5Name')} <input name="name" required /></label>
      <label>{t('xw5Kind')} <select value={kind} onChange={(event) => setKind(event.target.value as 'rest' | 'relational_db')}>
        <option value="rest">REST / JSON</option>
        <option value="relational_db">{t('xw5RelationalDb')}</option>
      </select></label>
      {kind === 'rest' ? <>
        <label>{t('xw5BaseUrl')} <input name="baseUrl" required placeholder="https://example.com/api" /></label>
        <label>{t('xw5AuthScheme')} <select name="authType">
          <option value="none">none</option><option value="bearer">bearer</option>
          <option value="api_key_header">api_key_header</option><option value="basic">basic</option>
        </select></label>
        <label>{t('xw5AuthHeader')} <input name="authHeaderName" placeholder="X-API-Key" /></label>
      </> : <>
        <label>{t('xw5Engine')} <select name="engine"><option value="postgresql">PostgreSQL</option><option value="mysql">MySQL</option></select></label>
        <label>{t('xw5Host')} <input name="host" required /></label>
        <label>{t('xw5Port')} <input name="port" type="number" defaultValue={5432} /></label>
        <label>{t('xw5Database')} <input name="database" required /></label>
        <label>{t('xw5AuthUser')} <input name="authUser" required /></label>
        <label>{t('xw5TlsMode')} <select name="tlsMode"><option value="require">require</option><option value="disable">disable</option></select></label>
        <label><input type="checkbox" checked={privateNetwork} onChange={(event) => setPrivateNetwork(event.target.checked)} /> {t('xw5PrivateNetwork')}</label>
      </>}
      <label>{t('xw5TimeoutMs')} <input name="timeoutMs" type="number" min={1000} max={60000} step={1000} placeholder="10000" /></label>
      <p className="muted">{language === 'zh' ? CAVEAT_W2.zh : CAVEAT_W2.ja}</p>
      <label>{t('xw5Credential')} <input name="credential" type="password" autoComplete="new-password" /></label>
      <button>{t('xw5CreateConnection')}</button>
    </form>
    {connections.map((connection) => <div className="panel" key={connection.id}>
      <strong>{connection.name}</strong> <span className="muted">{connection.kind}</span>
      <span className="muted"> {connection.enabled ? t('xw5Enabled') : t('xw5Disabled')}
        {connection.allowPrivateNetwork ? ' · ' + t('xw5PrivateNetworkOn') : ''}
        {connection.tlsWarning ? ' · TLS ' + t('xw5TlsWarning') : ''}</span>
      <div className="inline">
        <button onClick={() => void testConnection(connection)}>{t('xw5Test')}</button>
        <button onClick={() => void setEnabled(connection, !connection.enabled)}>
          {connection.enabled ? t('xw5Disable') : t('xw5Enable')}</button>
      </div>
    </div>)}

    <h3>{t('xw5Apps')}</h3>
    <form className="stack" onSubmit={(event) => { event.preventDefault(); void createApp(new FormData(event.currentTarget)); }}>
      <label>{t('xw5Name')} <input name="name" required /></label>
      <label>{t('xw5AppCode')} <input name="code" required placeholder="stub-items" /></label>
      <label>{t('xw5Connection')} <select name="connectionId" required>
        {connections.map((connection) => <option key={connection.id} value={connection.id}>{connection.name}</option>)}
      </select></label>
      <label>{t('xw5Table')} <input name="table" placeholder="customers" /></label>
      <label>{t('xw5ReadOnly')} <input type="checkbox" name="readOnly" /></label>
      <label>{t('xw5ResourcePath')} <input name="resourcePath" placeholder="items" /></label>
      <label>{t('xw5OpList')} <input name="opList" placeholder="items" /></label>
      <label>{t('xw5OpGet')} <input name="opGet" placeholder="items/{key}" /></label>
      <label>{t('xw5OpCreate')} <input name="opCreate" placeholder="items" /></label>
      <label>{t('xw5OpUpdate')} <input name="opUpdate" placeholder="items/{key}" /></label>
      <label>{t('xw5OpDelete')} <input name="opDelete" placeholder="items/{key}" /></label>
      <label>{t('xw5ListShape')} <select name="listShape">
        <option value="array">array</option><option value="items">items</option>
      </select></label>
      <label>{t('xw5Paging')} <select name="pagingType">
        <option value="none">none</option><option value="offset_limit">offset_limit</option><option value="cursor">cursor</option>
      </select></label>
      <label>{t('xw5PrimaryKey')} <input name="primaryKey" required placeholder="code" /></label>
      <label>{t('xw5Fields')} <textarea name="fields" rows={6} defaultValue={'[{"externalName":"code","code":"code","name":"Code","type":"text","required":true},{"externalName":"label","code":"label","name":"Label","type":"text"}]'} /></label>
      <button>{t('xw5CreateApp')}</button>
    </form>
    {apps.map((app) => <div className="panel" key={app.appId}>
      <strong>{app.name}</strong> <span className="muted">{app.code}</span>
      <span className="muted"> {app.validated ? t('xw5Verified') : t('xw5NotVerified')}</span>
      {app.entity?.readOnly === true && <span className="muted"> · {t('xw5ReadOnly')}</span>}
      {app.conflictUndetectable && <p className="muted">{language === 'zh' ? CAVEAT_W3.zh : CAVEAT_W3.ja}</p>}
      <div className="inline">
        <button onClick={() => void verifyApp(app)}>{t('xw5Verify')}</button>
        <button onClick={() => { setSelectedApp(app.appId); void loadRecords(app.appId); }}>{t('xw5BrowseRecords')}</button>
      </div>
    </div>)}

    {selected && <div className="stack">
      <h3>{t('xw5Records')}</h3>
      {page && <p className="muted">{language === 'zh' ? page.caveat.zh : page.caveat.ja}</p>}
      {recordError && <p className="error" role="alert">{recordError}</p>}
      {page && <table><thead><tr><th>{t('xw5Key')}</th><th>{t('xw5Data')}</th></tr></thead>
        <tbody>{page.items.map((item) => <tr key={item.id}>
          <td>{item.id}</td>
          <td>{Object.entries(item.data).map(([fieldId, value]) => codeOf(selected, fieldId) + '=' + (value ?? '')).join(', ')}
            {item.rowError ? ' [' + item.rowError.fieldCode + ': ' + item.rowError.message + ']' : ''}</td>
        </tr>)}</tbody></table>}
      <label>{t('xw5Key')} <input value={recordKey} onChange={(event) => setRecordKey(event.target.value)} /></label>
      <label>{t('xw5Data')} <textarea rows={4} value={recordData} onChange={(event) => setRecordData(event.target.value)} /></label>
      <div className="inline">
        <button onClick={() => void writeRecord('POST')}>{t('xw5CreateRecord')}</button>
        <button onClick={() => void writeRecord('PUT')}>{t('xw5UpdateRecord')}</button>
        <button onClick={() => void writeRecord('DELETE')}>{t('xw5DeleteRecord')}</button>
      </div>
    </div>}
  </section>;
}
