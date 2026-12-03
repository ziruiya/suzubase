import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import type { PortalPage, PortalWidgetInstance, TopicEmbed } from '@suzubase/db';
import { sanitizeRichText } from './rich-text';
import { identifier } from './validation';

/**
 * Contract III widget registry (R4 first release, closed set). The layout
 * document is never an authorization source: this module only validates
 * shape and limits. Every data read re-evaluates EffectiveAccess in
 * WidgetDataService (portal.ts) against the widget's target.
 */

const title = z.string().trim().max(200).optional();
const limit = (fallback: number) => z.int().min(1).max(50).default(fallback);

export const widgetConfigSchemas = {
  'announcements': z.strictObject({ title, limit: limit(10) }),
  'process-inbox': z.strictObject({ title, limit: limit(20) }),
  'notifications': z.strictObject({ title, limit: limit(10) }),
  'space-list': z.strictObject({ title }),
  'app-grid': z.strictObject({
    title, spaceId: identifier.nullable().optional(), groupId: identifier.optional(), showCreate: z.boolean().default(true),
  }),
  'chart': z.strictObject({ title, appId: identifier, chartId: z.string().min(1).max(128) }),
  'record-list': z.strictObject({
    title, appId: identifier, viewId: z.string().min(1).max(128).optional(),
    fieldIds: z.array(z.string().min(1).max(128)).max(20).optional(),
    limit: z.int().min(1).max(100).default(20),
  }),
  'rich-text': z.strictObject({ title, bodyHtml: z.string().min(1).max(20000) }),
} as const;

export type WidgetTypeId = keyof typeof widgetConfigSchemas;

export const widgetRegistry: Record<WidgetTypeId, {
  schemaVersion: 1;
  configSchema: (typeof widgetConfigSchemas)[WidgetTypeId];
  defaultLayout: { w: number; h: number };
  minLayout: { w: number; h: number };
}> = {
  'announcements': { schemaVersion: 1, configSchema: widgetConfigSchemas['announcements'], defaultLayout: { w: 12, h: 4 }, minLayout: { w: 3, h: 2 } },
  'process-inbox': { schemaVersion: 1, configSchema: widgetConfigSchemas['process-inbox'], defaultLayout: { w: 6, h: 5 }, minLayout: { w: 3, h: 2 } },
  'notifications': { schemaVersion: 1, configSchema: widgetConfigSchemas['notifications'], defaultLayout: { w: 6, h: 5 }, minLayout: { w: 3, h: 2 } },
  'space-list': { schemaVersion: 1, configSchema: widgetConfigSchemas['space-list'], defaultLayout: { w: 12, h: 4 }, minLayout: { w: 3, h: 2 } },
  'app-grid': { schemaVersion: 1, configSchema: widgetConfigSchemas['app-grid'], defaultLayout: { w: 12, h: 6 }, minLayout: { w: 3, h: 2 } },
  'chart': { schemaVersion: 1, configSchema: widgetConfigSchemas['chart'], defaultLayout: { w: 6, h: 5 }, minLayout: { w: 3, h: 3 } },
  'record-list': { schemaVersion: 1, configSchema: widgetConfigSchemas['record-list'], defaultLayout: { w: 12, h: 6 }, minLayout: { w: 3, h: 2 } },
  'rich-text': { schemaVersion: 1, configSchema: widgetConfigSchemas['rich-text'], defaultLayout: { w: 12, h: 3 }, minLayout: { w: 3, h: 1 } },
};

export function isWidgetType(typeId: string): typeId is WidgetTypeId {
  return Object.prototype.hasOwnProperty.call(widgetRegistry, typeId);
}

/** Target app of a referencing widget, when it has one. */
export function widgetAppId(instance: PortalWidgetInstance): string | null {
  if ((instance.typeId === 'chart' || instance.typeId === 'record-list')
    && typeof instance.config.appId === 'string') return instance.config.appId;
  return null;
}

const layoutSchema = z.strictObject({
  x: z.int().min(0).max(11), y: z.int().min(0).max(999),
  w: z.int().min(1).max(12), h: z.int().min(1).max(40),
});

const rawWidgetSchema = z.strictObject({
  instanceId: z.string().min(1).max(64),
  typeId: z.string().min(1).max(64),
  config: z.record(z.string(), z.unknown()),
  layout: layoutSchema,
});

const rawPageSchema = z.strictObject({
  id: z.string().min(1).max(64),
  title: z.string().trim().max(120),
  widgets: z.array(rawWidgetSchema).max(50),
});

const MAX_CONFIG_BYTES = 16 * 1024;
const MAX_DOCUMENT_BYTES = 256 * 1024;

function fail(message: string): never {
  throw new BadRequestException(message);
}

/**
 * Validate a whole layout document (fail closed). Known widget types get
 * their config schema applied (defaults filled, rich text sanitized);
 * unknown typeIds are preserved verbatim — never executed, never rendered —
 * per contract III. Returns the normalized document to store.
 */
export function validatePortalPages(input: unknown): PortalPage[] {
  const parsed = z.array(rawPageSchema).min(1).max(8).safeParse(input);
  if (!parsed.success) fail(`Invalid portal layout: ${parsed.error.issues[0]?.message ?? 'shape'}`);
  const pages = parsed.data as PortalPage[];
  if (Buffer.byteLength(JSON.stringify(pages), "utf8") > MAX_DOCUMENT_BYTES) fail('Portal layout document is too large');
  const pageIds = new Set<string>();
  const instanceIds = new Set<string>();
  for (const page of pages) {
    if (pageIds.has(page.id)) fail(`Duplicate page id ${page.id}`);
    pageIds.add(page.id);
    for (const widget of page.widgets) {
      if (instanceIds.has(widget.instanceId)) fail(`Duplicate widget instance id ${widget.instanceId}`);
      instanceIds.add(widget.instanceId);
      if (Buffer.byteLength(JSON.stringify(widget.config), "utf8") > MAX_CONFIG_BYTES) {
        fail(`Widget ${widget.instanceId} config is too large`);
      }
      if (!isWidgetType(widget.typeId)) continue; // preserved, inert
      const entry = widgetRegistry[widget.typeId];
      if (widget.layout.w < entry.minLayout.w || widget.layout.h < entry.minLayout.h) {
        fail(`Widget ${widget.instanceId} is below the minimum layout for ${widget.typeId}`);
      }
      const config = entry.configSchema.safeParse(widget.config);
      if (!config.success) {
        fail(`Widget ${widget.instanceId} (${widget.typeId}) config is invalid: ${config.error.issues[0]?.message ?? 'shape'}`);
      }
      widget.config = config.data as Record<string, unknown>;
      if (widget.typeId === 'rich-text') {
        const clean = sanitizeRichText(String(widget.config.bodyHtml ?? ''));
        if (!clean) fail(`Widget ${widget.instanceId} rich text is empty after sanitization`);
        widget.config = { ...widget.config, bodyHtml: clean };
      }
    }
    // Layout rectangles on one page must not overlap (fail closed).
    for (let i = 0; i < page.widgets.length; i++) {
      for (let j = i + 1; j < page.widgets.length; j++) {
        const a = page.widgets[i].layout; const b = page.widgets[j].layout;
        if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) {
          fail(`Widgets ${page.widgets[i].instanceId} and ${page.widgets[j].instanceId} overlap on page ${page.id}`);
        }
      }
    }
  }
  return pages;
}

/** Topic post embeds (R4-06): structured references, authorized at read time. */
export const topicEmbedSchema = z.strictObject({
  kind: z.enum(['record-list', 'chart']),
  appId: identifier,
  viewId: z.string().min(1).max(128).optional(),
  chartId: z.string().min(1).max(128).optional(),
}).refine((embed) => embed.kind !== 'chart' || Boolean(embed.chartId), {
  message: 'chart embeds require chartId',
}).refine((embed) => embed.kind !== 'record-list' || !embed.chartId, {
  message: 'record-list embeds do not take chartId',
});

export const topicEmbedInput = z.array(topicEmbedSchema).max(5);

export type TopicEmbedInput = z.infer<typeof topicEmbedInput>;

/** Convert a validated embed to the equivalent widget instance for providers. */
export function embedToWidget(embed: TopicEmbed, index: number): PortalWidgetInstance {
  return {
    instanceId: `embed-${index}`,
    typeId: embed.kind,
    config: embed.kind === 'chart'
      ? { appId: embed.appId, chartId: embed.chartId }
      : { appId: embed.appId, ...(embed.viewId ? { viewId: embed.viewId } : {}), limit: 20 },
    layout: { x: 0, y: 0, w: 12, h: 6 },
  };
}

/** The R1 fixed shell as the R4 home portal document (mirrors migration 0059). */
export const HOME_PORTAL_PAGES: PortalPage[] = [{
  id: 'home',
  title: 'Home',
  widgets: [
    { instanceId: 'home-announcements', typeId: 'announcements', config: { limit: 10 }, layout: { x: 0, y: 0, w: 12, h: 4 } },
    { instanceId: 'home-process-inbox', typeId: 'process-inbox', config: { limit: 20 }, layout: { x: 0, y: 4, w: 6, h: 5 } },
    { instanceId: 'home-notifications', typeId: 'notifications', config: { limit: 10 }, layout: { x: 6, y: 4, w: 6, h: 5 } },
    { instanceId: 'home-space-list', typeId: 'space-list', config: {}, layout: { x: 0, y: 9, w: 12, h: 4 } },
    { instanceId: 'home-app-grid', typeId: 'app-grid', config: { showCreate: true }, layout: { x: 0, y: 13, w: 12, h: 6 } },
  ],
}];
