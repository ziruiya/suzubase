import { Fragment, type CSSProperties, type ReactNode } from 'react';
import { type FormLayout } from '@suzubase/shared-types';
import type { Field } from './api';

export function LayoutField({ field }: { field: Field }) {
  const element = field.layoutElement;
  if (!element) return null;
  switch (element.kind) {
    case 'label': return <p>{element.text || field.name}</p>;
    case 'separator': return <hr />;
    case 'blank': return <div className="layout-blank" aria-hidden="true" />;
    case 'group': return <h3>{element.text || field.name}</h3>;
  }
}

export function completeLayout(fields: Field[], layout: FormLayout): FormLayout {
  const assigned = new Set(layout.flatMap(({ cells, groupFieldId }) => [
    ...cells.map(({ fieldId }) => fieldId), ...(groupFieldId ? [groupFieldId] : []),
  ]));
  return [...layout, ...fields.filter(({ fieldId }) => !assigned.has(fieldId)).map(({ fieldId }) =>
    ({ id: fieldId, cells: [{ fieldId, width: 12 as const }] }))];
}

/** B5 (R3 §2.6 / D-11): field types that belong to the 詳細 section of the
 * no-layout fallback — long or composite values that need a full row.
 * Every other type is a 基本情報 field paired two per row. The split is
 * purely type-based; field names are never guessed at. */
const FALLBACK_DETAIL_TYPES = new Set(['table', 'richText', 'multiline', 'attachment', 'related']);

export function FormGrid({ fields, layout, render, fallbackSections, fallbackTrailing }: {
  fields: Field[]; layout: FormLayout; render: (field: Field) => ReactNode;
  /** B5: when set AND the app carries no layout configuration at all
   * (layout is empty), render the R3 §2.6 fallback structure instead of
   * one synthetic full-width row per field: 基本情報 (paired rows) and
   * 詳細 (full-width rows + optional trailing meta). A configured layout
   * stays fully authoritative and this prop has no effect. */
  fallbackSections?: { basic: string; detail: string };
  fallbackTrailing?: ReactNode;
}) {
  const byId = new Map(fields.map((field) => [field.fieldId, field]));
  if (fallbackSections && layout.length === 0) {
    const basic = fields.filter((field) => field.type === 'layout' || !FALLBACK_DETAIL_TYPES.has(field.type));
    const detail = fields.filter((field) => field.type !== 'layout' && FALLBACK_DETAIL_TYPES.has(field.type));
    const rows: ReactNode[] = [];
    let pair: Field[] = [];
    const flush = (key: string) => {
      if (!pair.length) return;
      const cells = pair;
      rows.push(<div className="layout-row" key={key}>{cells.map((field) =>
        <div key={field.fieldId} className="layout-cell" style={{ '--field-width': 6 } as CSSProperties}>
          {render(field)}
        </div>)}
      </div>);
      pair = [];
    };
    basic.forEach((field, index) => {
      if (field.type === 'layout') {
        flush('basic-flush-' + index);
        rows.push(<Fragment key={'layout-' + field.fieldId}><LayoutField field={field} /></Fragment>);
        return;
      }
      pair.push(field);
      if (pair.length === 2) flush('basic-row-' + index);
    });
    flush('basic-tail');
    return <div className="layout-grid stack">
      <h2 className="sb-form-section">{fallbackSections.basic}</h2>
      {rows}
      {(detail.length > 0 || fallbackTrailing) && <>
        <h2 className="sb-form-section">{fallbackSections.detail}</h2>
        {detail.map((field) => <div className="layout-row" key={field.fieldId}>
          <div className="layout-cell" style={{ '--field-width': 12 } as CSSProperties}>
            {render(field)}
          </div>
        </div>)}
        {fallbackTrailing}
      </>}
    </div>;
  }
  const shownGroups = new Set<string>();
  return <div className="layout-grid stack">{completeLayout(fields, layout).map(({ id, cells, groupFieldId }) => {
    const group = groupFieldId && !shownGroups.has(groupFieldId) ? byId.get(groupFieldId) : undefined;
    if (groupFieldId) shownGroups.add(groupFieldId);
    return <Fragment key={id}>
      {group && <LayoutField field={group} />}
      <div className="layout-row">{cells.map(({ fieldId, width }) => {
        const field = byId.get(fieldId);
        return field && <div key={fieldId} className="layout-cell" style={{ '--field-width': width } as CSSProperties}>
          {field.type === 'layout' ? <LayoutField field={field} /> : render(field)}
        </div>;
      })}</div>
    </Fragment>;
  })}</div>;
}
