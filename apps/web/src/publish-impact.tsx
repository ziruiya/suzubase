import { useState } from 'react';
import { useLanguage } from './i18n';

// Track C (A3): the four-section publish impact statement. The
// "could not verify" section lives in the main area on purpose — it is
// never folded away. Blocking unknowns disable the confirm button.
export type ImpactUnknown = { id: string; level: 'blocking' | 'low'; category: string; message: string; object?: string };
export type PublishImpactData = {
  baseVersion: number; draftVersion?: number | null; impactDigest?: string | null;
  hasDraft: boolean; permissionChanged: boolean;
  changes: { kind: string; name?: string; previousName?: string; optionLabel?: string; labelOnly?: boolean }[];
  affected: {
    recordsTotal: number;
    dataMigration?: boolean;
    removedOptionUsage: { name: string; optionLabel: string; recordCount: number }[];
    removedFieldValues: { name: string; recordCount: number }[];
    referencedOnly: { name: string; referencedBy: string[] }[];
    losingAccessCount: number;
  };
  unchanged: string[];
  unknowns: ImpactUnknown[];
  hasBlockingUnknowns: boolean; noImpact: boolean;
};

// Batch 1 segment B (P2-01): a publish refused with 409
// unacknowledgedUnknowns hands the exact list back; the panel names each
// still-unconfirmed item (never only an error code) and marks its row.
export function PublishImpactPanel({ impact, shareColleagues, onShareChange, onConfirm, onCancel, busy, unacknowledged = [] }: {
  impact: PublishImpactData;
  shareColleagues: boolean;
  onShareChange: (value: boolean) => void;
  onConfirm: (acknowledged: string[]) => void;
  onCancel: () => void;
  busy: boolean;
  unacknowledged?: ImpactUnknown[];
}) {
  const { t } = useLanguage();
  const [acknowledged, setAcknowledged] = useState<string[]>([]);
  const low = impact.unknowns.filter(({ level }) => level === 'low');
  const ready = !impact.hasBlockingUnknowns && low.every(({ id }) => acknowledged.includes(id));
  const refusedIds = new Set(unacknowledged.map(({ id }) => id));
  return <section className="stack publish-impact" aria-label={t('tcImpactTitle')}>
    <h3>{t('tcImpactTitle')}</h3>
    <section>
      <h4>{t('tcImpactChanges')}</h4>
      {impact.changes.length === 0 ? <p>{t('tcImpactNone')}</p>
        : <ul className="plain">{impact.changes.map((change, index) => <li key={index}>
          {change.kind}{change.name ? `：${change.name}` : ''}{change.previousName ? `（${change.previousName}）` : ''}{change.optionLabel ? `「${change.optionLabel}」` : ''}
        </li>)}</ul>}
    </section>
    <section>
      <h4>{t('tcImpactAffected')}</h4>
      <ul className="plain">
        <li>{t('tcImpactRecordsTotal', { count: impact.affected.recordsTotal })}</li>
        {impact.affected.removedOptionUsage.map((item, index) => <li key={'o' + index}>{item.name}「{item.optionLabel}」：{item.recordCount}</li>)}
        {impact.affected.removedFieldValues.map((item, index) => <li key={'f' + index}>{item.name}：{item.recordCount}</li>)}
        {impact.affected.referencedOnly.map((item, index) => <li key={'r' + index}>{item.name} ← {item.referencedBy.join(', ')}</li>)}
        {impact.affected.losingAccessCount > 0 && <li>{t('tcImpactLosingAccess', { count: impact.affected.losingAccessCount })}</li>}
        {impact.affected.dataMigration && <li data-testid="impact-data-migration">{t('tcImpactDataMigration')}</li>}
      </ul>
    </section>
    <section>
      <h4>{t('tcImpactUnchanged')}</h4>
      <ul className="plain">{impact.unchanged.map((item) => <li key={item}>{item}</li>)}</ul>
    </section>
    <section className="impact-unknowns">
      <h4>{t('tcImpactUnknowns')}</h4>
      {unacknowledged.length > 0 && <div className="error" role="alert" data-testid="impact-unacknowledged">
        <p>{t('tcImpactUnacknowledged', { count: unacknowledged.length })}</p>
        <ul className="plain">{unacknowledged.map((unknown) => <li key={unknown.id} data-unacknowledged-id={unknown.id}>
          {unknown.object ? <strong>{unknown.object}</strong> : null} {unknown.message}
        </li>)}</ul>
      </div>}
      {impact.unknowns.length === 0 ? <p>{t('tcImpactNone')}</p>
        : <ul className="plain">{impact.unknowns.map((unknown) => <li key={unknown.id} data-unknown-level={unknown.level}
          data-unacknowledged={refusedIds.has(unknown.id) && !acknowledged.includes(unknown.id) ? 'true' : undefined}>
          {unknown.object ? <strong>{unknown.object}</strong> : null} {unknown.message}
          {unknown.level === 'low' && <label className="option">
            <input type="checkbox" checked={acknowledged.includes(unknown.id)}
              onChange={(event) => setAcknowledged((current) => event.target.checked
                ? [...current, unknown.id] : current.filter((id) => id !== unknown.id))} />
            {t('tcImpactAck')}
          </label>}
        </li>)}</ul>}
      {impact.hasBlockingUnknowns && <p className="error" role="alert">{t('tcImpactBlocked')}</p>}
    </section>
    <label className="option">
      <input type="checkbox" checked={shareColleagues} onChange={(event) => onShareChange(event.target.checked)} />
      {t('tcImpactShareColleagues')}
    </label>
    <div className="inline">
      <button type="button" className="primary" disabled={busy || !ready} onClick={() => onConfirm(acknowledged)}>{t('tcImpactConfirm')}</button>
      <button type="button" disabled={busy} onClick={onCancel}>{t('entryCancel')}</button>
    </div>
  </section>;
}
