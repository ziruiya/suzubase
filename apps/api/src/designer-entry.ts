import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { withTenantTransaction, type TenantContext } from '@suzubase/db';
import { generateUniqueCode, tableRowLimit, type FieldAttributes, type Formula, type FormLayout, type RecordData } from '@suzubase/shared-types';
import { z } from 'zod';
import { appHttp, AppSchemaService } from './app-schema';
import { designerTemplates, labels } from './designer-templates';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { RecordService, recordHttp } from './records';
import { parseInput } from './validation';

export const designerCreateInput = z.strictObject({
  language: z.enum(['ja', 'zh']),
  templateId: z.string().refine((id) => designerTemplates.some((template) => template.id === id)).optional(),
  sampleData: z.boolean().default(false),
  audience: z.enum(['self', 'colleagues']).optional(),
}).refine(({ templateId, sampleData }) => Boolean(templateId) || !sampleData);

export const designerCatalog = designerTemplates.map(({ id, name, description, icon }) => ({ id, name, description, icon }));

const money: FieldAttributes = { decimalPlaces: 0, thousandsSeparator: true, unit: { symbol: '¥', position: 'prefix' } };

@ApiTags('app schema')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('apps/designer')
export class DesignerEntryController {
  constructor(private readonly schemas: AppSchemaService, private readonly records: RecordService) {}

  @Get()
  catalog() {
    return designerCatalog;
  }

  @Post()
  create(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const { language, templateId, sampleData, audience } = parseInput(designerCreateInput, body);
    // CORE-B1: the product default is "everyone in the workspace can view
    // and add records"; only an explicit 'self' keeps the creator-only
    // start. createApp applies the default onto the draft itself.
    const effectiveAudience = audience ?? 'colleagues';
    const template = designerTemplates.find(({ id }) => id === templateId);
    return withTenantTransaction(context, async (tx) => {
      const app = await this.schemas.createApp(context, {
        code: `${templateId ?? 'app'}-${randomUUID()}`,
        name: (template?.name ?? labels('新しいアプリ', '新建应用'))[language],
        initialAudience: effectiveAudience === 'self' ? 'creator-only' : 'everyone',
      }, tx);
      if (!template) return app;

      const ids = new Map<string, string>();
      const codes = new Set<string>();
      const layout: FormLayout = [];
      for (const { group, fields } of template.rows) {
        let groupFieldId: string | undefined;
        if (group) {
          const code = generateUniqueCode('group', codes);
          codes.add(code);
          const field = await this.schemas.addField(context, app.id, parseInput(appHttp.fieldInput, {
            name: group.label.ja, code, type: 'layout', layoutElement: { kind: 'group', text: group.label.ja },
            attributes: { labels: group.label },
          }), tx);
          groupFieldId = field.fieldId;
        }
        const cells: FormLayout[number]['cells'] = [];
        for (const spec of fields) {
          const code = generateUniqueCode(spec.money ? 'money' : spec.type, codes);
          codes.add(code);
          const childCodes = new Set<string>();
          const table = spec.children?.map((child) => {
            ids.set(child.key, randomUUID());
            const code = generateUniqueCode(child.money ? 'money' : child.type, childCodes);
            childCodes.add(code);
            return {
              fieldId: ids.get(child.key)!, name: child.label.ja, type: child.type,
              code,
              attributes: { labels: child.label, ...(child.money && money) },
              formula: child.product ? multiply(ids, child.product) : null,
            };
          });
          const field = await this.schemas.addField(context, app.id, parseInput(appHttp.fieldInput, {
            code, name: spec.label.ja, type: spec.type, required: spec.required,
            ...(spec.searchMode && { searchMode: spec.searchMode }),
            attributes: { labels: spec.label, ...(spec.money && money) },
            options: spec.choices?.map((label, index) => ({ label, value: `opt_${index + 1}` })),
            ...(spec.type === 'autoNumber' && {
              autoNumber: { enabled: true, prefix: 'NO-', nextValue: '1', padding: 4, scopeFieldId: null },
            }),
            ...(spec.product && { formula: multiply(ids, spec.product, spec.percent) }),
            ...(spec.sum && { formula: [{ kind: 'function', name: 'SUM', args: [[{ kind: 'field', fieldId: ids.get(spec.sum)! }]] }] }),
            ...(table && { table: { fields: table, minRows: 0, maxRows: tableRowLimit, addRows: true, deleteRows: true, reorderRows: true } }),
          }), tx);
          ids.set(spec.key, field.fieldId);
          if (groupFieldId) layout.push({ id: randomUUID(), groupFieldId, cells: [{ fieldId: field.fieldId, width: spec.width }] });
          else cells.push({ fieldId: field.fieldId, width: spec.width });
        }
        if (cells.length) layout.push({ id: randomUUID(), cells });
      }
      const { version } = await this.schemas.saveLayout(context, app.id, layout, tx);
      if (!sampleData) {
        // R2-A (A-M05) intent, now carried by createApp itself (CORE-B1):
        // the sharing default was applied to the open draft at creation,
        // so the later publish carries it; it is never silently dropped
        // when no sample data is requested.
        return { ...app, draftSchemaVersion: version, draftStatus: 'editing' as const };
      }

      // Records are written against a published schema through the same funnel as user entries.
      const published = await this.schemas.publish(context, app.id, undefined, tx, { shareWithColleagues: effectiveAudience === 'colleagues' });
      const grant = await this.schemas.writable(tx, context, app.id, 'create');
      const mapValues = (record: Record<string, string>): RecordData =>
        Object.fromEntries(Object.entries(record).map(([key, value]) => [ids.get(key)!, value]));
      for (const sample of template.samples) {
        const data = Object.fromEntries(Object.entries(sample).map(([key, value]) => [
          ids.get(key)!, typeof value === 'string' ? value : JSON.stringify(value.map((row) => ({
            rowId: randomUUID(), data: mapValues(row),
          }))),
        ]));
        await this.records.persistCreate(tx, context, app.id, parseInput(recordHttp.createInput, { data }).data, grant, 'api');
      }
      return published;
    });
  }
}

function multiply(ids: ReadonlyMap<string, string>, [left, right]: [string, string], percent = false): Formula {
  const formula: Formula = [
    { kind: 'field', fieldId: ids.get(left)! },
    { kind: 'field', fieldId: ids.get(right)! },
    { kind: 'operator', operator: '*' },
  ];
  if (percent) formula.push({ kind: 'number', value: '100' }, { kind: 'operator', operator: '/' });
  return formula;
}
