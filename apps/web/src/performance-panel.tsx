// BATCH3-C X-W3: tenant performance panel (Directory > Performance).
// Data: GET /tenant/performance over the X-W8 metering store extended
// with response durations. Host CPU / memory are platform operations
// data and are never shown here (docs/performance.md).
import { useEffect, useState } from 'react';
import { api, memberHourCycle, message, type Session } from './api';
import { useLanguage } from './i18n';

interface PerformanceReply {
  meta: {
    meteringCoverageStart: string | null;
    meteringStatus: 'ok' | 'partial' | 'unknown';
    granularity: 'minute' | 'hour';
    from: string; to: string;
  };
  series: {
    bucketStart: string; total: string; succeeded: string; failed: string; throttled: string;
    avgMs: number; maxMs: number; loadIndex: number;
  }[];
  apps: {
    appId: string; name: string; total: string; failed: string; throttled: string;
    failureRatePercent: number; avgMs: number; maxMs: number; p95Ms: number | null; sharePercent: number;
  }[];
  distribution: {
    buckets: { upperBoundMs: number | null; count: string }[];
    total: string; avgMs: number; maxMs: number;
    p50Ms: number | null; p90Ms: number | null; p95Ms: number | null; p99Ms: number | null;
  };
  hints: {
    code: 'slow-app' | 'failing-app' | 'high-p95' | 'dominant-app';
    appId: string | null; appName: string | null;
    values: Record<string, string | number>;
  }[];
}

export function PerformancePanel({ session }: { session: Session }) {
  const { t } = useLanguage();
  const { token, profile } = session;
  const [range, setRange] = useState<'24h' | '7d'>('24h');
  const [data, setData] = useState<PerformanceReply>();
  const [error, setError] = useState('');
  useEffect(() => {
    const to = new Date();
    const from = new Date(to.getTime() - (range === '24h' ? 24 : 7 * 24) * 3_600_000);
    const granularity = range === '24h' ? 'minute' : 'hour';
    void api<PerformanceReply>(
      `/tenant/performance?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}&granularity=${granularity}`,
      token,
    ).then(setData).catch((error) => setError(message(error)));
  }, [range, token]);
  const hintText = (hint: PerformanceReply['hints'][number]) => {
    const values = Object.fromEntries(
      Object.entries(hint.values).map(([key, value]) => [key, String(value)]),
    );
    switch (hint.code) {
      case 'slow-app': return t('b3cHintSlowApp', values);
      case 'failing-app': return t('b3cHintFailingApp', values);
      case 'high-p95': return t('b3cHintHighP95', values);
      case 'dominant-app': return t('b3cHintDominantApp', values);
    }
  };
  return <div className="stack">
    <h2>{t('b3cPerformance')}</h2>
    <p className="muted">{t('b3cPerformanceIntro')}</p>
    <div className="inline" role="tablist" aria-label={t('b3cPerformance')}>
      <button type="button" role="tab" aria-selected={range === '24h'} onClick={() => setRange('24h')}>{t('b3cLast24Hours')}</button>
      <button type="button" role="tab" aria-selected={range === '7d'} onClick={() => setRange('7d')}>{t('b3cLast7Days')}</button>
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {data && <>
      {data.meta.meteringStatus === 'unknown' && <p className="muted">{t('b3cMeteringUnknown')}</p>}
      {data.meta.meteringStatus === 'partial' && <p className="muted">{t('b3cMeteringPartial')}</p>}
      <table className="portal-table">
        <thead><tr>
          <th>{data.meta.granularity === 'minute' ? t('b3cGranularityMinute') : t('b3cGranularityHour')}</th>
          <th>{t('b3cRequests')}</th><th>{t('b3cAvgMs')}</th><th>{t('b3cMaxMs')}</th><th>{t('b3cLoadIndex')}</th>
        </tr></thead>
        <tbody>{data.series.slice(-60).map((point) => <tr key={point.bucketStart}>
          <td>{new Date(point.bucketStart).toLocaleString('ja-JP', { timeZone: profile.timeZone, hourCycle: memberHourCycle(profile.timeFormat) })}</td>
          <td>{point.total}</td><td>{point.avgMs}</td><td>{point.maxMs}</td><td>{point.loadIndex}</td>
        </tr>)}</tbody>
      </table>
      <h3>{t('f1Applications')}</h3>
      <table className="portal-table">
        <thead><tr>
          <th>{t('f1Name')}</th><th>{t('b3cRequests')}</th><th>{t('b3cAvgMs')}</th>
          <th>{t('b3cFailureRate')}</th><th>P95</th><th>{t('b3cShare')}</th>
        </tr></thead>
        <tbody>{data.apps.map((app) => <tr key={app.appId}>
          <td>{app.name}</td><td>{app.total}</td><td>{app.avgMs}</td>
          <td>{app.failureRatePercent}%</td><td>{app.p95Ms ?? '—'}</td><td>{app.sharePercent}%</td>
        </tr>)}</tbody>
      </table>
      <h3>{t('b3cDistribution')}</h3>
      <p>{t('b3cPercentile')}: P50 {data.distribution.p50Ms ?? '—'} / P90 {data.distribution.p90Ms ?? '—'} / P95 {data.distribution.p95Ms ?? '—'} / P99 {data.distribution.p99Ms ?? '—'}</p>
      <table className="portal-table">
        <thead><tr><th>≤ ms</th><th>{t('b3cRequests')}</th></tr></thead>
        <tbody>{data.distribution.buckets.map((bucket, index) => <tr key={index}>
          <td>{bucket.upperBoundMs ?? '∞'}</td><td>{bucket.count}</td>
        </tr>)}</tbody>
      </table>
      <h3>{t('b3cHints')}</h3>
      {data.hints.length ? <ul className="plain stack">{data.hints.map((hint, index) =>
        <li className="panel" key={index}><strong>{hint.appName ?? ''}</strong> {hintText(hint)}</li>)}
      </ul> : <p className="muted">{t('b3cNoHints')}</p>}
    </>}
  </div>;
}
