import { useEffect, useState, type FormEvent } from 'react';
import { api, appPath, json, message, type Session } from './api';
import { useLanguage } from './i18n';

// X-W10 governance chain (カスタマイズ管理, SuzuBase house rules):
// change requests walk 申请 → 审查 → 测试 → 批准 → 部署 with a
// nine-element approval binding (docs/customization-governance.md).
// Tenant surface: enable switch, mode, mandatory flag, reviewer /
// approver pools, templates, exemptions. App surface: request list,
// creation, detail with stage actions, per-app exemption. Both
// surfaces render nothing (or the not-available note) while the
// feature gate xw10-customization-governance is not usable or the
// tenant switch is off — the direct customization path is untouched.
// All calls follow the real API contract of
// apps/api/src/customization-governance.ts (GOV-D5 alignment).

type GovStatus = 'DRAFT' | 'IN_REVIEW' | 'CHANGES_REQUESTED' | 'REJECTED' | 'REVIEW_PASSED'
  | 'TEST_PASSED' | 'APPROVED' | 'DEPLOYED' | 'WITHDRAWN' | 'APPROVAL_INVALIDATED';

interface GovSettings {
  tenantId: string; governanceEnabled: boolean; mode: 'STANDARD' | 'SMALL_TENANT';
  mandatory: boolean; reviewerPool: string[]; approverPool: string[];
  updatedBy: string | null; createdAt: string | null; updatedAt: string | null;
}
interface GovItem {
  id: string; position: number; itemKind: string;
  customizationVersionId: string | null; customizationVersionNo: number | null;
  viewCandidateRef: unknown; capabilityManifestId: string | null; artifactDigest: string;
}
interface GovDecision {
  id: string; round: number; kind: string; decision: string; deciderId: string;
  comment: string | null; createdAt: string;
}
interface GovReceipt {
  id: string; round: number; result: string; configDigest: string;
  isolationAttestation: Record<string, unknown> | null; createdAt: string;
}
interface GovDeployment { id: string; outcome: string; failureReason: string | null; createdAt: string }
interface GovRequest {
  id: string; appId: string; requestType: string; title: string; purpose: string;
  status: GovStatus; applicantId: string; templateVersionId: string | null;
  baseAppVersion: string; currentDecisionRound: number;
  approvalBinding: Record<string, string | null> | null; attentionReason: string | null;
  createdAt: string; updatedAt: string;
  candidateSetDigest?: string;
  items?: GovItem[]; decisions?: GovDecision[]; testReceipts?: GovReceipt[];
  deployments?: GovDeployment[];
  manifest?: { id: string; manifest: unknown; manifestDigest: string } | null;
}
interface GovTemplateVersion { id: string; version: number; contentDigest: string; createdAt: string }
interface GovTemplate {
  id: string; name: string; purpose: string; scopeNote: string; status: string;
  versions: GovTemplateVersion[];
}
interface GovExemption {
  appId: string; reason: string; exemptedBy: string;
  revokedBy: string | null; revokedAt: string | null; createdAt: string;
}

const tenantBase = '/tenant/customization-governance';

// The applicant-side isolation attestation for the T7 test run: the
// six applicant-confirmed items of brief 3.5. The seventh item
// (content matches candidate) is set by the server after digest
// verification and is never taken from the caller.
const ATTESTATION = {
  noProductionRecords: true,
  noProductionSecrets: true,
  notificationsBlocked: true,
  webhooksBlockedOrTestTargets: true,
  permissionsIsolatedOnly: true,
  deploymentIsSeparateAction: true,
};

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
    } catch (cause) { setUnavailable(true); setError(message(cause)); return; }
    // The template list additionally requires the tenant switch; its
    // failure must not hide the settings form (the switch is enabled
    // from that very form).
    try {
      setTemplates(await api<GovTemplate[]>(tenantBase + '/templates', session.token));
    } catch { setTemplates([]); }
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
        mandatory: form.has('mandatory'),
        reviewerPool: split(form.get('reviewerPool')),
        approverPool: split(form.get('approverPool')),
      }));
      setSettings(next); setNotice(t('govSaved')); await refresh();
    } catch (cause) { setError(message(cause)); }
  }

  async function createTemplate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(''); setNotice('');
    const form = event.currentTarget; const data = new FormData(form);
    try {
      await api(tenantBase + '/templates', session.token, json('POST', {
        name: String(data.get('name')),
        purpose: String(data.get('purpose')),
        scopeNote: String(data.get('scopeNote')),
      }));
      form.reset(); await refresh(); setNotice(t('govSaved'));
    } catch (cause) { setError(message(cause)); }
  }

  async function addTemplateVersion(template: GovTemplate, definitionText: string) {
    setError(''); setNotice('');
    try {
      const definition = JSON.parse(definitionText || '{}') as {
        capabilityManifest?: unknown; itemsSnapshot?: unknown;
      };
      await api(tenantBase + '/templates/' + template.id + '/versions', session.token,
        json('POST', {
          capabilityManifest: definition.capabilityManifest,
          itemsSnapshot: definition.itemsSnapshot,
        }));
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
          <option value="STANDARD">{t('govModeStandard')}</option>
          <option value="SMALL_TENANT">{t('govModeSmallTenant')}</option>
        </select>
      </label>
      <label className="inline"><input type="checkbox" name="mandatory" defaultChecked={settings.mandatory} /> {t('govMandatory')}</label>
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
      <label>{t('govTemplatePurpose')}<input name="purpose" required /></label>
      <label>{t('govTemplateScope')}<input name="scopeNote" required /></label>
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
  const [definition, setDefinition] = useState('{"capabilityManifest":{},"itemsSnapshot":[]}');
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
  const base = appPath(app.id) + '/customization/governance';
  const [visible, setVisible] = useState<boolean | null>(null);
  const [requests, setRequests] = useState<GovRequest[]>([]);
  const [templates, setTemplates] = useState<GovTemplate[]>([]);
  const [exemption, setExemption] = useState<GovExemption | null>(null);
  const [selected, setSelected] = useState<GovRequest | null>(null);
  const [comment, setComment] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function refresh() {
    let rows: GovRequest[];
    try {
      rows = await api<GovRequest[]>(base + '/requests', session.token);
    } catch { setVisible(false); return; }
    setVisible(true);
    setRequests(rows);
    // Templates (for the seed select) and exemptions are best-effort:
    // both need governance-role reads the applicant may not hold.
    try {
      setTemplates(await api<GovTemplate[]>(tenantBase + '/templates', session.token));
    } catch { setTemplates([]); }
    try {
      const exemptions = await api<GovExemption[]>(tenantBase + '/exemptions', session.token);
      setExemption(exemptions.find((entry) => entry.appId === app.id && !entry.revokedAt) ?? null);
    } catch { setExemption(null); }
  }
  useEffect(() => { void refresh(); }, [app.id]);

  if (visible !== true) return null;

  async function open(request: GovRequest) {
    setError('');
    try {
      setSelected(await api<GovRequest>(base + '/requests/' + request.id, session.token));
    } catch (cause) { setError(message(cause)); }
  }

  async function act(suffix: string, body?: Record<string, unknown>) {
    if (!selected) return;
    setError(''); setNotice('');
    try {
      const next = await api<GovRequest>(base + '/requests/' + selected.id + suffix,
        session.token, json('POST', body ?? {}));
      setSelected(next);
      setRequests(await api<GovRequest[]>(base + '/requests', session.token));
      setNotice(t('govSaved'));
    } catch (cause) { setError(message(cause)); }
  }

  async function createRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(''); setNotice('');
    const form = event.currentTarget; const data = new FormData(form);
    const requestType = String(data.get('requestType'));
    const payloadText = String(data.get('payload') || '').trim();
    const manifestText = String(data.get('manifest') || '').trim();
    try {
      const items: Record<string, unknown>[] = [];
      const resourceId = String(data.get('resourceId') || '').trim();
      if (requestType === 'JS_CSS' || (requestType === 'BUNDLED' && resourceId)) {
        items.push({
          kind: 'CUSTOMIZATION_VERSION',
          resourceId,
          version: Number(data.get('resourceVersion')),
        });
      }
      if (requestType === 'CUSTOM_VIEW') {
        items.push({ kind: 'CUSTOM_VIEW_CANDIDATE', viewCandidate: JSON.parse(payloadText || '{}') });
      }
      if (requestType === 'CAPABILITY' || (requestType === 'BUNDLED' && manifestText)) {
        items.push({ kind: 'CAPABILITY_MANIFEST' });
      }
      const templateVersionId = String(data.get('templateVersionId') || '').trim();
      const created = await api<GovRequest>(base + '/requests', session.token, json('POST', {
        requestType,
        title: String(data.get('title')),
        purpose: String(data.get('purpose')),
        templateVersionId: templateVersionId === '' ? undefined : templateVersionId,
        manifest: manifestText ? JSON.parse(manifestText) as unknown : undefined,
        items: templateVersionId === '' && items.length > 0 ? items : undefined,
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
          json('POST', { appId: app.id, reason: 'UI' })));
      }
      setNotice(t('govSaved'));
    } catch (cause) { setError(message(cause)); }
  }

  const detail = selected;
  const decisionComment = comment.trim() === '' ? undefined : comment.trim();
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
      <label>{t('govRequestPurpose')}<input name="purpose" required /></label>
      <label>{t('govItemKind')}
        <select name="requestType">
          <option value="JS_CSS">{t('govTypeJsCss')}</option>
          <option value="CUSTOM_VIEW">{t('govTypeCustomView')}</option>
          <option value="CAPABILITY">{t('govTypeCapability')}</option>
          <option value="BUNDLED">{t('govTypeBundled')}</option>
        </select>
      </label>
      <label>{t('govResourceId')}<input name="resourceId" /></label>
      <label>{t('govResourceVersion')}<input name="resourceVersion" type="number" min={1} /></label>
      <label>{t('govPayload')}<textarea name="payload" rows={3} /></label>
      <label>{t('govManifest')}<textarea name="manifest" rows={3} /></label>
      <label>{t('govTemplate')}
        <select name="templateVersionId"><option value="">{t('govTemplateNone')}</option>
          {templates.filter((entry) => entry.status === 'ACTIVE')
            .flatMap((entry) => entry.versions.map((version) => (
              <option key={version.id} value={version.id}>{entry.name} · v{version.version}</option>
            )))}
        </select>
      </label>
      <button type="submit">{t('govRequestCreate')}</button>
    </form>
    <ul className="plain">{requests.map((request) => <li key={request.id} className="stack">
      <div className="inline spread">
        <button type="button" onClick={() => void open(request)}>{request.title}</button>
        <span className="muted">{t(('govStatus_' + request.status) as never)}</span>
      </div>
      {request.attentionReason && <p className="muted">{request.attentionReason}</p>}
    </li>)}</ul>
    {detail && <div className="stack">
      <h4>{detail.title} — {t(('govStatus_' + detail.status) as never)}</h4>
      {detail.attentionReason && <p role="alert" className="error">{detail.attentionReason}</p>}
      <ul className="plain">{(detail.items ?? []).map((item) => <li key={item.id}>
        <code>{item.itemKind}</code> <span className="muted">{item.artifactDigest.slice(0, 16)}…</span></li>)}</ul>
      {detail.approvalBinding && <p className="muted">{t('govBinding')}: <code>
        {Object.values(detail.approvalBinding).map((value) => String(value ?? '—').slice(0, 12)).join(' · ')}</code></p>}
      <label>{t('govComment')}<input value={comment} onChange={(event) => setComment(event.target.value)} /></label>
      <div className="inline">
        {(detail.status === 'DRAFT' || detail.status === 'CHANGES_REQUESTED'
          || detail.status === 'APPROVAL_INVALIDATED') && <>
          <button type="button" onClick={() => void act('/submit')}>{t('govSubmit')}</button></>}
        {detail.status === 'IN_REVIEW' && <>
          <button type="button" onClick={() => void act('/review', { decision: 'PASS' })}>{t('govReviewPass')}</button>
          <button type="button" onClick={() => void act('/review', { decision: 'REQUEST_CHANGES', comment: decisionComment })}>{t('govReturn')}</button>
          <button type="button" onClick={() => void act('/review', { decision: 'REJECT', comment: decisionComment })}>{t('govReject')}</button></>}
        {detail.status === 'REVIEW_PASSED' && <>
          <button type="button" onClick={() => void act('/test-runs', { attestation: ATTESTATION })}>{t('govRunTests')}</button></>}
        {detail.status === 'TEST_PASSED' && <>
          <button type="button" onClick={() => void act('/approval', { decision: 'APPROVE' })}>{t('govApprove')}</button>
          <button type="button" onClick={() => void act('/approval', { decision: 'REQUEST_CHANGES', comment: decisionComment })}>{t('govReturn')}</button>
          <button type="button" onClick={() => void act('/approval', { decision: 'REJECT', comment: decisionComment })}>{t('govReject')}</button></>}
        {detail.status === 'APPROVED' && <button type="button"
          onClick={() => void act('/deploy')}>{t('govDeploy')}</button>}
        {!['DEPLOYED', 'REJECTED', 'WITHDRAWN'].includes(detail.status) && <>
          <button type="button" onClick={() => void act('/withdraw')}>{t('govWithdraw')}</button></>}
      </div>
      <ul className="plain">{(detail.decisions ?? []).map((decision) => <li key={decision.id} className="muted">
        {decision.kind} · {decision.decision} · round {decision.round} · {decision.createdAt}</li>)}
        {(detail.testReceipts ?? []).map((receipt) => <li key={receipt.id} className="muted">
          TEST · round {receipt.round} · {receipt.result} · {receipt.createdAt}</li>)}
        {(detail.deployments ?? []).map((deployment) => <li key={deployment.id} className="muted">
          DEPLOY · {deployment.outcome} · {deployment.createdAt}</li>)}</ul>
    </div>}
  </section>;
}
