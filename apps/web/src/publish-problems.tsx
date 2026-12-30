import { useLanguage, type MessageKey } from './i18n';

/**
 * Perfection 20261230 A3: ONE structured presentation for publish
 * outcomes, shared by the form designer and the app settings page.
 * The API already returns recordNo / field name / reason per problem;
 * until now the designer rendered only `reason` and settings dumped
 * the whole body as raw JSON. Neither may happen any more: every
 * problem renders as record number + field display name + a
 * user-language reason, warnings (A1 missing-required) render in
 * their own section, skipped dependencies render as a list, and the
 * recycle-bin exclusion is stated as a count.
 */
export type PublishProblem = {
  recordNo?: string;
  fieldId?: string;
  field?: string;
  fieldName?: string;
  reason?: string;
  message?: string;
  dependency?: string;
  value?: string | null;
};

const REASON_LABELS: Record<string, MessageKey> = {
  'required': 'publishReasonRequired',
  'incompatible value': 'publishReasonIncompatible',
};

export function PublishProblemsReport({ problems, warnings, skippedDependencies, softDeletedRecords }: {
  problems?: PublishProblem[];
  warnings?: PublishProblem[];
  skippedDependencies?: string[];
  softDeletedRecords?: number;
}) {
  const { t } = useLanguage();
  const renderProblem = (problem: PublishProblem, index: number) => {
    const fieldName = problem.field ?? problem.fieldName;
    const reason = problem.reason
      ? (REASON_LABELS[problem.reason] ? t(REASON_LABELS[problem.reason]) : problem.reason)
      : problem.message;
    return <li key={index}>
      {problem.recordNo && <>{t('publishProblemRecord', { no: problem.recordNo })} </>}
      {fieldName && <>{t('publishProblemField', { field: fieldName })} </>}
      {reason}
      {problem.dependency && <>（{problem.dependency}）</>}
    </li>;
  };
  const hasProblems = (problems?.length ?? 0) > 0;
  const hasWarnings = (warnings?.length ?? 0) > 0;
  const hasSkipped = (skippedDependencies?.length ?? 0) > 0;
  if (!hasProblems && !hasWarnings && !hasSkipped && !softDeletedRecords) return null;
  return <div className="stack publish-problems">
    {hasProblems && <details open className="notice">
      <summary>{t('publishReportSummary')}</summary>
      <ul className="plain">{problems!.map(renderProblem)}</ul>
    </details>}
    {hasWarnings && <details open className="notice">
      <summary>{t('publishWarningsSummary')}</summary>
      <ul className="plain">{warnings!.map(renderProblem)}</ul>
    </details>}
    {hasSkipped && <details open className="notice">
      <summary>{t('publishSkippedSummary')}</summary>
      <ul className="plain">{skippedDependencies!.map((item, index) => <li key={index}>{item}</li>)}</ul>
    </details>}
    {softDeletedRecords ? <p className="muted">{t('publishSoftDeletedNote', { count: softDeletedRecords })}</p> : null}
  </div>;
}
