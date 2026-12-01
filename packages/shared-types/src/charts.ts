import type { ViewCondition } from './views';

/**
 * R2 charts + unified aggregation (Contract I, Aggregation Planner).
 * Chart definitions live in app_versions.chart_configuration and follow the
 * same draft/publish lifecycle as views.
 */

export type ChartType =
  | 'bar' | 'column' | 'line' | 'spline' | 'area' | 'surface' | 'pie' | 'table' | 'crosstab';

export type ChartStyle = 'clustered' | 'stacked' | 'percent-stacked';

export const chartTypes: ChartType[] = [
  'bar', 'column', 'line', 'spline', 'area', 'surface', 'pie', 'table', 'crosstab',
];

/** Styles apply to bar/column/area/surface only (kintone S03). */
export const chartStyleTypes: ChartType[] = ['bar', 'column', 'area', 'surface'];

export type DateBucket = 'day' | 'month' | 'quarter' | 'year' | 'fiscalYear';

export interface AggregateGroupKey {
  fieldId: string;
  bucket?: DateBucket;
}

export type AggregateMeasure =
  | { kind: 'count' }
  | { kind: 'sum' | 'avg' | 'max' | 'min'; fieldId: string };

export interface AggregateSort {
  by: 'measure' | 'groupKey';
  measureIndex?: number;
  direction: 'asc' | 'desc';
}

/**
 * Internal planner spec (Contract I). Never exposed as a public API shape
 * verbatim; the aggregates endpoint accepts this structure for ad-hoc
 * aggregation and expands saved charts into it server-side.
 */
export interface AggregateQuerySpec {
  viewId?: string;
  conditions?: ViewCondition[];
  workflowState?: string;
  groupBy: AggregateGroupKey[];
  measures: AggregateMeasure[];
  sort?: AggregateSort;
  page?: { limit: number; cursor?: string };
}

export interface AggregateResultRow {
  /** Group key values in groupBy order; null = the empty/unset group. */
  keys: (string | null)[];
  /** Canonical group key (JSON) — the unique tiebreak for ordering/cursors. */
  canonical: string;
  /** Measure values as decimal text; null when the measure has no inputs. */
  measures: (string | null)[];
}

export interface AggregateResult {
  /**
   * Cursor semantics (R0 Contract I, frozen at R2 per GPT P1-02, option A):
   * 'live' — pages are exact (no repeats, no skips) over a stable dataset;
   * records changed between pages may move across the cursor boundary.
   * No snapshot isolation is promised.
   */
  cursorSemantics: 'live';
  rows: AggregateResultRow[];
  /** 'records' for ungrouped totals; 'option-hits' when a multi-value dimension explodes. */
  countBasis: 'records' | 'option-hits';
  /**
   * Present when a measure ran over an exploded basis: 'exploded-contributions'
   * for a multi-value dimension, 'table-rows' for subtable columns (R7-W2C J4:
   * value measures are per-row like kintone; counts stay per-record).
   */
  measureBasis?: 'exploded-contributions' | 'table-rows';
  /** Opaque continuation cursor; null when the result is complete. */
  next: string | null;
}

export interface ChartSchedule {
  cadence: 'daily' | 'weekly' | 'monthly';
  /** Local time 'HH:MM' in the tenant timezone. */
  time: string;
  enabled: boolean;
}

export interface ChartDefinition {
  id: string;
  name: string;
  type: ChartType;
  style?: ChartStyle;
  groupBy: AggregateGroupKey[];
  measures: AggregateMeasure[];
  conditions?: ViewCondition[];
  sort?: AggregateSort;
  /** When set, execution conjoins the view's conditions (and its workflow filter via the view). */
  viewId?: string;
  schedule?: ChartSchedule;
  /** Server-set at creation; scheduled snapshots execute as this user (re-checked per run). */
  createdBy?: string;
}

export interface ChartConfiguration {
  charts: ChartDefinition[];
}
