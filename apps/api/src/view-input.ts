import { listSummaryMethods } from '@suzubase/shared-types';
import { z } from 'zod';
import { identifier } from './validation';

const conditionValue = z.string().max(4000).refine((value) => !/[\x00\p{Surrogate}]/u.test(value));
const valueCondition = z.strictObject({
  fieldId: identifier, operator: z.enum(['eq', 'ne']), value: conditionValue,
});
const flagCondition = z.strictObject({
  fieldId: identifier, operator: z.enum(['empty', 'nonempty', 'current-user', 'current-user-group']),
});
export const conditions = z.array(z.union([valueCondition, flagCondition])).max(20);

// CORE-B8 (U-03 / D-07): the ad-hoc condition-search surface additionally
// accepts literal substring matching (contains / notContains), the
// partial-match arm of the kintone query language. It is deliberately NOT
// part of the saved-view `conditions` above: view conditions also feed
// ACL record rules and reference presentations, whose semantics stay
// frozen. Ad-hoc search evaluates the new operators locally in
// RecordQueryService.adhocScope with the same strpos semantics as the
// shipped list filters (list-view.ts), restricted to text-kind fields.
export const adhocConditions = z.array(z.union([
  valueCondition, flagCondition,
  z.strictObject({ fieldId: identifier, operator: z.enum(['contains', 'notContains']), value: conditionValue }),
])).max(20);

const sort = z.strictObject({ fieldId: identifier, direction: z.enum(['asc', 'desc']) });
const distinctFields = (entries: { fieldId: string }[]) =>
  new Set(entries.map(({ fieldId }) => fieldId)).size === entries.length;

export const viewInput = z.strictObject({
  name: z.string().trim().min(1).max(120).refine((value) => !/[\x00\p{Surrogate}]/u.test(value)),
  columns: z.array(z.strictObject({ fieldId: identifier, width: z.int().min(80).max(800) })).max(100)
    .refine((columns) => new Set(columns.map(({ fieldId }) => fieldId)).size === columns.length),
  aggregateFields: z.array(identifier).max(10).refine((ids) => new Set(ids).size === ids.length).optional(),
  conditions,
  workflowState: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).optional(),
  assignedToMe: z.boolean().optional(),
  pastDateFieldId: identifier.optional(),
  sort: sort.optional(),
  list: z.strictObject({
    sorts: z.array(sort).max(3).refine(distinctFields),
    filters: z.array(z.strictObject({
      fieldId: identifier,
      operator: z.enum(['eq', 'ne', 'contains', 'notContains', 'gte', 'lte', 'range', 'nonempty', 'empty', 'any', 'none']),
      values: z.array(z.string().max(4000).refine((value) => !/[\x00\p{Surrogate}]/u.test(value))).max(100),
    })).max(20),
    match: z.enum(['all', 'any']),
    summaries: z.array(z.strictObject({ fieldId: identifier, method: z.enum(listSummaryMethods) })).max(100).refine(distinctFields),
  }).optional(),
  // R1-02/R1-03: view type, calendar binding and first-column freeze.
  type: z.enum(['list', 'calendar']).optional(),
  calendar: z.strictObject({ dateFieldId: identifier, titleFieldId: identifier }).optional(),
  freezeFirstColumn: z.boolean().optional(),
});
