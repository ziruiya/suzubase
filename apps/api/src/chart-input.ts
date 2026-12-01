import { z } from 'zod';
import { chartTypes, type ChartType } from '@suzubase/shared-types';
import { identifier } from './validation';
import { conditions } from './view-input';

const groupKey = z.strictObject({
  fieldId: identifier,
  bucket: z.enum(['day', 'month', 'quarter', 'year', 'fiscalYear']).optional(),
});

const measure = z.union([
  z.strictObject({ kind: z.literal('count') }),
  z.strictObject({ kind: z.enum(['sum', 'avg', 'max', 'min']), fieldId: identifier }),
]);

const aggregateSort = z.strictObject({
  by: z.enum(['measure', 'groupKey']),
  measureIndex: z.int().min(0).max(9).optional(),
  direction: z.enum(['asc', 'desc']),
});

const chartSchedule = z.strictObject({
  cadence: z.enum(['daily', 'weekly', 'monthly']),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  enabled: z.boolean(),
});

export const chartInput = z.strictObject({
  name: z.string().trim().min(1).max(120).refine((value) => !/[\x00\p{Surrogate}]/u.test(value)),
  type: z.enum(chartTypes as [ChartType, ...ChartType[]]),
  style: z.enum(['clustered', 'stacked', 'percent-stacked']).optional(),
  groupBy: z.array(groupKey).max(3),
  measures: z.array(measure).min(1).max(5),
  conditions: conditions.optional(),
  sort: aggregateSort.optional(),
  viewId: identifier.optional(),
  schedule: chartSchedule.optional(),
});

export const aggregateQueryInput = z.strictObject({
  chartId: identifier.optional(),
  crosstab: z.boolean().optional(),
  spec: z.strictObject({
    viewId: identifier.optional(),
    conditions: conditions.optional(),
    workflowState: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).optional(),
    groupBy: z.array(groupKey).max(3),
    measures: z.array(measure).min(1).max(5),
    sort: aggregateSort.optional(),
    page: z.strictObject({
      limit: z.int().min(1).max(1000),
      cursor: z.string().max(4096).optional(),
    }).optional(),
  }).optional(),
});
