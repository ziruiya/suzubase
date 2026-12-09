import { useLanguage, type Translate } from './i18n';

// Track C (A2): side-by-side permission comparison for one identity x record.
// States are three-valued: allowed / denied / indeterminate. Indeterminate is
// rendered as a warning with object, reason and next step — never with a
// success colour or a check mark.
export type CompareState = 'allowed' | 'denied' | 'indeterminate';
export type CompareRow = {
  key: string; scope: 'app' | 'record'; action: string;
  published: CompareState; draft: CompareState; changed: boolean;
  matchedPublished: string[]; matchedDraft: string[];
};
export type IndeterminateItem = { scope: string; action?: string; object: string; reason: string; nextStep: string };
export type CompareResult = {
  targetUserId: string; recordId: string | null;
  publishedVersion?: number; draftVersion?: number;
  rows: CompareRow[];
  indeterminate: { published?: IndeterminateItem[]; draft: IndeterminateItem[] };
  summary: {
    canViewRecord: { published: CompareState; draft: CompareState };
    canCreate: { published: CompareState; draft: CompareState };
    changedForTarget: boolean;
  };
};

function stateLabel(state: CompareState, action: string, t: Translate) {
  if (state === 'indeterminate') return t('tcIndeterminate');
  if (action === 'view') return state === 'allowed' ? t('tcCompareView') : t('tcCompareNotView');
  if (action === 'create') return state === 'allowed' ? t('tcCompareCreate') : t('tcCompareNotCreate');
  return state === 'allowed' ? t('tcCompareEdit') : t('tcCompareNotEdit');
}

export function PermissionCompare({ result, targetLabel, isManager }: {
  result: CompareResult; targetLabel: string; isManager: boolean;
}) {
  const { t } = useLanguage();
  const mainRows = result.rows.filter(({ key }) => ['record.view', 'app.create', 'record.edit'].includes(key));
  const changedRows = result.rows.filter(({ changed }) => changed);
  return <section className="stack permission-compare" aria-label={t('tcCompareTitle')}>
    <dl className="stack compare-summary">
      <div><dt>{t('tcSummaryCanCreate')}</dt><dd>{stateLabel(result.summary.canCreate.draft, 'create', t)}</dd></div>
      <div><dt>{t('tcSummaryCanView')}</dt><dd>{stateLabel(result.summary.canViewRecord.draft, 'view', t)}</dd></div>
      <div><dt>{t('tcSummaryWhoChanges')}</dt><dd>{result.summary.changedForTarget ? targetLabel : t('tcSummaryNoChange')}</dd></div>
    </dl>
    <div className="inline compare-columns">
      <table>
        <caption>{t('tcComparePublished')}</caption>
        <tbody>{mainRows.map((row) => <tr key={row.key}>
          <th>{row.key}</th>
          <td data-state={row.published}>{stateLabel(row.published, row.action, t)}</td>
        </tr>)}</tbody>
      </table>
      <table>
        <caption>{t('tcCompareDraft')}</caption>
        <tbody>{mainRows.map((row) => <tr key={row.key} className={row.changed ? 'compare-changed' : undefined}>
          <th>{row.key}{row.changed && <> <mark>{t('tcCompareChanged')}</mark></>}</th>
          <td data-state={row.draft}>{stateLabel(row.draft, row.action, t)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    {[...(result.indeterminate.published ?? []).map((item) => ({ ...item, side: 'published' as const })),
      ...result.indeterminate.draft.map((item) => ({ ...item, side: 'draft' as const }))].map((item, index) => <div key={index} className="warning" role="alert" data-testid="compare-indeterminate" data-state="indeterminate">
      <p><strong>{t('tcIndeterminate')}</strong>：{item.object}（{item.reason}）</p>
      <p>{t('tcIndeterminateNext')}</p>
    </div>)}
    {isManager && changedRows.length > 0 && <details>
      <summary>{t('tcRuleDetails')}</summary>
      <ul className="plain">{changedRows.map((row) => <li key={row.key}>
        {row.key}：{row.matchedPublished.join(', ') || '—'} → {row.matchedDraft.join(', ') || '—'}
      </li>)}</ul>
    </details>}
    {!isManager && changedRows.some(({ draft }) => draft === 'denied') && <p>{t('tcCompareDeniedPlain')}</p>}
  </section>;
}
