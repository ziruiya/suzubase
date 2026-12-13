import { translate, useLanguage, type MessageKey } from './i18n';
import {
  fieldContract, type AggregateGroupKey, type AggregateMeasure, type AggregateResult, type AggregateResultRow,
  type ChartDefinition, type ChartStyle, type ChartType, type ViewCondition,
} from '@suzubase/shared-types';
import { useEffect, useState } from 'react';
import { memberHourCycle, api, appPath, json, message, type App, type Field } from './api';
import { Conditions } from './conditions';
import { displayValue } from './forms';
import { formatDecimal } from './decimal-format';
import type { SelectorOptions } from './selector-options';

export interface CrosstabBundle {
  cells: AggregateResult;
  rowTotals: AggregateResult;
  colTotals: AggregateResult;
  grandTotal: AggregateResultRow | null;
}

type ExecuteResponse =
  | { kind: 'aggregate'; chart: ChartDefinition | null; result: AggregateResult }
  | ({ kind: 'crosstab'; chart: ChartDefinition | null } & CrosstabBundle);

/**
 * R7-W2C J4: subtable columns are addressable in aggregation by their own
 * fieldId. Expand the field list with one pseudo-field per column (named
 * "<table> > <column>") so chart editors can offer them and renderers can
 * label them; the planner resolves the id back to the owning table.
 */
export function expandChartFields(fields: Field[]): Field[] {
  const columns: Field[] = [];
  for (const field of fields) {
    if (field.type !== 'table' || !field.table) continue;
    for (const column of field.table.fields) {
      columns.push({
        fieldId: column.fieldId, name: `${field.name} > ${column.name}`, code: column.code,
        type: column.type, required: column.required, uniqueValue: column.uniqueValue,
        formula: column.formula ?? null, layoutElement: null,
        options: column.options ?? [], autoNumber: null, searchMode: null, editable: false,
      });
    }
  }
  return columns.length ? [...fields, ...columns] : fields;
}

const palette = ['#2563eb', '#dc2626', '#059669', '#d97706', '#7c3aed', '#0891b2', '#db2777', '#65a30d'];
const fmt = formatDecimal;

const CHART_TYPE_KEYS: Record<ChartType, MessageKey> = {
  bar: 'f1cChartBar', column: 'f1cChartColumn', line: 'f1cChartLine', spline: 'f1cChartSpline',
  area: 'f1cChartArea', surface: 'f1cChartSurface', pie: 'f1cChartPie', table: 'f1cChartTable', crosstab: 'f1cChartCrosstab',
};

export function keyLabel(field: Field | undefined, value: string | null, timeZone: string, directory?: SelectorOptions, timeFormat?: '12h' | '24h') {
  if (value === null) return translate('f1cEmpty');
  if (!field) return value;
  return displayValue(field, value, timeZone, directory, timeFormat);
}

interface Series { name: string; values: (number | null)[] }

function seriesModel(fields: Field[], groupBy: AggregateGroupKey[], measures: AggregateMeasure[],
  result: AggregateResult, timeZone: string, directory?: SelectorOptions, timeFormat?: '12h' | '24h') {
  const categories: string[] = [];
  const categoryKeys: (string | null)[] = [];
  const seen = new Map<string, number>();
  for (const row of result.rows) {
    const key = JSON.stringify(row.keys[0] ?? null);
    if (!seen.has(key)) {
      seen.set(key, categories.length);
      categoryKeys.push(row.keys[0] ?? null);
      categories.push(keyLabel(fields.find(({ fieldId }) => fieldId === groupBy[0]?.fieldId), row.keys[0] ?? null, timeZone, directory, timeFormat));
    }
  }
  const series: Series[] = [];
  if (groupBy.length >= 2) {
    const second = new Map<string, { label: string; values: (number | null)[] }>();
    for (const row of result.rows) {
      const key = JSON.stringify(row.keys[1] ?? null);
      if (!second.has(key)) {
        second.set(key, {
          label: keyLabel(fields.find(({ fieldId }) => fieldId === groupBy[1].fieldId), row.keys[1] ?? null, timeZone, directory, timeFormat),
          values: Array(categories.length).fill(null),
        });
      }
      const entry = second.get(key)!;
      entry.values[seen.get(JSON.stringify(row.keys[0] ?? null))!] = row.measures[0] === null ? null : Number(row.measures[0]);
    }
    series.push(...[...second.values()].map(({ label, values }) => ({ name: label, values })));
  } else {
    measures.forEach((measure, index) => {
      series.push({
        name: measure.kind === 'count' ? translate('f1cRecordCount')
          : (fields.find(({ fieldId }) => fieldId === measure.fieldId)?.name ?? measure.kind) + ' ' + measure.kind,
        values: result.rows.map((row) => row.measures[index] === null ? null : Number(row.measures[index])),
      });
    });
    // Rows are already in category order when there is a single series source;
    // with multiple measures the category order follows first appearance.
    if (measures.length > 1) {
      const ordered = categories.map((_, i) => i);
      for (const s of series) s.values = ordered.map((i) => s.values[i]);
    }
  }
  return { categories, series };
}

export function ChartRenderer({ fields, type, style, groupBy, measures, result, crosstab, timeZone, directory, timeFormat }: {
  fields: Field[]; type: ChartType; style?: ChartStyle; groupBy: AggregateGroupKey[];
  measures: AggregateMeasure[]; result?: AggregateResult; crosstab?: CrosstabBundle;
  timeZone: string; directory?: SelectorOptions; timeFormat?: '12h' | '24h';
}) {
  const { t } = useLanguage();
  if (type === 'crosstab' && crosstab) return <CrosstabTable fields={fields} groupBy={groupBy} bundle={crosstab} timeZone={timeZone} directory={directory} timeFormat={timeFormat} />;
  if (!result) return <p className="muted">{t('f1cChartNoData')}</p>;
  if (type === 'table' || type === 'crosstab') return <AggregateTable fields={fields} groupBy={groupBy} measures={measures} result={result} timeZone={timeZone} directory={directory} timeFormat={timeFormat} />;
  const { categories, series } = seriesModel(fields, groupBy, measures, result, timeZone, directory, timeFormat);
  if (!categories.length) return <p className="muted">{t('f1cChartNoData')}</p>;
  const width = 720;
  const max = Math.max(0, ...series.flatMap(({ values }) => values.map((v) => v ?? 0)));
  const stackedTotals = categories.map((_, i) => series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0));
  const scaleMax = style === 'percent-stacked' ? 100 : style === 'stacked' || type === 'surface' ? Math.max(0, ...stackedTotals) : max;
  const height = type === 'bar' ? Math.max(160, categories.length * 34 + 30) : 300;
  const plotW = width - 170;
  const plotH = height - 50;
  const x = (i: number) => 130 + (categories.length === 1 ? plotW / 2 : (i / (categories.length - 1 || 1)) * plotW);
  const y = (v: number) => 10 + plotH - (scaleMax === 0 ? 0 : (v / scaleMax) * plotH);
  const color = (i: number) => palette[i % palette.length];

  if (type === 'pie') {
    const values = categories.map((_, i) => Math.max(0, series[0]?.values[i] ?? 0));
    const total = values.reduce((a, b) => a + b, 0);
    const top = values.map((v, i) => ({ v, i })).sort((a, b) => b.v - a.v);
    const shown = top.slice(0, 10);
    const other = top.slice(10).reduce((sum, { v }) => sum + v, 0);
    if (other > 0) shown.push({ v: other, i: -1 });
    let angle = -Math.PI / 2;
    const cx = 150; const cy = 150; const r = 130;
    return <div className="inline chart-wrap">
      <svg viewBox="0 0 300 300" width="300" height="300" role="img" aria-label={t('f1PieChart')}>
        {total === 0 ? <circle cx={cx} cy={cy} r={r} fill="#e5e7eb" />
          : shown.map(({ v, i }, index) => {
            const sweep = (v / total) * Math.PI * 2;
            const start = angle; angle += sweep;
            if (shown.length === 1) return <circle key={index} cx={cx} cy={cy} r={r} fill={color(index)} />;
            const x1 = cx + r * Math.cos(start); const y1 = cy + r * Math.sin(start);
            const x2 = cx + r * Math.cos(angle); const y2 = cy + r * Math.sin(angle);
            return <path key={index} d={`M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${sweep > Math.PI ? 1 : 0} 1 ${x2} ${y2} Z`} fill={color(index)} />;
          })}
      </svg>
      <ul className="plain">{shown.map(({ v, i }, index) => <li key={index}>
        <span className="swatch" style={{ background: color(index) }} /> {i === -1 ? t('r4ChartOther') : categories[i]} · {fmt(String(v))}
        {total > 0 && ` (${((v / total) * 100).toFixed(1)}%)`}</li>)}
      </ul>
    </div>;
  }

  if (type === 'bar') {
    const groupH = plotH / categories.length;
    return <svg viewBox={`0 0 ${width} ${height}`} className="chart" role="img" aria-label={t('f1BarChart')}>
      {categories.map((label, i) => {
        let offset = 0;
        return <g key={i}>
          <text x="125" y={10 + groupH * i + groupH / 2 + 4} textAnchor="end" fontSize="12">{label}</text>
          {series.map((s, si) => {
            const raw = s.values[i] ?? 0;
            const v = style === 'percent-stacked' ? (stackedTotals[i] === 0 ? 0 : (raw / stackedTotals[i]) * 100) : raw;
            const w = scaleMax === 0 ? 0 : (v / scaleMax) * plotW;
            const barY = style === 'clustered' || !style
              ? 10 + groupH * i + (groupH / series.length) * si + 2
              : 10 + groupH * i + 4;
            const barH = style === 'clustered' || !style ? groupH / series.length - 4 : groupH - 8;
            const barX = 130 + (style === 'clustered' || !style ? 0 : (offset / (style === 'percent-stacked' ? 100 : scaleMax || 1)) * plotW);
            offset += v;
            return <rect key={si} x={barX} y={barY} width={Math.max(0, w)} height={barH} fill={color(si)}><title>{s.name}: {raw}</title></rect>;
          })}
        </g>;
      })}
      <Legend series={series} color={color} />
    </svg>;
  }

  if (type === 'column') {
    const groupW = plotW / categories.length;
    return <svg viewBox={`0 0 ${width} ${height}`} className="chart" role="img" aria-label={t('f1ColumnChart')}>
      {categories.map((label, i) => {
        let offset = 0;
        return <g key={i}>
          {series.map((s, si) => {
            const raw = s.values[i] ?? 0;
            const v = style === 'percent-stacked' ? (stackedTotals[i] === 0 ? 0 : (raw / stackedTotals[i]) * 100) : raw;
            const h = scaleMax === 0 ? 0 : (v / scaleMax) * plotH;
            const barW = style === 'clustered' || !style ? groupW / series.length - 4 : groupW - 8;
            const barX = style === 'clustered' || !style ? x(i) - groupW / 2 + si * (groupW / series.length) + 2 : x(i) - groupW / 2 + 4;
            const barY = style === 'clustered' || !style ? y(raw) : y(offset + v);
            offset += v;
            return <rect key={si} x={barX} y={barY} width={Math.max(0, barW)} height={Math.max(0, h)} fill={color(si)}><title>{s.name}: {raw}</title></rect>;
          })}
          <text x={x(i)} y={height - 25} textAnchor="middle" fontSize="12">{label}</text>
        </g>;
      })}
      <Legend series={series} color={color} />
    </svg>;
  }

  // line / spline / area / surface
  const smooth = type === 'spline' || type === 'surface';
  const filled = type === 'area' || type === 'surface';
  return <svg viewBox={`0 0 ${width} ${height}`} className="chart" role="img" aria-label={t('f1LineChart')}>
    {series.map((s, si) => {
      let baseline = categories.map(() => 0);
      if (type === 'surface' || style === 'stacked' || style === 'percent-stacked') {
        baseline = categories.map((_, i) => series.slice(0, si).reduce((sum, prior) => sum + (prior.values[i] ?? 0), 0));
      }
      const points = s.values.map((v, i) => {
        const raw = v ?? 0;
        const scaled = style === 'percent-stacked' ? (stackedTotals[i] === 0 ? 0 : (raw / stackedTotals[i]) * 100) : raw;
        const base = style === 'percent-stacked' && stackedTotals[i] > 0
          ? (baseline[i] / stackedTotals[i]) * 100 : baseline[i];
        return v === null && type !== 'surface' ? null : y(base + scaled);
      });
      const present = points.map((py, i) => (py === null ? null : [x(i), py] as [number, number])).filter(Boolean) as [number, number][];
      let d = '';
      if (present.length) {
        d = `M ${present[0][0]} ${present[0][1]}`;
        for (let i = 1; i < present.length; i++) {
          const [px, py] = present[i - 1]; const [cx2, cy2] = present[i];
          d += smooth ? ` C ${(px + cx2) / 2} ${py}, ${(px + cx2) / 2} ${cy2}, ${cx2} ${cy2}` : ` L ${cx2} ${cy2}`;
        }
      }
      return <g key={si}>
        {filled && present.length > 1 && <path d={d + ` L ${present[present.length - 1][0]} ${10 + plotH} L ${present[0][0]} ${10 + plotH} Z`}
          fill={color(si)} opacity="0.35" />}
        <path d={d} fill="none" stroke={color(si)} strokeWidth="2" />
        {present.map(([px, py], i) => <circle key={i} cx={px} cy={py} r="3" fill={color(si)}><title>{s.name}: {s.values[i] ?? '—'}</title></circle>)}
      </g>;
    })}
    {categories.map((label, i) => <text key={i} x={x(i)} y={height - 25} textAnchor="middle" fontSize="12">{label}</text>)}
    <Legend series={series} color={color} />
  </svg>;
}

function Legend({ series, color }: { series: Series[]; color: (i: number) => string }) {
  if (series.length < 2) return null;
  return <g>{series.map((s, i) => <g key={i} transform={`translate(${130 + i * 150}, 292)`}>
    <rect width="10" height="10" fill={color(i)} /><text x="14" y="10" fontSize="12">{s.name}</text></g>)}</g>;
}

function AggregateTable({ fields, groupBy, measures, result, timeZone, directory, timeFormat }: {
  fields: Field[]; groupBy: AggregateGroupKey[]; measures: AggregateMeasure[];
  result: AggregateResult; timeZone: string; directory?: SelectorOptions; timeFormat?: '12h' | '24h';
}) {
  const { t } = useLanguage();
  return <div className="stack">
    <table className="data-table"><thead><tr>
      {groupBy.map((key, i) => <th key={i}>{fields.find(({ fieldId }) => fieldId === key.fieldId)?.name ?? key.fieldId}</th>)}
      {measures.map((measure, i) => <th key={i}>{measure.kind === 'count' ? t('r4ChartRecords')
        : `${fields.find(({ fieldId }) => fieldId === measure.fieldId)?.name ?? ''} ${measure.kind}`}</th>)}
    </tr></thead><tbody>
      {result.rows.map((row, i) => <tr key={i}>
        {row.keys.map((key, ki) => <td key={ki}>{keyLabel(fields.find(({ fieldId }) => fieldId === groupBy[ki]?.fieldId), key, timeZone, directory, timeFormat)}</td>)}
        {row.measures.map((value, mi) => <td key={mi}>{fmt(value)}</td>)}
      </tr>)}
    </tbody></table>
    <p className="muted">{t('r4ChartCountBasis', {
      basis: t(result.countBasis === 'records' ? 'r4ChartBasisRecords' : 'r4ChartBasisOptionHits'),
    })}{result.measureBasis && t('r4ChartMeasureBasis', {
      basis: t(result.measureBasis === 'table-rows' ? 'r4ChartBasisTableRows' : 'r4ChartBasisExplodedContributions'),
    })}</p>
  </div>;
}

function CrosstabTable({ fields, groupBy, bundle, timeZone, directory, timeFormat }: {
  fields: Field[]; groupBy: AggregateGroupKey[]; bundle: CrosstabBundle; timeZone: string; directory?: SelectorOptions; timeFormat?: '12h' | '24h';
}) {
  const { t } = useLanguage();
  const rowField = fields.find(({ fieldId }) => fieldId === groupBy[0]?.fieldId);
  const colField = fields.find(({ fieldId }) => fieldId === groupBy[1]?.fieldId);
  const cellMap = new Map(bundle.cells.rows.map((row) => [JSON.stringify(row.keys), row.measures]));
  return <div className="stack">
    <table className="data-table"><thead><tr>
      <th>{rowField?.name} \ {colField?.name}</th>
      {bundle.colTotals.rows.map((row, i) => <th key={i}>{keyLabel(colField, row.keys[0], timeZone, directory, timeFormat)}</th>)}
      <th>{t('f1Total')}</th>
    </tr></thead><tbody>
      {bundle.rowTotals.rows.map((rowTotal, i) => <tr key={i}>
        <th>{keyLabel(rowField, rowTotal.keys[0], timeZone, directory, timeFormat)}</th>
        {bundle.colTotals.rows.map((colTotal, ci) => {
          const measures = cellMap.get(JSON.stringify([rowTotal.keys[0], colTotal.keys[0]]));
          return <td key={ci}>{measures ? measures.map(fmt).join(' / ') : '—'}</td>;
        })}
        <td>{rowTotal.measures.map(fmt).join(' / ')}</td>
      </tr>)}
      <tr><th>{t('f1Total')}</th>
        {bundle.colTotals.rows.map((colTotal, i) => <td key={i}>{colTotal.measures.map(fmt).join(' / ')}</td>)}
        <td>{bundle.grandTotal ? bundle.grandTotal.measures.map(fmt).join(' / ') : '—'}</td></tr>
    </tbody></table>
    <p className="muted">{t('f1cCrosstabCountNote', {
      cellsBasis: bundle.cells.countBasis,
      totalsBasis: bundle.rowTotals.countBasis,
    })}</p>
  </div>;
}

export interface ChartDraft {
  name: string; type: ChartType; style?: ChartStyle;
  groupBy: AggregateGroupKey[]; measures: AggregateMeasure[];
  conditions: ViewCondition[]; sort?: { by: 'measure' | 'groupKey'; measureIndex?: number; direction: 'asc' | 'desc' };
  viewId?: string; schedule?: { cadence: 'daily' | 'weekly' | 'monthly'; time: string; enabled: boolean };
}

export function ChartEditor({ fields, views, value, onChange, saved }: {
  fields: Field[]; views: { id: string; name: string }[];
  value: ChartDraft; onChange: (next: ChartDraft) => void; saved?: boolean;
}) {
  const { t } = useLanguage();
  const groupLabels = [t('f1cGroupMajor'), t('f1cGroupMiddle'), t('f1cGroupMinor')];
  const groupable = fields.filter(({ type }) => fieldContract[type].filter || type === 'calculation');
  const measurable = fields.filter(({ type }) => fieldContract[type].aggregate);
  const maxMinable = fields.filter(({ type }) => ['number', 'calculation', 'date', 'datetime'].includes(type));
  // Conditions stay top-level only (J4: the planner rejects column conditions);
  // pseudo-fields are exactly the ids owned by a table field in this list.
  const columnIds = new Set(fields.flatMap((field) =>
    field.type === 'table' && field.table ? field.table.fields.map(({ fieldId }) => fieldId) : []));
  const conditionFields = fields.filter(({ fieldId }) => !columnIds.has(fieldId));
  const setGroup = (index: number, key: AggregateGroupKey | undefined) => {
    const groupBy = [...value.groupBy];
    if (key) groupBy[index] = key; else groupBy.splice(index, 1);
    onChange({ ...value, groupBy });
  };
  return <div className="stack">
    {saved && <label>{t('f1cChartName')}<input value={value.name} required maxLength={120}
      onChange={(event) => onChange({ ...value, name: event.target.value })} /></label>}
    <div className="inline">
      <label>{t('f1cChartType')}<select aria-label={t('f1cChartType')} value={value.type} onChange={(event) => onChange({ ...value, type: event.target.value as ChartType })}>
        {(['bar', 'column', 'line', 'spline', 'area', 'surface', 'pie', 'table', 'crosstab'] as ChartType[])
          .map((type) => <option key={type} value={type}>{t(CHART_TYPE_KEYS[type])}</option>)}
      </select></label>
      {['bar', 'column', 'area', 'surface'].includes(value.type) && <label>{t('f1cDisplayStyle')} <select aria-label={t('f1cDisplayStyle')} value={value.style ?? 'clustered'}
        onChange={(event) => onChange({ ...value, style: event.target.value as ChartStyle })}>
        <option value="clustered">{t('f1cStyleClustered')}</option><option value="stacked">{t('f1cStyleStacked')}</option>
        <option value="percent-stacked">{t('f1cStylePercentStacked')}</option>
      </select></label>}
      <label>{t('f1cSortOrder')}<select aria-label={t('f1cSortOrder')} value={`${value.sort?.by ?? 'groupKey'}:${value.sort?.direction ?? 'asc'}`}
        onChange={(event) => {
          const [by, direction] = event.target.value.split(':');
          onChange({ ...value, sort: { by: by as 'measure' | 'groupKey', direction: direction as 'asc' | 'desc', measureIndex: 0 } });
        }}>
        <option value="groupKey:asc">{t('f1cSortGroupAsc')}</option><option value="groupKey:desc">{t('f1cSortGroupDesc')}</option>
        <option value="measure:desc">{t('f1cSortMeasureDesc')}</option><option value="measure:asc">{t('f1cSortMeasureAsc')}</option>
      </select></label>
      <label>{t('f1cInheritView')}<select aria-label={t('f1cInheritView')} value={value.viewId ?? ''} onChange={(event) => onChange({ ...value, viewId: event.target.value || undefined })}>
        <option value="">{t('f1cNoneAllRecords')}</option>
        {views.map((view) => <option key={view.id} value={view.id}>{view.name}</option>)}
      </select></label>
    </div>
    {[0, 1, 2].map((index) => <div className="inline" key={index}>
      <label>{groupLabels[index]} <select aria-label={groupLabels[index]} value={value.groupBy[index]?.fieldId ?? ''}
        onChange={(event) => {
          const fieldId = event.target.value;
          setGroup(index, fieldId ? { fieldId } : undefined);
        }}>
        <option value="">{t('f1cNone')}</option>
        {groupable.map((field) => <option key={field.fieldId} value={field.fieldId}>{field.name}</option>)}
      </select></label>
      {value.groupBy[index] && ['date', 'datetime'].includes(groupable.find(({ fieldId }) => fieldId === value.groupBy[index].fieldId)?.type ?? '') &&
        <label>{t('f1cUnit')}<select aria-label={t('f1cUnit')} value={value.groupBy[index].bucket ?? ''}
          onChange={(event) => setGroup(index, { fieldId: value.groupBy[index].fieldId, bucket: (event.target.value || undefined) as AggregateGroupKey['bucket'] })}>
          <option value="">{t('f1cBucketExact')}</option><option value="day">{t('f1cBucketDay')}</option><option value="month">{t('f1cBucketMonth')}</option>
          <option value="quarter">{t('f1cBucketQuarter')}</option><option value="year">{t('f1cBucketYear')}</option><option value="fiscalYear">{t('f1cBucketFiscalYear')}</option>
        </select></label>}
    </div>)}
    {value.measures.map((measure, index) => <div className="inline" key={index}>
      <label>{t('f1cAggregate')}<select aria-label={t('f1cAggregate')} value={measure.kind} onChange={(event) => {
        const kind = event.target.value as AggregateMeasure['kind'];
        const measures = [...value.measures];
        measures[index] = kind === 'count' ? { kind } : { kind, fieldId: (measure as { fieldId?: string }).fieldId ?? measurable[0]?.fieldId ?? '' };
        onChange({ ...value, measures });
      }}>
        <option value="count">{t('f1cRecordCount')}</option><option value="sum">{t('f1cMeasureSum')}</option><option value="avg">{t('f1cMeasureAvg')}</option>
        <option value="max">{t('f1cMeasureMax')}</option><option value="min">{t('f1cMeasureMin')}</option>
      </select></label>
      {measure.kind !== 'count' && <label>{t('f1cField')}<select aria-label={t('f1cField')} value={(measure as { fieldId: string }).fieldId}
        onChange={(event) => {
          const measures = [...value.measures];
          measures[index] = { kind: measure.kind, fieldId: event.target.value } as AggregateMeasure;
          onChange({ ...value, measures });
        }}>
        {(measure.kind === 'max' || measure.kind === 'min' ? maxMinable : measurable)
          .map((field) => <option key={field.fieldId} value={field.fieldId}>{field.name}</option>)}
      </select></label>}
      {value.measures.length > 1 && <button type="button" onClick={() =>
        onChange({ ...value, measures: value.measures.filter((_, i) => i !== index) })}>{t('f1Delete')}</button>}
    </div>)}
    {value.measures.length < 3 && <button type="button" onClick={() =>
      onChange({ ...value, measures: [...value.measures, { kind: 'count' }] })}>{t('f1cAddAggregate')}</button>}
    <Conditions fields={conditionFields} conditions={value.conditions}
      onChange={(conditions) => onChange({ ...value, conditions })} />
    {saved && <div className="inline">
      <label className="option"><input type="checkbox" checked={value.schedule?.enabled ?? false}
        onChange={(event) => onChange({
          ...value,
          schedule: { cadence: value.schedule?.cadence ?? 'daily', time: value.schedule?.time ?? '09:00', enabled: event.target.checked },
        })} /> {t('f1cScheduledReport')}</label>
      {value.schedule?.enabled && <>
        <label>{t('f1cCadence')}<select value={value.schedule.cadence} onChange={(event) => onChange({
          ...value, schedule: { ...value.schedule!, cadence: event.target.value as 'daily' | 'weekly' | 'monthly' },
        })}>
          <option value="daily">{t('f1cCadenceDaily')}</option><option value="weekly">{t('f1cCadenceWeekly')}</option><option value="monthly">{t('f1cCadenceMonthly')}</option>
        </select></label>
        <label>{t('f1cTime')} <input type="time" value={value.schedule.time} onChange={(event) => onChange({
          ...value, schedule: { ...value.schedule!, time: event.target.value },
        })} /></label>
      </>}
    </div>}
    {value.type === 'crosstab' && <p className="muted">{t('f1cCrosstabRequirement')}</p>}
  </div>;
}

export function ChartsPanel({ app, token, viewId, timeZone, directory, close, timeFormat }: {
  app: App; token: string; viewId?: string; timeZone: string; directory?: SelectorOptions; close: () => void; timeFormat?: '12h' | '24h';
}) {
  const { t } = useLanguage();
  const base = appPath(app.id);
  const chartFields = expandChartFields(app.fields);
  const [charts, setCharts] = useState<ChartDefinition[]>([]);
  const [selected, setSelected] = useState<string>('adhoc');
  const [draft, setDraft] = useState<ChartDraft>({
    name: '', type: 'bar', groupBy: [], measures: [{ kind: 'count' }], conditions: [], viewId,
  });
  const [typeOverride, setTypeOverride] = useState<ChartType | undefined>();
  const [styleOverride, setStyleOverride] = useState<ChartStyle | undefined>();
  const [response, setResponse] = useState<ExecuteResponse | undefined>();
  const [snapshots, setSnapshots] = useState<{ id: string; slotKey: string; status: string; payload: unknown; takenAt: string }[]>([]);
  const [snapshotView, setSnapshotView] = useState<ExecuteResponse | undefined>();
  const [saveName, setSaveName] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api<ChartDefinition[]>(base + '/charts', token).then((list) => {
      setCharts(list);
      // Open on the first saved chart so the panel shows a chart immediately
      // instead of an empty ad-hoc form.
      if (list.length) setSelected(list[0].id);
    }).catch((e) => setError(message(e)));
  }, [app.id]);

  const chart = charts.find(({ id }) => id === selected);
  const effectiveType = typeOverride ?? chart?.type ?? draft.type;
  const effectiveStyle = styleOverride ?? chart?.style ?? draft.style;

  async function run(next: ChartDraft | ChartDefinition, id?: string) {
    setBusy(true); setError(''); setSnapshotView(undefined);
    try {
      const output = await api<ExecuteResponse>(base + '/aggregates/query', token, json('POST',
        id ? { chartId: id } : {
          spec: {
            viewId: (next as ChartDraft).viewId, conditions: (next as ChartDraft).conditions,
            groupBy: next.groupBy, measures: next.measures, sort: (next as ChartDraft).sort,
          },
          crosstab: next.type === 'crosstab',
        }));
      setResponse(output);
      if (id) {
        const list = await api<typeof snapshots>(base + '/charts/' + id + '/snapshots', token).catch(() => []);
        setSnapshots(list);
      } else setSnapshots([]);
    } catch (e) {
      setError(message(e)); setResponse(undefined);
    } finally { setBusy(false); }
  }

  useEffect(() => { if (chart) void run(chart, chart.id); }, [selected]);

  return <section className="panel stack" aria-label={t('f1cChart')}>
    <div className="inline spread"><h2>{t('f1cChart')}</h2><button type="button" onClick={close}>{t('f1BackToRecords')}</button></div>
    {error && <p role="alert" className="error">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <div className="inline">
      <label>{t('f1cChart')}<select aria-label={t('f1cChart')} value={selected} onChange={(event) => {
        setSelected(event.target.value); setTypeOverride(undefined); setStyleOverride(undefined); setResponse(undefined);
      }}>
        <option value="adhoc">{t('f1cAdhocAggregate')}</option>
        {charts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      {selected !== 'adhoc' && <label>{t('f1cDisplayFormat')}<select aria-label={t('f1cDisplayFormat')} value={effectiveType} onChange={(event) => setTypeOverride(event.target.value as ChartType)}>
        {(['bar', 'column', 'line', 'spline', 'area', 'surface', 'pie', 'table', 'crosstab'] as ChartType[])
          .map((type) => <option key={type} value={type}>{t(CHART_TYPE_KEYS[type])}</option>)}
      </select></label>}
      {selected !== 'adhoc' && ['bar', 'column', 'area', 'surface'].includes(effectiveType) && <label>{t('f1cDisplayStyle')} <select aria-label={t('f1cDisplayStyle')} value={effectiveStyle ?? 'clustered'}
        onChange={(event) => setStyleOverride(event.target.value as ChartStyle)}>
        <option value="clustered">{t('f1cStyleClustered')}</option><option value="stacked">{t('f1cStyleStacked')}</option>
        <option value="percent-stacked">{t('f1cStylePercentStacked')}</option>
      </select></label>}
      {chart?.viewId && <span className="muted">{t('f1cViewFilterInheritedNamed', { name: app.views.find(({ id }) => id === chart.viewId)?.name ?? '' })}</span>}
      {selected === 'adhoc' && draft.viewId && <span className="muted">{t('f1cViewFilterInherited')}</span>}
    </div>
    {selected === 'adhoc' && <>
      <ChartEditor fields={chartFields} views={app.views} value={draft} onChange={setDraft} />
      <div className="inline">
        <button type="button" className="primary" disabled={busy} onClick={() => void run(draft)}>{t('f1cAggregate')}</button>
        <label>{t('f1cSaveAsChart')} <input value={saveName} onChange={(event) => setSaveName(event.target.value)} maxLength={120} /></label>
        <button type="button" disabled={busy || !saveName.trim()} onClick={() => void (async () => {
          setBusy(true); setError('');
          try {
            await api(base + '/draft/charts', token, json('POST', { ...draft, name: saveName.trim(), type: effectiveType, style: effectiveStyle }));
            setNotice(t('f1cChartSavedNotice'));
          } catch (e) { setError(message(e)); } finally { setBusy(false); }
        })()}>{t('f1Save')}</button>
      </div>
    </>}
    {busy && <p role="status">{t('f1cAggregating')}</p>}
    {snapshotView ? <div className="stack"><p className="muted">{t('f1cSnapshotReadOnly')}</p>
      <ChartRenderer fields={chartFields} type={effectiveType} style={effectiveStyle}
        groupBy={(snapshotView.chart ?? chart)?.groupBy ?? draft.groupBy}
        measures={(snapshotView.chart ?? chart)?.measures ?? draft.measures}
        result={snapshotView.kind === 'aggregate' ? snapshotView.result : undefined}
        crosstab={snapshotView.kind === 'crosstab' ? snapshotView : undefined}
        timeZone={timeZone} directory={directory} timeFormat={timeFormat} /></div>
      : response && <ChartRenderer fields={chartFields} type={effectiveType} style={effectiveStyle}
        groupBy={response.chart?.groupBy ?? draft.groupBy}
        measures={response.chart?.measures ?? draft.measures}
        result={response.kind === 'aggregate' ? response.result : undefined}
        crosstab={response.kind === 'crosstab' ? response : undefined}
        timeZone={timeZone} directory={directory} />}
    {snapshots.length > 0 && <div className="stack"><h3>{t('f1cScheduledSnapshots')}</h3>
      <ul className="plain">{snapshots.map((snapshot) => <li key={snapshot.id} className="inline">
        <span>{snapshot.slotKey} · {new Date(snapshot.takenAt).toLocaleString(undefined, { timeZone, hourCycle: memberHourCycle(timeFormat) })} · {snapshot.status}</span>
        {snapshot.status === 'ok' && <button type="button" onClick={() => {
          const payload = snapshot.payload as AggregateResult | CrosstabBundle;
          setSnapshotView('rows' in payload
            ? { kind: 'aggregate', chart: chart ?? null, result: payload }
            : { kind: 'crosstab', chart: chart ?? null, ...(payload as CrosstabBundle) });
        }}>{t('f1ViewLabel')}</button>}
      </li>)}</ul>
      <p className="muted">{t('f1cSnapshotSavedNote')}</p>
    </div>}
  </section>;
}

export function ChartSettings({ app, token, fields, path, refresh }: {
  app: App; token: string; fields: Field[]; path: string; refresh: () => Promise<void>;
}) {
  const { t } = useLanguage();
  const [charts, setCharts] = useState<ChartDefinition[]>([]);
  const [editing, setEditing] = useState<ChartDraft & { id?: string }>({
    name: '', type: 'bar', groupBy: [], measures: [{ kind: 'count' }], conditions: [],
  });
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  async function load() {
    const configuration = await api<{ charts: ChartDefinition[] }>(path + '/draft/charts', token);
    setCharts(configuration.charts);
  }
  useEffect(() => { void load().catch((e) => setError(message(e))); }, [app.id]);

  async function save() {
    setBusy(true); setError('');
    try {
      const { id, ...value } = editing;
      const configuration = await api<{ charts: ChartDefinition[] }>(path + '/draft/charts' + (id ? '/' + id : ''), token,
        json(id ? 'PUT' : 'POST', value));
      setCharts(configuration.charts);
      setEditing({ name: '', type: 'bar', groupBy: [], measures: [{ kind: 'count' }], conditions: [] });
      setNotice(t('f1cChartDraftSaved'));
      await refresh();
    } catch (e) { setError(message(e)); } finally { setBusy(false); }
  }

  return <div className="stack">
    <h3>{t('f1cChart')}</h3>
    {error && <p role="alert" className="error">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <ul className="plain">{charts.map((chart) => <li key={chart.id} className="inline">
      <span>{chart.name} <span className="muted">· {chart.type}</span></span>
      <button type="button" disabled={busy} onClick={() => setEditing({
        id: chart.id, name: chart.name, type: chart.type, style: chart.style, groupBy: chart.groupBy,
        measures: chart.measures, conditions: chart.conditions ?? [], sort: chart.sort,
        viewId: chart.viewId, schedule: chart.schedule,
      })}>{t('f1Edit')}</button>
      <button type="button" disabled={busy} onClick={() => void (async () => {
        setBusy(true);
        try {
          const configuration = await api<{ charts: ChartDefinition[] }>(path + '/draft/charts/' + chart.id, token, json('DELETE'));
          setCharts(configuration.charts); await refresh();
        } catch (e) { setError(message(e)); } finally { setBusy(false); }
      })()}>{t('f1Delete')}</button>
    </li>)}</ul>
    <ChartEditor fields={expandChartFields(fields)} views={app.views} value={editing} saved
      onChange={(next) => setEditing({ ...next, id: editing.id })} />
    <button type="button" className="primary" disabled={busy || !editing.name.trim()} onClick={() => void save()}>
      {t(editing.id ? 'f1cSaveChartDraft' : 'f1cAddChartDraft')}</button>
  </div>;
}
