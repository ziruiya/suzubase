// BATCH3-A X-AI6: the AI management plane. Tenant administrators
// only (the API enforces the same gate). Master switch (default
// off), channel preference, BYOK keys (write-only: the API returns
// keySet, never the secret), per-feature switch + user/group
// restriction + app scope, the trial-grade platform channel status
// with its data note, the metering surface (U3-06) and the shared
// proposal inbox (U3-02). No purchase or credit surface exists.
import { useEffect, useState } from 'react';
import { api, json, message, type AppSummary, type Session } from './api';
import { useLanguage } from './i18n';
import type { DirectoryData } from './directory';
import { ProposalItems, type ProposalItemView } from './proposal-items';

interface AiKey {
  id: string; label: string; providerKind: string; baseUrl: string | null;
  keySet: true; createdAt: string; updatedAt: string;
}
interface AiFeature {
  feature: string; enabled: boolean;
  restrictionMode: 'all' | 'selected'; allowedUserIds: string[]; allowedGroupIds: string[];
  appScopeMode: 'all' | 'selected'; appScopeIds: string[];
  keyId: string | null; modelOverride: string | null; updatedAt: string | null;
}
interface AiSettingsView {
  masterEnabled: boolean; channelPreference: 'byok-first' | 'platform-first';
  byokMonthlyCap: number | null;
  platform: { monthlyCap: number; trial: true; providers: { provider: string; configured: boolean }[] };
  features: AiFeature[]; keys: AiKey[];
}
interface UsageBucket { calls: number; failures: number; inputTokens: number; outputTokens: number }
interface AiUsageView {
  from: string; to: string; totals: UsageBucket;
  byFeature: (UsageBucket & { feature: string })[];
  byUser: (UsageBucket & { userId: string })[];
  daily: (UsageBucket & { day: string })[];
}
interface Proposal {
  id: string; kind: string; feature: string; targetAppId: string; title: string;
  status: 'draft' | 'partially_landed' | 'landed' | 'discarded';
  items: ProposalItemView[]; createdBy: string; decidedBy: string | null;
  decidedAt: string | null; landingNote: string | null; createdAt: string; updatedAt: string;
}

function FeatureEditor({ session, feature, keys, directory, apps, onSaved }: {
  session: Session; feature: AiFeature; keys: AiKey[];
  directory?: DirectoryData; apps: AppSummary[]; onSaved: () => void;
}) {
  const { t } = useLanguage();
  const { token } = session;
  const [enabled, setEnabled] = useState(feature.enabled);
  const [restrictionMode, setRestrictionMode] = useState(feature.restrictionMode);
  const [userIds, setUserIds] = useState<string[]>(feature.allowedUserIds);
  const [groupIds, setGroupIds] = useState<string[]>(feature.allowedGroupIds);
  const [scopeMode, setScopeMode] = useState(feature.appScopeMode);
  const [scopeIds, setScopeIds] = useState<string[]>(feature.appScopeIds);
  const [keyId, setKeyId] = useState(feature.keyId ?? '');
  const [model, setModel] = useState(feature.modelOverride ?? '');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const toggle = (list: string[], id: string, checked: boolean) =>
    checked ? [...list, id] : list.filter((value) => value !== id);

  async function save() {
    setError(''); setNotice('');
    try {
      await api('/tenant/ai/features/' + feature.feature, token, json('PUT', {
        enabled, restrictionMode, allowedUserIds: userIds, allowedGroupIds: groupIds,
        appScopeMode: scopeMode, appScopeIds: scopeIds,
        keyId: keyId || null, modelOverride: model.trim() || null,
      }));
      setNotice(t('b3aSaved'));
      onSaved();
    } catch (cause) { setError(message(cause)); }
  }

  return (
    <fieldset className="stack">
      <legend>{feature.feature}</legend>
      <label><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} /> {t('b3aEnabled')}</label>
      <label>{t('b3aRestriction')}
        <select value={restrictionMode} onChange={(event) => setRestrictionMode(event.target.value as 'all' | 'selected')}>
          <option value="all">{t('b3aRestrAll')}</option>
          <option value="selected">{t('b3aRestrSelected')}</option>
        </select>
      </label>
      {restrictionMode === 'selected' ? (
        <>
          <div>
            <strong>{t('b3aMembers')}</strong>
            {directory?.members.filter((member) => !member.disabledAt).map((member) => (
              <label key={member.id}>
                <input type="checkbox" checked={userIds.includes(member.id)}
                  onChange={(event) => setUserIds(toggle(userIds, member.id, event.target.checked))} /> {member.label}
              </label>
            ))}
          </div>
          <div>
            <strong>{t('b3aGroups')}</strong>
            {directory?.groups.map((group) => (
              <label key={group.id}>
                <input type="checkbox" checked={groupIds.includes(group.id)}
                  onChange={(event) => setGroupIds(toggle(groupIds, group.id, event.target.checked))} /> {group.name}
              </label>
            ))}
          </div>
        </>
      ) : null}
      <label>{t('b3aScope')}
        <select value={scopeMode} onChange={(event) => setScopeMode(event.target.value as 'all' | 'selected')}>
          <option value="all">{t('b3aScopeAll')}</option>
          <option value="selected">{t('b3aScopeSelected')}</option>
        </select>
      </label>
      {scopeMode === 'selected' ? (
        <div>
          {apps.map((app) => (
            <label key={app.id}>
              <input type="checkbox" checked={scopeIds.includes(app.id)}
                onChange={(event) => setScopeIds(toggle(scopeIds, app.id, event.target.checked))} /> {app.name}
            </label>
          ))}
        </div>
      ) : null}
      <label>{t('b3aKeyForFeature')}
        <select value={keyId} onChange={(event) => setKeyId(event.target.value)}>
          <option value="">{t('b3aKeyNone')}</option>
          {keys.map((key) => <option key={key.id} value={key.id}>{key.label} ({key.providerKind})</option>)}
        </select>
      </label>
      <label>{t('b3aModel')}
        <input value={model} onChange={(event) => setModel(event.target.value)} placeholder="openai/gpt-oss-120b" />
      </label>
      <button type="button" onClick={() => void save()}>{t('b3aSave')}</button>
      {notice ? <p role="status">{notice}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
    </fieldset>
  );
}

export function AiPanel({ session }: { session: Session }) {
  const { t } = useLanguage();
  const { token } = session;
  const [settings, setSettings] = useState<AiSettingsView>();
  const [directory, setDirectory] = useState<DirectoryData>();
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [keyLabel, setKeyLabel] = useState('');
  const [keyKind, setKeyKind] = useState('openai-compatible');
  const [keyBase, setKeyBase] = useState('');
  const [keyValue, setKeyValue] = useState('');
  const [usageFrom, setUsageFrom] = useState('');
  const [usageTo, setUsageTo] = useState('');
  const [usage, setUsage] = useState<AiUsageView>();
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [openProposal, setOpenProposal] = useState<Proposal>();
  const [adopted, setAdopted] = useState<Set<string>>(new Set());

  async function refresh() {
    try {
      setSettings(await api<AiSettingsView>('/tenant/ai/settings', token));
    } catch (cause) { setError(message(cause)); }
  }

  useEffect(() => {
    void refresh();
    void api<DirectoryData>('/tenant/directory', token).then(setDirectory).catch(() => undefined);
    void api<AppSummary[]>('/apps', token).then(setApps).catch(() => undefined);
    void api<{ proposals: Proposal[] }>('/tenant/ai/proposals', token).then((value) => setProposals(value.proposals)).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  if (!session.profile.isAdmin) return null;

  async function saveSettings(patch: Record<string, unknown>) {
    setError(''); setNotice('');
    try {
      setSettings(await api<AiSettingsView>('/tenant/ai/settings', token, json('PUT', patch)));
      setNotice(t('b3aSaved'));
    } catch (cause) { setError(message(cause)); }
  }

  async function addKey() {
    setError(''); setNotice('');
    try {
      await api('/tenant/ai/keys', token, json('POST', {
        label: keyLabel, providerKind: keyKind, baseUrl: keyBase.trim() || null, apiKey: keyValue
      }));
      setKeyLabel(''); setKeyBase(''); setKeyValue('');
      setNotice(t('b3aSaved'));
      await refresh();
    } catch (cause) { setError(message(cause)); }
  }

  async function loadUsage() {
    setError('');
    try {
      const query = new URLSearchParams();
      if (usageFrom) query.set('from', usageFrom);
      if (usageTo) query.set('to', usageTo);
      setUsage(await api<AiUsageView>('/tenant/ai/usage?' + query.toString(), token));
    } catch (cause) { setError(message(cause)); }
  }

  async function openProposalDetail(id: string) {
    try {
      const value = await api<{ proposal: Proposal }>('/tenant/ai/proposals/' + id, token);
      setOpenProposal(value.proposal);
      setAdopted(new Set());
    } catch (cause) { setError(message(cause)); }
  }

  async function decideProposal(action: 'decide' | 'discard') {
    if (!openProposal) return;
    setError(''); setNotice('');
    try {
      const value = await api<{ proposal: Proposal }>('/tenant/ai/proposals/' + openProposal.id + '/' + action, token,
        json('POST', action === 'decide' ? { adoptItemIds: [...adopted] } : undefined));
      setOpenProposal(value.proposal);
      setProposals((current) => current.map((item) => item.id === value.proposal.id ? value.proposal : item));
      setNotice(t('b3aSaved'));
    } catch (cause) { setError(message(cause)); }
  }

  const statusText = (status: Proposal['status']) => status === 'draft' ? t('b3aStatusDraft')
    : status === 'partially_landed' ? t('b3aStatusPartial')
      : status === 'landed' ? t('b3aStatusLanded') : t('b3aStatusDiscarded');

  return (
    <section className="stack">
      <h3>{t('b3aTitle')}</h3>
      <p>{t('b3aIntro')}</p>
      {notice ? <p role="status">{notice}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {settings ? (
        <>
          <label>
            <input type="checkbox" checked={settings.masterEnabled}
              onChange={(event) => void saveSettings({ masterEnabled: event.target.checked })} /> {t('b3aMaster')}
          </label>
          <p>{t('b3aMasterHint')}</p>
          <label>{t('b3aChannelPref')}
            <select value={settings.channelPreference}
              onChange={(event) => void saveSettings({ channelPreference: event.target.value })}>
              <option value="byok-first">{t('b3aPrefByok')}</option>
              <option value="platform-first">{t('b3aPrefPlatform')}</option>
            </select>
          </label>
          <label>{t('b3aByokCap')}
            <input type="number" min={1} defaultValue={settings.byokMonthlyCap ?? ''}
              onBlur={(event) => {
                const value = event.target.value.trim();
                void saveSettings({ byokMonthlyCap: value ? Number(value) : null });
              }} />
          </label>
          <p>{t('b3aByokCapHint')}</p>
          <fieldset className="stack">
            <legend>{t('b3aPlatform')}</legend>
            <p>{t('b3aPlatformTrial')}</p>
            <p>{t('b3aPlatformCap')}: {settings.platform.monthlyCap}</p>
            <ul>
              {settings.platform.providers.map((provider) => (
                <li key={provider.provider}>
                  {provider.provider}: {provider.configured ? t('b3aConfigured') : t('b3aNotConfigured')}
                </li>
              ))}
            </ul>
          </fieldset>
          <fieldset className="stack">
            <legend>{t('b3aKeys')}</legend>
            <ul>
              {settings.keys.map((key) => (
                <li key={key.id}>
                  {key.label} ({key.providerKind}){key.baseUrl ? ` · ${key.baseUrl}` : ''} · {t('b3aKeySet')}
                  <button type="button" onClick={() => void (async () => {
                    try { await api('/tenant/ai/keys/' + key.id, token, json('DELETE')); await refresh(); }
                    catch (cause) { setError(message(cause)); }
                  })()}>{t('b3aKeyDelete')}</button>
                </li>
              ))}
            </ul>
            <label>{t('b3aKeyLabel')}<input value={keyLabel} onChange={(event) => setKeyLabel(event.target.value)} /></label>
            <label>{t('b3aKeyKind')}
              <select value={keyKind} onChange={(event) => setKeyKind(event.target.value)}>
                <option value="openai-compatible">OpenAI-compatible</option>
                <option value="anthropic">Anthropic</option>
                <option value="gemini">Gemini</option>
              </select>
            </label>
            <label>{t('b3aKeyBase')}<input value={keyBase} onChange={(event) => setKeyBase(event.target.value)} placeholder="https://…" /></label>
            <label>{t('b3aKeySecret')}<input type="password" value={keyValue} onChange={(event) => setKeyValue(event.target.value)} autoComplete="off" /></label>
            <button type="button" disabled={!keyLabel.trim() || !keyValue} onClick={() => void addKey()}>{t('b3aKeyAdd')}</button>
          </fieldset>
          <h4>{t('b3aFeatures')}</h4>
          {settings.features.map((feature) => (
            <FeatureEditor key={feature.feature + String(feature.updatedAt)} session={session} feature={feature}
              keys={settings.keys} directory={directory} apps={apps} onSaved={() => void refresh()} />
          ))}
          <fieldset className="stack">
            <legend>{t('b3aUsage')}</legend>
            <label>{t('b3aFrom')}<input type="date" value={usageFrom} onChange={(event) => setUsageFrom(event.target.value)} /></label>
            <label>{t('b3aTo')}<input type="date" value={usageTo} onChange={(event) => setUsageTo(event.target.value)} /></label>
            <button type="button" onClick={() => void loadUsage()}>{t('b3aLoad')}</button>
            {usage ? (
              <>
                <p>
                  {t('b3aCalls')}: {usage.totals.calls} · {t('b3aFailures')}: {usage.totals.failures} ·{' '}
                  {t('b3aInTokens')}: {usage.totals.inputTokens} · {t('b3aOutTokens')}: {usage.totals.outputTokens}
                </p>
                <table>
                  <thead><tr><th>{t('b3aFeature')}</th><th>{t('b3aCalls')}</th><th>{t('b3aFailures')}</th><th>{t('b3aInTokens')}</th><th>{t('b3aOutTokens')}</th></tr></thead>
                  <tbody>
                    {usage.byFeature.map((row) => (
                      <tr key={row.feature}><td>{row.feature}</td><td>{row.calls}</td><td>{row.failures}</td><td>{row.inputTokens}</td><td>{row.outputTokens}</td></tr>
                    ))}
                  </tbody>
                </table>
              </>
            ) : null}
          </fieldset>
        </>
      ) : null}
      <fieldset className="stack">
        <legend>{t('b3aProposals')}</legend>
        {proposals.length === 0 ? <p>{t('b3aNoProposals')}</p> : (
          <ul>
            {proposals.map((proposal) => (
              <li key={proposal.id}>
                <button type="button" onClick={() => void openProposalDetail(proposal.id)}>{proposal.title}</button>
                {' '}({proposal.kind} · {proposal.feature} · {statusText(proposal.status)})
              </li>
            ))}
          </ul>
        )}
        {openProposal ? (
          <div className="stack">
            <h4>{openProposal.title}</h4>
            <p>{statusText(openProposal.status)}</p>
            <ProposalItems items={openProposal.items} selected={adopted}
              onToggle={openProposal.status === 'draft' || openProposal.status === 'partially_landed'
                ? (id, checked) => setAdopted((current) => {
                    const next = new Set(current);
                    if (checked) next.add(id); else next.delete(id);
                    return next;
                  })
                : undefined} />
            {openProposal.landingNote ? <p>{openProposal.landingNote}</p> : null}
            {openProposal.status === 'draft' || openProposal.status === 'partially_landed' ? (
              <div>
                <button type="button" disabled={adopted.size === 0} onClick={() => void decideProposal('decide')}>{t('b3aLand')}</button>
                <button type="button" onClick={() => void decideProposal('discard')}>{t('b3aDiscard')}</button>
              </div>
            ) : null}
          </div>
        ) : null}
      </fieldset>
    </section>
  );
}
