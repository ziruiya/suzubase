import { useEffect, useState, type FormEvent } from 'react';
import { api, appPath, json, message, type Session } from './api';
import { useLanguage } from './i18n';

// X-W10 governance chain (カスタマイズ管理, SuzuBase house rules):
// change requests walk 申请 → 审查 → 测试 → 批准 → 部署 with a
// nine-element approval binding. Tenant surface: mode, reviewer /
// approver pools, templates. App surface: request list, creation,
// detail with stage actions, per-app exemption. Both surfaces render
// nothing (or the not-available note) while the feature gate
// xw10-customization-governance is deferred or the tenant switch is
// off — the direct customization path stays untouched.

type GovStatus = 'DRAFT' | 'SUBMITTED' | 'IN_REVIEW' | 'REVIEW_PASSED' | 'TEST_PASSED'
  | 'APPROVED' | 'DEPLOYED' | 'RETURNED' | 'REJECTED' | 'WITHDRAWN';

interface GovSettings {
  tenantId: string; governanceEnabled: boolean; mode: 'advisory' | 'mandatory';
  reviewerPool: string[]; approverPool: string[]; updatedAt: string | null;
}
interface GovItem {
  id: string; position: number; itemKind: string; resourceId: string | null;
  resourceVersion: number | null; viewCandidateRef: unknown; artifactDigest: string;
  requiredCapabilities: { declarations: unknown[] } | null;
}
interface GovDecision { id: string; round: number; kind: string; actorUserId: string; reason: string | null; createdAt: string }
interface GovReceipt {
  id: string; round: number; result: string; configDigest: string;
  isolationAttestation: Record<string, boolean> | null; createdAt: string;
}
interface GovRequest {
  id: string; requestNo: number; applicationId: string; title: string;
  status: GovStatus; applicantUserId: string; templateId: string | null;
  templateVersion: number | null; baseAppVersion: string | null;
  candidateSetDigest: string | null; currentDecisionRound: number;
  approvalBinding: Record<string, string> | null; attentionReason: string | null;
  createdAt: string; updatedAt: string;
  items: GovItem[]; decisions: GovDecision[]; testReceipts: GovReceipt[];
  manifest: { manifestDigest: string; declarations: unknown } | null;
}
interface GovTemplate {
  id: string; name: string; status: string;
  versions: { version: number; definition: unknown; createdAt: string }[];
}
interface GovExemption { applicationId: string; reason: string | null; grantedBy: string; createdAt: string }

const tenantBase = '/tenant/customization-governance';

export function CustomizationGovernanceTenantPanel({ session }: { session: Session }) {
  const { t } = useLanguage();
  const [settings, setSettings] = useState<GovSettings | null>(null);
  const [templates, setTemplates] = useState<GovTemplate[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function refresh() {
    try {
      const view = await api<GovSettings>(tenantBase + '/settings', session.token);
      setSettings(view); setUnavailable(false);
      setTemplates(await api<GovTemplate[]>(tenantBase + '/templates', session.token));
    } catch (cause) { setUnavailable(true); setError(message(cause)); }
  }
  useEffect(() => { void refresh(); }, [session.token]);

  if (unavailable) return <section className="stack"><h3>{t('govTitle')}</h3>
    <p className="muted">{t('govNotAvailable')}</p></section>;
  if (!settings) return <section className="stack"><p className="muted">{t('govLoading')}</p></section>;

  async function saveSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(''); setNotice('');
    const form = new FormData(event.currentTarget);
    const split = (value: FormDataEntryValue | null) => String(value ?? '')
      .split(/[\s,]+/).map((entry) => entry.trim()).filter(Boolean);
    try {
      const next = await api<GovSettings>(tenantBase + '/settings', session.token, json('PUT', {
        governanceEnabled: form.has('governanceEnabled'),
        mode: String(form.get('mode')),
        reviewerPool: split(form.get('reviewerPool')),
        approverPool: split(form.get('approverPool')),
      }));
      setSettings(next); setNotice(t('govSaved'));
    } catch (cause) { setError(message(cause)); }
  }

  async function createTemplate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(''); setNotice('');
    const form = event.currentTarget; const data = new FormData(form);
    try {
      await api(tenantBase + '/templates', session.token, json('POST', {
        name: String(data.get('name')), definition: JSON.parse(String(data.get('definition') || '{}')),
      }));
      form.reset(); await refresh(); setNotice(t('govSaved'));
    } catch (cause) { setError(message(cause)); }
  }

  async function addTemplateVersion(template: GovTemplate, definitionText: string) {
    setError(''); setNotice('');
    try {
      await api(tenantBase + '/templates/' + template.id + '/versions', session.token,
        json('POST', { definition: JSON.parse(definitionText || '{}') }));
      await refresh(); setNotice(t('govSaved'));
    } catch (cause) { setError(message(cause)); }
  }

  async function retireTemplate(template: GovTemplate) {
    setError(''); setNotice('');
    try {
      await api(tenantBase + '/templates/' + template.id + '/retire', session.token, json('POST'));
      await refresh(); setNotice(t('govSaved'));
    } catch (cause) { setError(message(cause)); }
  }

  return <section className="stack">
    <h3>{t('govTitle')}</h3>
    <p className="muted">{t('govTenantHelp')}</p>
    {error && <p role="alert" className="error">{error}</p>}
    {notice && <p className="notice">{notice}</p>}
    <form className="stack" onSubmit={(event) => void saveSettings(event)}>
      <label className="inline"><input type="checkbox" name="governanceEnabled" defaultChecked={settings.governanceEnabled} /> {t('govEnabled')}</label>
      <label>{t('govMode')}
        <select name="mode" defaultValue={settings.mode}>
          <option value="advisory">{t('govModeAdvisory')}</option>
          <option value="mandatory">{t('govModeMandatory')}</option>
        </select>
      </label>
      <label>{t('govReviewerPool')}
        <textarea name="reviewerPool" rows={2} defaultValue={settings.reviewerPool.join('\n')} />
      </label>
      <label>{t('govApproverPool')}
        <textarea name="approverPool" rows={2} defaultValue={settings.approverPool.join('\n')} />
      </label>
      <p className="muted">{t('govMandatoryHelp')}</p>
      <button type="submit">{t('govSave')}</button>
    </form>
    <h4>{t('govTemplates')}</h4>
    <form className="stack" onSubmit={(event) => void createTemplate(event)}>
      <label>{t('govTemplateName')}<input name="name" required /></label>
      <label>{t('govTemplateDefinition')}<textarea name="definition" rows={3} defaultValue="{}" /></label>
      <button type="submit">{t('govTemplateCreate')}</button>
    </form>
    <ul className="plain">{templates.map((template) => <TemplateRow key={template.id}
      template={template} onAddVersion={addTemplateVersion} onRetire={retireTemplate} />)}</ul>
  </section>;
}

function TemplateRow({ template, onAddVersion, onRetire }: {
  template: GovTemplate;
  onAddVersion: (template: GovTemplate, definitionText: string) => Promise<void>;
  onRetire: (template: GovTemplate) => Promise<void>;
}) {
  const { t } = useLanguage();
  const [definition, setDefinition] = useState('{}');
  return <li className="stack">
    <div className="inline spread"><strong>{template.name}</strong>
      <span className="muted">{template.status} · v{template.versions.map((v) => v.version).join(', ') || '—'}</span></div>
    <div className="inline">
      <input value={definition} onChange={(event) => setDefinition(event.target.value)} aria-label={t('govTemplateDefinition')} />
      <button type="button" onClick={() => void onAddVersion(template, definition)}>{t('govTemplateAddVersion')}</button>
      {template.status === 'ACTIVE' && <button type="button" onClick={() => void onRetire(template)}>{t('govTemplateRetire')}</button>}
    </div>
  </li>;
}

export function CustomizationGovernanceAppPanel({ app, session }: { app: { id: string }; session: Session }) {
  const { t } = useLanguage();
  const base = appPath(app.id) + '/customization-governance';
  const [visible, setVisible] = useState<boolean | null>(null);
  const [requests, setRequests] = useState<GovRequest[]>([]);
  const [templates, setTemplates] = useState<GovTemplate[]>([]);
  const [exemption, setExemption] = useState<GovExemption | null>(null);
  const [selected, setSelected] = useState<GovRequest | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function refresh() {
    try {
      await api<GovSettings>(tenantBase + '/settings', session.token);
      setVisible(true);
      setRequests(await api<GovRequest[]>(base + '/requests', session.token));
      setTemplates(await api<GovTemplate[]>(tenantBase + '/templates', session.token));
      const exemptions = await api<GovExemption[]>(tenantBase + '/exemptions', session.token);
      setExemption(exemptions.find((entry) => entry.applicationId === app.id) ?? null);
    } catch { setVisible(false); }
  }
  useEffect(() => { void refresh(); }, [app.id]);

  if (visible !== true) return null;

  async function act(path: string, body?: Record<string, unknown>) {
    setError(''); setNotice('');
    try {
      const next = await api<GovRequest>(path, session.token, json('POST', body ?? {}));
      setSelected(next);
      setRequests(await api<GovRequest[]>(base + '/requests', session.token));
      setNotice(t('govSaved'));
    } catch (cause) { setError(message(cause)); }
  }

  async function createRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(''); setNotice('');
    const form = event.currentTarget; const data = new FormData(form);
    const kind = String(data.get('itemKind'));
    const item: Record<string, unknown> = { itemKind: kind };
    try {
      if (kind === 'CUSTOMIZATION_VERSION') {
        item.resourceId = String(data.get('resourceId'));
        item.resourceVersion = Number(data.get('resourceVersion'));
      } else if (kind === 'CAPABILITY') {
        item.requiredCapabilities = { declarations: JSON.parse(String(data.get('payload') || '[]')) };
      } else {
        item.viewCandidateRef = JSON.parse(String(data.get('payload') || '{}'));
      }
      const templateId = String(data.get('templateId') || '');
      const created = await api<GovRequest>(base + '/requests', session.token, json('POST', {
        title: String(data.get('title')),
        templateId: templateId === '' ? undefined : templateId,
        templateVersion: templateId === '' ? undefined : Number(data.get('templateVersion')),
        items: [item],
      }));
      form.reset(); setSelected(created); await refresh(); setNotice(t('govSaved'));
    } catch (cause) { setError(message(cause)); }
  }

  async function toggleExemption() {
    setError(''); setNotice('');
    try {
      if (exemption) {
        await api(tenantBase + '/exemptions/' + app.id, session.token, { method: 'DELETE' });
        setExemption(null);
      } else {
        setExemption(await api<GovExemption>(tenantBase + '/exemptions', session.token,
          json('POST', { applicationId: app.id, reason: 'UI' })));
      }
      setNotice(t('govSaved'));
    } catch (cause) { setError(message(cause)); }
  }

  const detail = selected;
  return <section className="stack">
    <h3>{t('govTitle')}</h3>
    <p className="muted">{t('govAppHelp')}</p>
    {error && <p role="alert" className="error">{error}</p>}
    {notice && <p className="notice">{notice}</p>}
    <div className="inline">
      <span className="muted">{exemption ? t('govExempted') : t('govNotExempted')}</span>
      <button type="button" onClick={() => void toggleExemption()}>
        {exemption ? t('govExemptionRevoke') : t('govExemptionGrant')}</button>
    </div>
    <form className="stack" onSubmit={(event) => void createRequest(event)}>
      <label>{t('govRequestTitle')}<input name="title" required /></label>
      <label>{t('govItemKind')}
        <select name="itemKind">
          <option value="CUSTOMIZATION_VERSION">{t('govKindVersion')}</option>
          <option value="EXECUTABLE_VIEW">{t('govKindExecutableView')}</option>
          <option value="CAPABILITY">{t('govKindCapability')}</option>
        </select>
      </label>
      <label>{t('govResourceId')}<input name="resourceId" /></label>
      <label>{t('govResourceVersion')}<input name="resourceVersion" type="number" min={1} /></label>
      <label>{t('govPayload')}<textarea name="payload" rows={3} /></label>
      <label>{t('govTemplate')}
        <select name="templateId"><option value="">{t('govTemplateNone')}</option>
          {templates.filter((entry) => entry.status === 'ACTIVE')
            .map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select>
      </label>
      <label>{t('govTemplateVersion')}<input name="templateVersion" type="number" min={1} /></label>
      <button type="submit">{t('govRequestCreate')}</button>
    </form>
    <ul className="plain">{requests.map((request) => <li key={request.id} className="stack">
      <div className="inline spread">
        <button type="button" onClick={() => setSelected(request)}>#{request.requestNo} {request.title}</button>
        <span className="muted">{t(('govStatus_' + request.status) as never)}</span>
      </div>
      {request.attentionReason && <p className="muted">{request.attentionReason}</p>}
    </li>)}</ul>
    {detail && <div className="stack">
      <h4>#{detail.requestNo} {detail.title} — {t(('govStatus_' + detail.status) as never)}</h4>
      {detail.attentionReason && <p role="alert" className="error">{detail.attentionReason}</p>}
      <ul className="plain">{detail.items.map((item) => <li key={item.id}>
        <code>{item.itemKind}</code> <span className="muted">{item.artifactDigest.slice(0, 16)}…</span></li>)}</ul>
      {detail.approvalBinding && <p className="muted">{t('govBinding')}: <code>
        {Object.values(detail.approvalBinding).map((value) => value.slice(0, 12)).join(' · ')}</code></p>}
      <div className="inline">
        {detail.status === 'DRAFT' && <>
          <button type="button" onClick={() => void act(base + '/requests/' + detail.id + '/submit')}>{t('govSubmit')}</button>
          <button type="button" onClick={() => void act(base + '/requests/' + detail.id + '/withdraw')}>{t('govWithdraw')}</button></>}
        {detail.status === 'SUBMITTED' && <>
          <button type="button" onClick={() => void act(base + '/requests/' + detail.id + '/accept')}>{t('govAccept')}</button>
          <button type="button" onClick={() => void act(base + '/requests/' + detail.id + '/withdraw')}>{t('govWithdraw')}</button></>}
        {detail.status === 'IN_REVIEW' && <>
          <button type="button" onClick={() => void act(base + '/requests/' + detail.id + '/review', { outcome: 'PASS' })}>{t('govReviewPass')}</button>
          <button type="button" onClick={() => void act(base + '/requests/' + detail.id + '/review', { outcome: 'RETURN' })}>{t('govReturn')}</button>
          <button type="button" onClick={() => void act(base + '/requests/' + detail.id + '/review', { outcome: 'REJECT' })}>{t('govReject')}</button></>}
        {detail.status === 'REVIEW_PASSED' && <>
          <button type="button" onClick={() => void act(base + '/requests/' + detail.id + '/test-runs')}>{t('govRunTests')}</button>
          <button type="button" onClick={() => void act(base + '/requests/' + detail.id + '/withdraw')}>{t('govWithdraw')}</button></>}
        {detail.status === 'TEST_PASSED' && <>
          <button type="button" onClick={() => void act(base + '/requests/' + detail.id + '/approve', { outcome: 'APPROVE' })}>{t('govApprove')}</button>
          <button type="button" onClick={() => void act(base + '/requests/' + detail.id + '/approve', { outcome: 'RETURN' })}>{t('govReturn')}</button>
          <button type="button" onClick={() => void act(base + '/requests/' + detail.id + '/approve', { outcome: 'REJECT' })}>{t('govReject')}</button></>}
        {detail.status === 'APPROVED' && <button type="button"
          onClick={() => void act(base + '/requests/' + detail.id + '/deploy')}>{t('govDeploy')}</button>}
        {detail.status === 'RETURNED' && <>
          <button type="button" onClick={() => void act(base + '/requests/' + detail.id + '/resubmit')}>{t('govResubmit')}</button>
          <button type="button" onClick={() => void act(base + '/requests/' + detail.id + '/withdraw')}>{t('govWithdraw')}</button></>}
      </div>
      <ul className="plain">{detail.decisions.map((decision) => <li key={decision.id} className="muted">
        {decision.kind} · round {decision.round} · {decision.createdAt}</li>)}
        {detail.testReceipts.map((receipt) => <li key={receipt.id} className="muted">
          TEST · round {receipt.round} · {receipt.result} · {receipt.createdAt}</li>)}</ul>
    </div>}
  </section>;
}
