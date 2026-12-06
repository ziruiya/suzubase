import { BadRequestException } from '@nestjs/common';
import { records, sql, type TenantTransaction } from '@suzubase/db';
import {
  fieldContract, listFilterKind, listFilterOperators, multiOptionFieldTypes,
  type FieldDefinition, type FieldType, type ListFilter, type SavedView,
} from '@suzubase/shared-types';
import { normalizeValue } from './field-values';

export function validateListView(view: Pick<SavedView, 'list' | 'columns'>, fields: FieldDefinition[]) {
  if (!view.list) return undefined;
  const definitions = new Map(fields.map((field) => [field.fieldId, field]));
  const { sorts, filters, summaries } = view.list;
  for (const { fieldId } of sorts) {
    const field = definitions.get(fieldId);
    if (!field || !(fieldContract[field.type].sort || field.type === 'calculation')) {
      throw new BadRequestException('Unsupported view sort');
    }
  }
  for (const { fieldId } of summaries) {
    const field = definitions.get(fieldId);
    if (!field || listFilterKind(field.type) !== 'number' || !view.columns.some((column) => column.fieldId === fieldId)) {
      throw new BadRequestException('View summaries require numeric columns');
    }
  }
  return { ...view.list, filters: filters.map((filter) => {
    const field = definitions.get(filter.fieldId);
    const kind = field && listFilterKind(field.type);
    if (!kind || !field || !(listFilterOperators[kind] as readonly string[]).includes(filter.operator)) {
      throw new BadRequestException('Unsupported view filter');
    }
    const { operator, values } = filter;
    const valid = operator === 'empty' || operator === 'nonempty' ? values.length === 0
      : operator === 'range' ? values.length === 2
        : kind === 'option' ? values.length > 0 : values.length === 1;
    if (!valid) throw new BadRequestException('Invalid view filter values');
    const normalized = values.map((value) => {
      const result = kind === 'option' ? field.options.find((option) => option.value === value)?.value
        : operator === 'contains' || operator === 'notContains' ? value
          : normalizeValue(field.type === 'calculation' ? 'number' : field.type, value, field.options);
      if (result === undefined || result === '') throw new BadRequestException('Invalid view filter value');
      return result;
    });
    return { ...filter, values: normalized };
  }) };
}

export function numericListValue(fieldId: string) {
  const raw = sql<string>`(${records.data} ->> ${fieldId}::text)`;
  return sql`CASE WHEN ${raw} ~ '^[+-]?[0-9]+([.][0-9]+)?$' THEN ${raw}::numeric END`;
}

export function listPredicate({ fieldId, operator, values }: ListFilter, type: FieldType) {
  const raw = sql`(${records.data} ->> ${fieldId}::text)`;
  const multi = multiOptionFieldTypes.has(type);
  const empty = multi ? sql`COALESCE(${raw}, '') IN ('', '[]')` : sql`COALESCE(${raw}, '') = ''`;
  const numeric = listFilterKind(type) === 'number';
  const value = numeric ? numericListValue(fieldId) : sql`NULLIF(${raw}, '')`;
  const argument = (input: string) => numeric ? sql`${input}::numeric` : sql`${input}::text`;
  switch (operator) {
    case 'empty': return empty;
    case 'nonempty': return sql`NOT (${empty})`;
    case 'eq': return sql`${value} = ${argument(values[0])}`;
    case 'ne': return sql`${value} <> ${argument(values[0])}`;
    case 'contains': return sql`strpos(${raw}, ${values[0]}) > 0`;
    case 'notContains': return sql`strpos(${raw}, ${values[0]}) = 0`;
    case 'gte': return sql`${value} >= ${argument(values[0])}`;
    case 'lte': return sql`${value} <= ${argument(values[0])}`;
    case 'range': return sql`${value} BETWEEN ${argument(values[0])} AND ${argument(values[1])}`;
    case 'any': case 'none': {
      const options = sql.join(values.map((item) => sql`${item}::text`), sql`, `);
      const matches = multi
        ? sql`COALESCE(NULLIF(${raw}, '')::jsonb, '[]'::jsonb) ?| ARRAY[${options}]`
        : sql`COALESCE(${raw} IN (${options}), false)`;
      return operator === 'any' ? matches : sql`NOT (${matches})`;
    }
  }
}

export async function listTotals(tx: TenantTransaction, scope: ReturnType<typeof sql> | undefined, summaries: NonNullable<SavedView['list']>['summaries']) {
  const functions = { sum: sql`sum`, average: sql`avg`, max: sql`max`, min: sql`min`, count: sql`count` };
  const measures = summaries.map(({ fieldId, method }) =>
    sql`(${functions[method]}(${numericListValue(fieldId)}))::text`);
  const [result] = await tx.select({
    count: sql<string>`count(*)::text`,
    values: sql<(string | null)[]>`jsonb_build_array(${sql.join(measures, sql`, `)})`,
  }).from(records).where(scope);
  return {
    count: result.count,
    summaries: summaries.map((summary, index) => ({ ...summary, value: result.values[index] })),
  };
}
