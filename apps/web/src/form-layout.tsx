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

export function FormGrid({ fields, layout, render }: {
  fields: Field[]; layout: FormLayout; render: (field: Field) => ReactNode;
}) {
  const byId = new Map(fields.map((field) => [field.fieldId, field]));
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
