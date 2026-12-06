import { listSummaryMethods } from '@suzubase/shared-types';
import { z } from 'zod';
import { identifier } from './validation';

export const conditions = z.array(z.union([
  z.strictObject({
    fieldId: identifier, operator: z.enum(['eq', 'ne']),
    value: z.string().max(4000).refine((value) => !/[\x00\p{Surrogate}]/u.test(value)),
  }),
  z.strictObject({ fieldId: identifier, operator: z.enum(['empty', 'nonempty', 'current-user', 'current-user-group']) }),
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
