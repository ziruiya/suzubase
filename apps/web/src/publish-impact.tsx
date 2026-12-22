import { useState } from 'react';
import type { AclConfiguration } from '@suzubase/shared-types';
import { api, json } from './api';
import { useLanguage, type MessageKey } from './i18n';

/** CORE-B1 (contract 4.5/4.7): server-computed audience of a publish --
 * whether the workspace-wide everyone grant will be effective, and
 * whether a members-only space boundary caps it regardless of the ACL. */
export type AudienceSummary = {
  viewEveryone: boolean; createEveryone: boolean; recordViewEveryone: boolean;
  spaceRestricted: boolean; spaceName: string | null;
};

/** Remove exactly the colleague preset rules (app view, app create,
 * record view for everyone) from the OPEN draft. Other rules -- including
 * any other everyone rules an admin added deliberately -- are preserved
 * verbatim. Returns true when the draft changed. */
export async function removeColleaguePresetFromDraft(path: string, token: string): Promise<boolean> {
  const acl = await api<AclConfiguration>(path + '/draft/acl', token);
  const isPreset = (layer: 'app' | 'record', rule: { action: string; subject: { kind: string }; conditions?: unknown[] }) =>
    rule.subject.kind === 'everyone' && (layer === 'app'
      ? rule.action === 'view' || rule.action === 'create'
      : rule.action === 'view' && (rule.conditions?.length ?? 0) === 0);
  const app = acl.app.filter((rule) => !isPreset('app', rule));
  const record = acl.record.filter((rule) => !isPreset('record', rule));
  if (app.length === acl.app.length && record.length === acl.record.length) return false;
  const strip = (rules: { id?: string }[]) => rules.map(({ id: _id, ...rest }) => rest);
  await api(path + '/draft/acl', token, json('PUT', {
    app: strip(app), record: strip(record), field: strip(acl.field),
  }));
  return true;
}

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
  audience?: AudienceSummary;
};

// CORE-B6 (F1): the impact API speaks in machine keys ('field-added',
// 'existing-records', ...); the panel renders human labels for every key
// the API can emit. An unmapped future key falls back to the raw key so
// the panel degrades visibly instead of crashing -- the B6 browser suite
// scans the rendered panel for every current key.
const CHANGE_KIND_LABELS: Record<string, MessageKey> = {
  'field-added': 'tcChangeFieldAdded',
  'field-removed': 'tcChangeFieldRemoved',
  'field-renamed': 'tcChangeFieldRenamed',
  'field-updated': 'tcChangeFieldUpdated',
  'option-added': 'tcChangeOptionAdded',
  'option-removed': 'tcChangeOptionRemoved',
  'option-renamed': 'tcChangeOptionRenamed',
  'option-disabled': 'tcChangeOptionDisabled',
  'option-enabled': 'tcChangeOptionEnabled',
  'required-changed': 'tcChangeRequiredChanged',
  'type-changed': 'tcChangeTypeChanged',
  'formula-changed': 'tcChangeFormulaChanged',
  'lookup-changed': 'tcChangeLookupChanged',
  'related-changed': 'tcChangeRelatedChanged',
  'table-changed': 'tcChangeTableChanged',
  'attributes-changed': 'tcChangeAttributesChanged',
  'unique-changed': 'tcChangeUniqueChanged',
  'acl-changed': 'tcChangeAclChanged',
  'share-colleagues': 'tcChangeShareColleagues',
  'layout-changed': 'tcChangeLayoutChanged',
  'views-changed': 'tcChangeViewsChanged',
  'notifications-changed': 'tcChangeNotificationsChanged',
  'actions-changed': 'tcChangeActionsChanged',
  'categories-changed': 'tcChangeCategoriesChanged',
  'charts-changed': 'tcChangeChartsChanged',
};
const UNCHANGED_LABELS: Record<string, MessageKey> = {
  'existing-records': 'tcUnchangedExistingRecords',
  'charts': 'tcUnchangedCharts',
  'categories': 'tcUnchangedCategories',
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
          {CHANGE_KIND_LABELS[change.kind] ? t(CHANGE_KIND_LABELS[change.kind]) : change.kind}{change.name ? `：${change.name}` : ''}{change.previousName ? `（${change.previousName}）` : ''}{change.optionLabel ? `「${change.optionLabel}」` : ''}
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
      <ul className="plain">{impact.unchanged.map((item) => <li key={item}>{UNCHANGED_LABELS[item] ? t(UNCHANGED_LABELS[item]) : item}</li>)}</ul>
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
    {impact.audience && <section>
      <h4>{t('tcImpactAudience')}</h4>
      {impact.audience.spaceRestricted
        ? <p className="warning" role="alert">{t('tcAudienceSpaceRestricted', { space: impact.audience.spaceName ?? '' })}</p>
        : impact.audience.viewEveryone && impact.audience.createEveryone
          ? <p>{t('tcAudienceEveryone')}</p>
          : <p>{t('tcAudienceCustom')}</p>}
    </section>}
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
