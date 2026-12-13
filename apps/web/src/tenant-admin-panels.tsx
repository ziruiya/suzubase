import { oauthScopeLabels, useLanguage } from './i18n';
import { useEffect, useState, type FormEvent } from 'react';
import { formatMemberTimestamp, api, ApiError, download, json, message, type Session } from './api';

// R6B tenant-level panels for the Directory screen: app groups (M6), API
// token overview (T6), login history + audit log (T5), permission
// overview (M7). All endpoints are tenant-admin only on the server.

type PanelProps = { session: Session };

function useLoad<T>(path: string, token: string, deps: unknown[] = []) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    void api<T>(path, token, { signal: abort.signal }).then(setData)
      .catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    return () => abort.abort();
  }, [path, token, tick, ...deps]);
  return { data, error, reload: () => setTick((value) => value + 1) };
}

export function AppGroupsPanel({ session }: PanelProps) {
  const { t } = useLanguage();
  const { token } = session;
  const { data, error, reload } = useLoad<{ groups: { id: string; name: string }[]; apps: { id: string; name: string; groupId: string | null }[] }>(
    '/tenant/app-groups', token);
  const [notice, setNotice] = useState('');
  async function act(operation: () => Promise<unknown>) {
    setNotice('');
    try { await operation(); reload(); setNotice(t('f1Saved')); } catch (error) { setNotice(message(error)); }
  }
  return <div className="stack">
    <p className="muted">{t('f1AppGroupsHelp')}</p>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <form className="inline" onSubmit={(event) => {
      event.preventDefault();
      const form = event.currentTarget;
      void act(async () => {
        await api('/tenant/app-groups', token, json('POST', { name: new FormData(form).get('name') }));
        form.reset();
      });
    }}>
      <label>{t('f1NewAppGroup')} <input name="name" required maxLength={120} /></label><button>{t('f1CreateGroup')}</button>
    </form>
    {data?.groups.map((group) => <details className="panel" key={group.id}><summary>{group.name}</summary>
      <div className="stack">
        <form className="inline" onSubmit={(event) => {
          event.preventDefault();
          void act(() => api('/tenant/app-groups/' + group.id, token, json('PATCH', { name: new FormData(event.currentTarget).get('name') })));
        }}>
          <label>{t('f1Name')} <input name="name" required defaultValue={group.name} /></label><button>{t('f1Rename')}</button>
        </form>
        <ul className="plain">{data.apps.filter(({ groupId }) => groupId === group.id)
          .map((app) => <li key={app.id}>{app.name}</li>)}</ul>
        <button onClick={() => {
          if (window.confirm(t('f1ConfirmDeleteAppGroup', { name: group.name }))) {
            void act(() => api('/tenant/app-groups/' + group.id, token, { method: 'DELETE' }));
          }
        }}>{t('f1DeleteGroup')}</button>
      </div>
    </details>)}
    <fieldset className="stack"><legend>{t('f1AssignApps')}</legend>
      {data?.apps.map((app) => <label key={app.id} className="inline">{app.name} <select value={app.groupId ?? ''}
        onChange={(event) => void act(() => api('/tenant/app-groups/apps/' + app.id, token,
          json('PUT', { groupId: event.target.value || null })))}>
        <option value="">{t('f1Ungrouped')}</option>
        {data.groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
      </select></label>)}
    </fieldset>
  </div>;
}

type TokenRow = {
  id: string; appId: string; appName: string; issuerName: string; label: string;
  actions: string[]; createdAt: string; revokedAt: string | null;
};

export function TokensPanel({ session }: PanelProps) {
  const { t } = useLanguage();
  const { token } = session;
  const { data, error, reload } = useLoad<{ tokens: TokenRow[] }>('/tenant/tokens', token);
  const [notice, setNotice] = useState('');
  const active = data?.tokens.filter(({ revokedAt }) => !revokedAt).length ?? 0;
  return <div className="stack">
    <p className="muted">{t('f1TenantTokensHelp')}</p>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <div className="inline"><span>{t('f1ActiveTokensCount', { count: active })}</span>
      <button className="danger" disabled={!active} onClick={() => {
        if (window.confirm(t('f1ConfirmRevokeAllTokens'))) {
          void api<{ revoked: number }>('/tenant/tokens/revoke-all', token, json('POST'))
            .then(({ revoked }) => { setNotice(t('f1TokensRevokedCount', { count: revoked })); reload(); })
            .catch((error) => setNotice(message(error)));
        }
      }}>{t('f1RevokeAllTokens')}</button></div>
    <ul className="plain stack">{data?.tokens.map((row) => <li key={row.id}>
      <strong>{row.label || t('f1NoLabel')}</strong> · {row.appName} · {t('f1IssuedBy', { name: row.issuerName })} · {row.actions.join(', ')}
      <span className="muted"> · {formatMemberTimestamp(row.createdAt, session.profile)}{row.revokedAt ? t('f1RevokedAt', { date: formatMemberTimestamp(row.revokedAt, session.profile) }) : t('f1TokenActive')}</span>
    </li>)}</ul>
  </div>;
}

type LoginRow = {
  id: string; loginName: string; userName: string | null; success: boolean;
  ip: string | null; userAgent: string | null; createdAt: string;
};

export function LoginHistoryPanel({ session }: PanelProps) {
  const { t } = useLanguage();
  const { token } = session;
  const [filter, setFilter] = useState('');
  const [after, setAfter] = useState<string>();
  const path = '/tenant/login-events?' + new URLSearchParams({
    ...(filter ? { success: filter } : {}), ...(after ? { after } : {}),
  });
  const { data, error } = useLoad<{ items: LoginRow[]; next: string | null }>(path, token, [filter, after]);
  return <div className="stack">
    <p className="muted">{t('f1SignInHistoryHelp')}</p>
    <label>{t('f1Result')} <select value={filter} onChange={(event) => { setFilter(event.target.value); setAfter(undefined); }}>
      <option value="">{t('f1All')}</option><option value="true">{t('f1Success')}</option><option value="false">{t('f1Failure')}</option>
    </select></label>
    {error && <p role="alert">{error}</p>}
    <ul className="plain stack">{data?.items.map((row) => <li key={row.id}>
      {formatMemberTimestamp(row.createdAt, session.profile)} · {row.userName ?? row.loginName} · {t(row.success ? 'f1Success' : 'f1Failure')}
      <span className="muted"> · {row.ip ?? ''}</span>
    </li>)}</ul>
    {after && <button onClick={() => setAfter(undefined)}>{t('f1FirstPage')}</button>}
    {data?.next && <button onClick={() => setAfter(data.next!)}>{t('f1NextPage')}</button>}
  </div>;
}

type AuditRow = {
  id: string; actorName?: string; actorId: string; action: string;
  targetType: string | null; targetId: string | null; detail: Record<string, unknown>; createdAt: string;
};

export function AuditLogPanel({ session }: PanelProps) {
  const { t } = useLanguage();
  const { token } = session;
  const [action, setAction] = useState('');
  const [after, setAfter] = useState<string>();
  const query = new URLSearchParams({ ...(action ? { action } : {}), ...(after ? { after } : {}) });
  const { data, error } = useLoad<{ items: AuditRow[]; next: string | null }>('/tenant/audit-events?' + query, token, [action, after]);
  return <div className="stack">
    <p className="muted">{t('f1AuditLogHelp')}</p>
    <div className="inline">
      <form className="inline" onSubmit={(event) => {
        event.preventDefault();
        setAfter(undefined);
        setAction(String(new FormData(event.currentTarget).get('action') ?? ''));
      }}>
        <label>{t('f1WorkflowAction')} <input name="action" placeholder={t('f1AuditActionPlaceholder')} /></label><button>{t('viewFilters')}</button>
      </form>
      <button onClick={() => void download('/tenant/audit-events/export' + (action ? '?action=' + encodeURIComponent(action) : ''),
        token, 'audit-log.csv').catch((error) => setAction(message(error)))}>{t('f1ExportCsv')}</button>
    </div>
    {error && <p role="alert">{error}</p>}
    <ul className="plain stack">{data?.items.map((row) => <li key={row.id}>
      {formatMemberTimestamp(row.createdAt, session.profile)} · {row.actorName ?? row.actorId} · <code>{row.action}</code>
      {row.targetType && <span className="muted"> · {row.targetType} {row.targetId}</span>}
    </li>)}</ul>
    {after && <button onClick={() => setAfter(undefined)}>{t('f1FirstPage')}</button>}
    {data?.next && <button onClick={() => setAfter(data.next!)}>{t('f1NextPage')}</button>}
  </div>;
}

type Overview = {
  subjects: {
    userId: string; userName: string; disabled: boolean;
    apps: {
      appId: string; appName: string; groupId: string | null;
      effective: Record<string, unknown> | null;
      configured: { app: unknown[]; record: unknown[]; field: unknown[] };
    }[];
  }[];
};

export function PermissionOverviewPanel({ session, members, organizations }: PanelProps & {
  members: { id: string; label: string }[]; organizations: { id: string; name: string }[];
}) {
  const { t } = useLanguage();
  const { token } = session;
  const [subject, setSubject] = useState('');
  const [overview, setOverview] = useState<Overview>();
  const [error, setError] = useState('');
  async function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    const [kind, id] = subject.split(':');
    if (!id) { setError(t('f1ChooseUserOrOrg')); return; }
    try {
      setOverview(await api<Overview>('/tenant/permission-overview?' + new URLSearchParams({ [kind!]: id }), token));
    } catch (error) {
      setError(message(error));
    }
  }
  return <div className="stack">
    <p className="muted">{t('f1EffectiveAccessHelp')}</p>
    <form className="inline" onSubmit={(event) => void lookup(event)}>
      <label>{t('f1PermissionSubject')} <select value={subject} onChange={(event) => setSubject(event.target.value)} required>
        <option value="">{t('f1Select')}</option>
        <optgroup label={t('f1User')}>{members.map((member) => <option key={member.id} value={'userId:' + member.id}>{member.label}</option>)}</optgroup>
        <optgroup label={t('f1Organization')}>{organizations.map((org) => <option key={org.id} value={'organizationId:' + org.id}>{org.name}</option>)}</optgroup>
      </select></label>
      <button>{t('f1LookUp')}</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {overview?.subjects.map((subjectResult) => <div className="stack" key={subjectResult.userId}>
      <h3>{subjectResult.userName}{subjectResult.disabled ? t('f1DisabledBadge') : ''}</h3>
      {subjectResult.apps.map((app) => <details className="panel" key={app.appId}><summary>{app.appName}</summary>
        {app.effective ? <p>{t('f1EffectiveAccessSummary', {
          create: app.effective.canCreate ? '✓' : '—',
          edit: app.effective.canEdit ? '✓' : '—',
          del: app.effective.canDelete ? '✓' : '—',
          manage: app.effective.canManage ? '✓' : '—',
          scope: String(app.effective.recordViewScope),
          visible: String(app.effective.fieldsVisible),
          total: String(app.effective.fieldsTotal),
        })}</p>
          : <p>{t('f1EffectiveNoAccess')}</p>}
        <p className="muted">{t('f1ConfiguredRulesSummary', {
          appCount: app.configured.app.length,
          recordCount: app.configured.record.length,
          fieldCount: app.configured.field.length,
        })}</p>
      </details>)}
    </div>)}
  </div>;
}

// SGA-CODE-02: rulesDigest, same normalization口径 as the server
// (apps/api/src/ip-policy.ts rulesDigest): normalize each CIDR, sort the
// normalized strings, join with '\n', SHA-256 hex. The server recomputes
// and strictly compares; a mismatch is a 409, so this only needs to be a
// faithful reimplementation, never a trusted value.
function normalizeCidrForDigest(raw: string): string | null {
  const parts = raw.trim().split('/');
  if (parts.length > 2 || !parts[0]) return null;
  const ip = parts[0];
  const v6 = ip.includes(':');
  let value: bigint; let bits: bigint; let maxPrefix: number;
  if (!v6) {
    const octets = ip.split('.');
    if (octets.length !== 4 || octets.some((o) => !/^\d{1,3}$/.test(o) || Number(o) > 255)) return null;
    value = octets.reduce((acc, o) => (acc << 8n) | BigInt(Number(o)), 0n);
    bits = 32n; maxPrefix = 32;
  } else {
    // Expand :: and an optional trailing IPv4 tail.
    const halves = ip.split('::');
    if (halves.length > 2) return null;
    const side = (text: string, allowV4: boolean): number[] | null => {
      if (text === '') return [];
      const out: number[] = [];
      const segs = text.split(':');
      for (let i = 0; i < segs.length; i += 1) {
        const seg = segs[i]!;
        if (seg.includes('.')) {
          if (!allowV4 || i !== segs.length - 1) return null;
          const octets = seg.split('.');
          if (octets.length !== 4 || octets.some((o) => !/^\d{1,3}$/.test(o) || Number(o) > 255)) return null;
          const v = octets.reduce((acc, o) => (acc << 8) | Number(o), 0);
          out.push(Math.floor(v / 65536), v % 65536);
        } else {
          if (!/^[0-9a-fA-F]{1,4}$/.test(seg)) return null;
          out.push(parseInt(seg, 16));
        }
      }
      return out;
    };
    let groups: number[];
    if (halves.length === 2) {
      const left = side(halves[0]!, false); const right = side(halves[1]!, true);
      if (!left || !right || left.length + right.length > 7) return null;
      groups = [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
    } else {
      const all = side(ip, true);
      if (!all || all.length !== 8) return null;
      groups = all;
    }
    value = groups.reduce((acc, g) => (acc << 16n) | BigInt(g), 0n);
    // IPv4-mapped: ::ffff:a.b.c.d behaves as the IPv4 form (server口径).
    if ((value >> 32n) === 0xffffn && (value >> 48n) === 0n) {
      value &= 0xffffffffn; bits = 32n; maxPrefix = 32;
      let prefix = 32;
      if (parts.length === 2) {
        if (!/^\d+$/.test(parts[1]!)) return null;
        const v6Prefix = Number(parts[1]);
        if (v6Prefix < 96 || v6Prefix > 128) return null;
        prefix = v6Prefix - 96;
      }
      const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(32 - prefix);
      const network = value & mask;
      const text = [24, 16, 8, 0].map((s) => String(Number((network >> BigInt(s)) & 0xffn))).join('.');
      return `${text}/${prefix}`;
    }
    bits = 128n; maxPrefix = 128;
  }
  let prefix = maxPrefix;
  if (parts.length === 2) {
    if (!/^\d+$/.test(parts[1]!)) return null;
    prefix = Number(parts[1]);
    if (prefix > maxPrefix) return null;
  }
  const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << (bits - BigInt(prefix));
  const network = value & mask;
  if (bits === 32n) {
    const text = [24, 16, 8, 0].map((s) => String(Number((network >> BigInt(s)) & 0xffn))).join('.');
    return `${text}/${prefix}`;
  }
  const groups: number[] = [];
  for (let i = 7; i >= 0; i -= 1) groups.push(Number((network >> BigInt(i * 16)) & 0xffffn));
  let bestStart = -1; let bestLength = 0;
  for (let i = 0; i < 8;) {
    if (groups[i] !== 0) { i += 1; continue; }
    let k = i; while (k < 8 && groups[k] === 0) k += 1;
    if (k - i > bestLength) { bestLength = k - i; bestStart = i; }
    i = k;
  }
  const hex = groups.map((g) => g.toString(16));
  const text = bestLength < 2 ? hex.join(':')
    : `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLength).join(':')}`;
  return `${text}/${prefix}`;
}

async function rulesDigestForPanel(cidrs: string[]): Promise<string> {
  const normalized = cidrs.map((cidr) => normalizeCidrForDigest(cidr)).filter((c): c is string => Boolean(c));
  normalized.sort();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized.join('\n')));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

type IpPolicyData = {
  enabled: boolean; version: number;
  rules: { cidr: string; note: string | null }[]; currentIp: string;
};

// R7 sub-gate A (T4): tenant IP restriction panel. The server normalizes
// and re-validates every CIDR; the local check only gives fast feedback.
// Saving a list that does not cover the caller's current IP returns a
// 409 (ip_policy_lockout_risk): the admin must explicitly confirm the
// lockout risk, and the retry carries acknowledgeLockoutRisk.
export function IpPolicyPanel({ session }: PanelProps) {
  const { t } = useLanguage();
  const { token } = session;
  const { data, error, reload } = useLoad<IpPolicyData>('/tenant/ip-policy', token);
  const [enabled, setEnabled] = useState(false);
  const [rules, setRules] = useState<{ cidr: string; note: string }[]>([]);
  const [notice, setNotice] = useState('');
  const [problem, setProblem] = useState('');
  useEffect(() => {
    if (data) {
      setEnabled(data.enabled);
      setRules(data.rules.map((rule) => ({ cidr: rule.cidr, note: rule.note ?? '' })));
    }
  }, [data]);
  const cidrHint = (value: string) => {
    const [ip, prefix, extra] = value.split('/');
    if (extra !== undefined || !ip) return t('f1IpCidrFormatHint');
    const v6 = ip.includes(':');
    if (!v6 && !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return t('f1IpV4FormatError');
    if (v6 && !/^[0-9a-fA-F:]+$/.test(ip)) return t('f1IpV6FormatError');
    if (prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) > (v6 ? 128 : 32))) {
      return t('f1IpPrefixRangeError', { max: v6 ? 128 : 32 });
    }
    return '';
  };
  async function save(acknowledgeLockoutRisk = false) {
    if (!data) return;
    setNotice(''); setProblem('');
    for (const rule of rules) {
      const hint = cidrHint(rule.cidr.trim());
      if (hint) { setProblem(`${rule.cidr}: ${hint}`); return; }
    }
    try {
      // SGA-CODE-02: the digest is computed from the exact rule set being
      // submitted, at submit time. If the admin edits rules after the
      // lockout confirmation dialog, the retry recomputes the digest for
      // the edited set and the server's own recomputation + the lockout
      // check decide again (a stale confirmation cannot slip through:
      // any digest mismatch is a 409 on the server).
      const submittedRules = rules.map((rule) => ({ cidr: rule.cidr.trim(), note: rule.note.trim() || null }));
      const rulesDigest = await rulesDigestForPanel(submittedRules.map((rule) => rule.cidr));
      const saved = await api<IpPolicyData>('/tenant/ip-policy', token, json('PUT', {
        enabled,
        rules: submittedRules,
        expectedVersion: data.version,
        rulesDigest,
        ...(acknowledgeLockoutRisk ? { acknowledgeLockoutRisk: true } : {}),
      }));
      setNotice(t('f1SavedWithVersion', { version: saved.version }));
      reload();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409
        && (caught.body as { code?: string }).code === 'ip_policy_lockout_risk') {
        const detail = typeof caught.body.message === 'string' ? caught.body.message : '';
        if (window.confirm(t('f1IpLockoutConfirm', { detail, ip: data.currentIp }))) {
          await save(true);
        }
        return;
      }
      setProblem(message(caught));
    }
  }
  return <div className="stack">
    <p className="muted">{t('f1IpPolicyHelp')}</p>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}{problem && <p role="alert">{problem}</p>}
    {data && <>
      <p>{t('f1CurrentIpLabel')}<strong>{data.currentIp}</strong>
        <span className="muted">{t('f1PolicyVersionLabel', { version: data.version })}</span></p>
      <label className="option"><input type="checkbox" checked={enabled}
        onChange={(event) => setEnabled(event.target.checked)} /> {t('f1EnableIpRestriction')}</label>
      <div className="stack">
        {rules.map((rule, index) => <div className="inline" key={index}>
          <label>{t('f1Cidr')} <input value={rule.cidr} placeholder="203.0.113.0/24"
            onChange={(event) => setRules(rules.map((row, i) => i === index ? { ...row, cidr: event.target.value } : row))} /></label>
          <label>{t('f1Memo')} <input value={rule.note}
            onChange={(event) => setRules(rules.map((row, i) => i === index ? { ...row, note: event.target.value } : row))} /></label>
          <button onClick={() => setRules(rules.filter((_, i) => i !== index))}>{t('f1Delete')}</button>
        </div>)}
        <div><button disabled={rules.length >= 200}
          onClick={() => setRules([...rules, { cidr: '', note: '' }])}>{t('f1AddRule')}</button>
          <span className="muted">{t('f1RulesCountLimit', { count: rules.length })}</span></div>
      </div>
      {enabled && rules.length === 0 && <p role="alert">{t('f1IpAtLeastOneRule')}</p>}
      <div><button onClick={() => void save()}>{t('f1Save')}</button></div>
    </>}
  </div>;
}


type Usage = {
  generatedAt: string;
  records: { total: number; byApp: { appId: string; name: string; count: number }[] };
  storageBytes: { apps: number; spaces: number; total: number };
  members: { total: number; disabled: number };
  guests: { activeMemberships: number; pendingInvitations: number };
  spaces: { total: number }; apps: { total: number; archived: number };
  notifications: { total: number; unread: number }; auditEvents: { total: number };
};

// T9 (R7-J): tenant usage dashboard — live aggregates from the server.
export function UsagePanel({ session }: PanelProps) {
  const { t } = useLanguage();
  const { token } = session;
  const { data, error } = useLoad<Usage>('/tenant/usage', token);
  const mb = (bytes: number) => (bytes / 1024 / 1024).toFixed(2) + ' MiB';
  return <section className="stack" aria-label={t('f1Usage')}>
    <h3>{t('f1Usage')}</h3>
    {error && <p role="alert">{error}</p>}
    {data && <>
      <p><small>{t('f1AsOf', { date: formatMemberTimestamp(data.generatedAt, session.profile) })}</small></p>
      <ul className="plain stack">
        <li>{t('viewRecords')} <strong>{data.records.total}</strong></li>
        <li>{t('f1RetainedStorage')} <strong>{mb(data.storageBytes.total)}</strong>
          <small> {t('f1StorageBreakdown', { apps: mb(data.storageBytes.apps), spaces: mb(data.storageBytes.spaces) })}</small></li>
        <li>{t('f1Members')} <strong>{data.members.total}</strong><small> {t('f1DisabledMembers', { count: data.members.disabled })}</small></li>
        <li>{t('f1Guest')} <strong>{data.guests.activeMemberships}</strong> {t('f1GuestUsage', { count: data.guests.pendingInvitations })}</li>
        <li>{t('f1Spaces')} <strong>{data.spaces.total}</strong> · {t('f1Applications')} <strong>{data.apps.total}</strong><small> {t('f1ArchivedAppsCount', { count: data.apps.archived })}</small></li>
        <li>{t('f1Notifications')} <strong>{data.notifications.total}</strong><small> {t('f1UnreadCountInfo', { count: data.notifications.unread })}</small></li>
        <li>{t('f1AuditEvents')} <strong>{data.auditEvents.total}</strong></li>
      </ul>
      <h4>{t('f1RecordsByApp')}</h4>
      <ul className="plain stack">{data.records.byApp.map((row) => <li key={row.appId}>{row.name}: {row.count}</li>)}</ul>
    </>}
  </section>;
}

type Inventory = {
  spaces: { id: string; name: string; visibility: string; state: 'active' | 'deleted'; memberCount: number; appCount: number; topicCount: number }[];
  templates: { id: string; name: string; createdByName: string | null; appCount: number; createdAt: string }[];
};

// T10 (R7-J): read-only administrative inventory of spaces and templates.
export function AdminInventoryPanel({ session }: PanelProps) {
  const { t } = useLanguage();
  const { token } = session;
  const { data, error, reload } = useLoad<Inventory>('/tenant/inventory', token);
  const [notice, setNotice] = useState('');
  async function deleteTemplate(id: string, name: string) {
    if (!window.confirm(t('f1ConfirmDeleteSpaceTemplate', { name }))) return;
    setNotice('');
    try {
      await api('/space-templates/' + id, token, json('DELETE'));
      reload();
      setNotice(t('f1TemplateDeleted'));
    } catch (error) { setNotice(message(error)); }
  }
  return <section className="stack" aria-label={t('f1Inventory')}>
    <h3>{t('f1SpacesAndTemplates')}</h3>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {data && <>
      <h4>{t('f1SpacesCountHeader', { count: data.spaces.length })}</h4>
      <ul className="plain stack">{data.spaces.map((space) => <li className="panel" key={space.id}>
        <strong>{space.name}</strong> <small>{t('f1SpaceInventoryMeta', {
          visibility: space.visibility === 'members-only' ? t('f1MembersOnly') : t('f1Public'),
          state: t(space.state === 'deleted' ? 'f1DeletedLabel' : 'f1ActiveLabel'),
          members: space.memberCount,
          apps: space.appCount,
          topics: space.topicCount,
        })}</small>
      </li>)}</ul>
      <h4>{t('f1SpaceTemplatesCountHeader', { count: data.templates.length })}</h4>
      <ul className="plain stack">{data.templates.map((template) => <li className="panel inline spread" key={template.id}>
        <span><strong>{template.name}</strong> <small>{t('f1TemplateInventoryMeta', {
          apps: template.appCount,
          author: template.createdByName ?? t('f1Unknown'),
          date: new Date(template.createdAt).toLocaleDateString(),
        })}</small></span>
        <button type="button" onClick={() => void deleteTemplate(template.id, template.name)}>{t('f1DeleteTemplate')}</button>
      </li>)}</ul>
    </>}
  </section>;
}

// R7 T7: OAuth client administration (tenant admins) and the member's
// own connected applications.
interface OAuthClientRow {
  id: string; clientId: string; name: string; clientType: 'confidential' | 'public';
  redirectUris: string[]; allowedScopes: string[]; enabled: boolean; createdAt: string;
}
const OAUTH_SCOPE_OPTIONS = [
  'records:view', 'records:add', 'records:edit', 'records:delete',
  'comments:view', 'comments:add', 'files:view', 'schema:view', 'workflow:execute',
];

export function OAuthClientsPanel({ session }: PanelProps) {
  const { t } = useLanguage();
  const [clients, setClients] = useState<OAuthClientRow[]>();
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => {
    void api<{ clients: OAuthClientRow[] }>('/tenant/oauth-clients', session.token)
      .then((result) => setClients(result.clients))
      .catch((caught) => setError(message(caught)));
  };
  useEffect(load, [session.token]);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setBusy(true); setError(''); setSecret('');
    try {
      const result = await api<OAuthClientRow & { clientSecret: string | null }>('/tenant/oauth-clients', session.token, json('POST', {
        name: String(values.get('name') ?? ''),
        clientType: String(values.get('clientType') ?? 'confidential'),
        redirectUris: String(values.get('redirectUris') ?? '').split('\n').map((line) => line.trim()).filter(Boolean),
        allowedScopes: OAUTH_SCOPE_OPTIONS.filter((scope) => values.get('scope:' + scope)),
      }));
      if (result.clientSecret) setSecret(result.clientSecret);
      event.currentTarget.reset();
      load();
    } catch (caught) { setError(message(caught)); } finally { setBusy(false); }
  }

  async function act(client: OAuthClientRow, action: 'rotate-secret' | 'disable') {
    setBusy(true); setError(''); setSecret('');
    try {
      if (action === 'rotate-secret') {
        const result = await api<{ clientSecret: string }>('/tenant/oauth-clients/' + client.id + '/rotate-secret', session.token, json('POST', {}));
        setSecret(result.clientSecret);
      } else {
        await api('/tenant/oauth-clients/' + client.id + '/disable', session.token, json('POST', {}));
      }
      load();
    } catch (caught) { setError(message(caught)); } finally { setBusy(false); }
  }

  return <section className="stack">
    <h2>{t('f1OAuthClients')}</h2>
    <p>{t('f1OAuthClientsHelp')}</p>
    {error && <p role="alert">{error}</p>}
    {secret && <p>{t('f1SecretShownOnce')} <code>{secret}</code></p>}
    {clients === undefined ? <p>{t('f1Loading')}</p> : <ul className="stack">
      {clients.map((client) => <li key={client.id}>
        <strong>{client.name}</strong> <code>{client.clientId}</code> ({t(client.clientType === 'confidential' ? 'f1Confidential' : 'f1PublicClientType')}, {t(client.enabled ? 'f1Enabled' : 'f1Disabled')})
        <br />{t('f1RedirectUris')} {client.redirectUris.join(', ')}
        <br />{t('f1OAuthScopes')} {client.allowedScopes.map((scope) => t(oauthScopeLabels[scope] ?? 'f1Unknown')).join(' · ')}
        {client.enabled && <div>
          {client.clientType === 'confidential' && <button disabled={busy} onClick={() => void act(client, 'rotate-secret')}>{t('f1RotateSecret')}</button>}{' '}
          <button disabled={busy} onClick={() => void act(client, 'disable')}>{t('f1Disable')}</button>
        </div>}
      </li>)}
    </ul>}
    <form className="stack" onSubmit={(event) => void create(event)}>
      <h3>{t('f1RegisterClient')}</h3>
      <label>{t('f1Name')} <input name="name" required maxLength={200} /></label>
      <label>{t('f1Type')} <select name="clientType">
        <option value="confidential">{t('f1ConfidentialClient')}</option>
        <option value="public">{t('f1PublicClient')}</option>
      </select></label>
      <label>{t('f1RedirectUrisHelp')}
        <textarea name="redirectUris" required rows={3} /></label>
      <fieldset>
        <legend>{t('f1AllowedScopes')}</legend>
        {OAUTH_SCOPE_OPTIONS.map((scope) => <label key={scope}>
          <input type="checkbox" name={'scope:' + scope} defaultChecked={scope === 'records:view'} /> {t(oauthScopeLabels[scope] ?? 'f1Unknown')}
        </label>)}
      </fieldset>
      <button disabled={busy}>{t('f1Register')}</button>
    </form>
  </section>;
}

interface OAuthGrantRow {
  id: string; clientName: string; clientId: string; scopes: string[]; appIds: string[]; createdAt: string;
}

export function OAuthGrantsPanel({ session }: PanelProps) {
  const { t } = useLanguage();
  const [grants, setGrants] = useState<OAuthGrantRow[]>();
  const [error, setError] = useState('');
  const load = () => {
    void api<{ grants: OAuthGrantRow[] }>('/oauth/grants', session.token)
      .then((result) => setGrants(result.grants))
      .catch((caught) => setError(message(caught)));
  };
  useEffect(load, [session.token]);
  async function revoke(grant: OAuthGrantRow) {
    setError('');
    try {
      await api('/oauth/grants/' + grant.id + '/revoke', session.token, json('POST', {}));
      load();
    } catch (caught) { setError(message(caught)); }
  }
  return <section className="stack">
    <h2>{t('f1ConnectedApps')}</h2>
    <p>{t('f1ConnectedAppsHelp')}</p>
    {error && <p role="alert">{error}</p>}
    {grants === undefined ? <p>{t('f1Loading')}</p> : grants.length === 0 ? <p>{t('f1NoConnectedApps')}</p> : <ul className="stack">
      {grants.map((grant) => <li key={grant.id}>
        <strong>{grant.clientName}</strong> <code>{grant.clientId}</code>
        <br />{t('f1OAuthScopes')} {grant.scopes.map((scope) => t(oauthScopeLabels[scope] ?? 'f1Unknown')).join(' · ')} · {t('f1Applications')} {grant.appIds.length}
        <div><button onClick={() => void revoke(grant)}>{t('f1Revoke')}</button></div>
      </li>)}
    </ul>}
  </section>;
}
