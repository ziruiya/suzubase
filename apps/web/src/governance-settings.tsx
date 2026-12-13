import { useLanguage, type MessageKey } from './i18n';
import { useEffect, useState } from 'react';
import { formatMemberTimestamp, api, json, message, type Session } from './api';

// B2-D X-W2: application governance administration (Directory tab).
// Shows the latest analysis run, per-application fact metrics and
// governance scores, the violation lifecycle list (with acknowledge),
// the effective rule set, and a per-application trend. All data comes
// from /api/v1/governance (tenant administrators only).

interface RunView {
  id: string; trigger: string; status: string; startedAt: string | null;
  finishedAt: string | null; createdAt: string; analyzerVersion: string;
  rulesVersion: string | null; principal: string;
  coverage: { appsTotal: number; appsAnalyzed: number; failures: { appId: string; error: string }[] } | null;
}
interface Overview {
  latestRun: RunView | null; latestCompletedRun: RunView | null;
  activeViolations: number; violationsBySeverity: Record<string, number>;
  violationsByStatus: Record<string, number>; ruleCount: number;
  analyzerVersion: string; scoringVersion: string;
}
interface AppResult {
  appId: string; name: string; spaceId: string | null;
  metrics: Record<string, unknown>;
  scores: { scoringVersion: string; dimensions: Record<string, number> };
  activeViolations: number; analyzedAt: string;
}
interface Violation {
  id: string; ruleCode: string; appId: string; status: string; severity: string;
  firstSeenAt: string; lastSeenAt: string; resolvedAt: string | null;
}
interface Rule {
  code: string; name: string; enabled: boolean; severity: string;
  preset: boolean; overridden: boolean;
}
interface TrendPoint {
  runId: string; analyzedAt: string;
  scores: Record<string, number> | null; recordCount: number | null; fieldCount: number | null;
}

const DIMENSIONS = [
  'structureComplexity', 'dataScale', 'permissionComplexity', 'externalIntegration',
  'customizationDegree', 'dependencyComplexity', 'maintenanceActivity',
] as const;
const DIM_LABELS: Record<(typeof DIMENSIONS)[number], MessageKey> = {
  structureComplexity: 'b2dGovDim_structureComplexity',
  dataScale: 'b2dGovDim_dataScale',
  permissionComplexity: 'b2dGovDim_permissionComplexity',
  externalIntegration: 'b2dGovDim_externalIntegration',
  customizationDegree: 'b2dGovDim_customizationDegree',
  dependencyComplexity: 'b2dGovDim_dependencyComplexity',
  maintenanceActivity: 'b2dGovDim_maintenanceActivity',
};

export function GovernancePanel({ session }: { session: Session }) {
  const { t } = useLanguage();
  const { token } = session;
  const [overview, setOverview] = useState<Overview>();
  const [apps, setApps] = useState<AppResult[]>([]);
  const [violations, setViolations] = useState<Violation[]>([]);
  const [rules, setRules] = useState<Rule[]>([]);
  const [detail, setDetail] = useState<{ name: string; trend: TrendPoint[] }>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function refresh() {
    const [nextOverview, nextApps, nextViolations, nextRules] = await Promise.all([
      api<Overview>('/api/v1/governance/overview', token),
      api<{ apps: AppResult[] }>('/api/v1/governance/apps', token),
      api<{ violations: Violation[] }>('/api/v1/governance/violations', token),
      api<{ rules: Rule[] }>('/api/v1/governance/rules', token),
    ]);
    setOverview(nextOverview);
    setApps(nextApps.apps);
    setViolations(nextViolations.violations);
    setRules(nextRules.rules);
  }
  useEffect(() => { void refresh().catch((error) => setError(message(error))); }, [token]);

  async function run(operation: () => Promise<unknown>) {
    setError(''); setNotice('');
    try {
      await operation();
      await refresh();
      setNotice(t('b2dGovSaved'));
    } catch (error) {
      setError(message(error));
    }
  }

  async function showDetail(app: AppResult) {
    setError('');
    try {
      const reply = await api<{ app: { name: string }; trend: TrendPoint[] }>(
        '/api/v1/governance/apps/' + app.appId, token);
      setDetail({ name: reply.app.name, trend: reply.trend });
    } catch (error) {
      setError(message(error));
    }
  }

  const runView = overview?.latestCompletedRun ?? overview?.latestRun;
  return <div className="stack">
    {notice && <p role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    <fieldset className="panel stack">
      <legend>{t('b2dGovOverview')}</legend>
      {runView
        ? <p>{t('b2dGovLatestRun')}: {runView.status}
          {runView.finishedAt ? ` · ${formatMemberTimestamp(runView.finishedAt, session.profile)}` : ''}
          {runView.coverage ? ` · ${runView.coverage.appsAnalyzed}/${runView.coverage.appsTotal}` : ''}</p>
        : <p>{t('b2dGovNoRun')}</p>}
      <p>{t('b2dGovActiveViolations')}: {overview?.activeViolations ?? 0}
        {overview && Object.entries(overview.violationsBySeverity).map(([severity, count]) =>
          <span key={severity}> · {severity}: {count}</span>)}</p>
      <button type="button" onClick={() => void run(() =>
        api('/api/v1/governance/analysis-runs', token, json('POST', {})))}>
        {t('b2dGovRunNow')}</button>
    </fieldset>
    <fieldset className="panel stack">
      <legend>{t('b2dGovApps')}</legend>
      <table>
        <thead><tr>
          <th>{t('b2dGovApp')}</th>
          {DIMENSIONS.map((dimension) => <th key={dimension}>{t(DIM_LABELS[dimension])}</th>)}
          <th>{t('b2dGovRecords')}</th><th>{t('b2dGovViolations')}</th>
        </tr></thead>
        <tbody>{apps.map((app) => <tr key={app.appId}>
          <td><button type="button" onClick={() => void showDetail(app)}>{app.name}</button></td>
          {DIMENSIONS.map((dimension) => <td key={dimension}>{app.scores.dimensions[dimension] ?? '-'}</td>)}
          <td>{String(app.metrics.recordCount ?? '-')}</td>
          <td>{app.activeViolations}</td>
        </tr>)}</tbody>
      </table>
      {detail && <div className="stack">
        <h3>{detail.name} — {t('b2dGovTrend')}</h3>
        <table>
          <thead><tr><th>{t('b2dGovAnalyzedAt')}</th>
            {DIMENSIONS.map((dimension) => <th key={dimension}>{t(DIM_LABELS[dimension])}</th>)}
            <th>{t('b2dGovRecords')}</th></tr></thead>
          <tbody>{detail.trend.map((point) => <tr key={point.runId}>
            <td>{formatMemberTimestamp(point.analyzedAt, session.profile)}</td>
            {DIMENSIONS.map((dimension) => <td key={dimension}>{point.scores?.[dimension] ?? '-'}</td>)}
            <td>{point.recordCount ?? '-'}</td>
          </tr>)}</tbody>
        </table>
      </div>}
    </fieldset>
    <fieldset className="panel stack">
      <legend>{t('b2dGovViolations')}</legend>
      <table>
        <thead><tr>
          <th>{t('b2dGovRule')}</th><th>{t('b2dGovSeverity')}</th><th>{t('b2dGovStatus')}</th>
          <th>{t('b2dGovFirstSeen')}</th><th>{t('b2dGovLastSeen')}</th><th></th>
        </tr></thead>
        <tbody>{violations.map((violation) => <tr key={violation.id}>
          <td>{violation.ruleCode}</td><td>{violation.severity}</td><td>{violation.status}</td>
          <td>{formatMemberTimestamp(violation.firstSeenAt, session.profile)}</td>
          <td>{formatMemberTimestamp(violation.lastSeenAt, session.profile)}</td>
          <td>{violation.status === 'open' && <button type="button" onClick={() => void run(() =>
            api('/api/v1/governance/violations/' + violation.id + '/acknowledge', token, json('POST', {})))}>
            {t('b2dGovAcknowledge')}</button>}</td>
        </tr>)}</tbody>
      </table>
    </fieldset>
    <fieldset className="panel stack">
      <legend>{t('b2dGovRules')}</legend>
      <table>
        <thead><tr>
          <th>{t('b2dGovRule')}</th><th>{t('b2dGovSeverity')}</th>
          <th>{t('b2dGovEnabled')}</th><th>{t('b2dGovKind')}</th>
        </tr></thead>
        <tbody>{rules.map((rule) => <tr key={rule.code}>
          <td>{rule.code}</td><td>{rule.severity}</td>
          <td>{rule.enabled ? '✓' : '—'}</td>
          <td>{rule.preset ? (rule.overridden ? t('b2dGovOverridden') : t('b2dGovPreset')) : t('b2dGovCustom')}</td>
        </tr>)}</tbody>
      </table>
    </fieldset>
  </div>;
}
