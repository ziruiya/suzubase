import { HttpException } from '@nestjs/common';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ApiTokenAction } from '@suzubase/shared-types';
import { z } from 'zod';
import { AppSchemaService } from './app-schema';
import { CommentService } from './comments';
import { CustomizationService } from './customization';
import { FileService } from './files';
import { GlobalSearchService, globalSearchInput } from './global-search';
import type { McpPrincipal } from './mcp-auth';
import { RecordService } from './records';
import { SpacesService } from './spaces';
import { SpaceTemplatesService } from './space-templates';
import { writeStandaloneTenantAudit } from './tenant-audit';
import { identifier, parseInput } from './validation';
import { WorkflowDefinitionService } from './workflow-definitions';
import { WorkflowRuntimeService } from './workflow-runtime';
import { WindowLimiter } from './window-limiter';

// J3: the 29 official-MCP-equivalent tools (brief section 1.3), each a
// thin protocol adapter over the SAME service layer the REST surface
// uses -- no tool touches the database directly. Annotations copy the
// official table (readOnlyHint / destructiveHint); annotations are
// hints only, the grading below is enforced server-side on every
// tools/call, and every call (success, denial, error) lands in the
// tenant audit trail as mcp.tool.call (brief closing standards 5/10).
//
// Grading freeze (brief 2.3 + main-line ruling):
//   read tools        OAuth view-family scope / sb1_ view
//   record writes     OAuth records:add|edit|delete / sb1_ create|edit|delete
//   status updates    workflow:execute on both axes
//   comments          OAuth comments:view|add / sb1_ view|create
//   file download     OAuth files:view / sb1_ view
//   schema reads      OAuth schema:view / sb1_ view (published surface) or
//                     manage where the service layer itself requires the
//                     app-management scope (settings, customization,
//                     process management, deploy status -- REST parity)
//   schema writes (7) sb1_ manage ONLY; OAuth refused (no schema:write
//                     scope exists; adding one is out of this group)
//   tenant-level tools (get-apps, search, spaces, add-app): no OAuth
//     scope category exists in the frozen 9-scope set, so an OAuth
//     principal is governed by its grant plus the service layer's own
//     ACL re-derivation; sb1_ never reaches them (application-bound,
//     the official token-filter precedent); sbg1_ reaches search only.
//     OAuth search additionally requires an in-grant appId (the REST
//     global-search surface refuses OAuth entirely; the tenant-wide
//     machine path is the sbg1_ token).

export interface McpServices {
  schema: AppSchemaService;
  records: RecordService;
  comments: CommentService;
  files: FileService;
  search: GlobalSearchService;
  customization: CustomizationService;
  workflowDefinitions: WorkflowDefinitionService;
  workflowRuntime: WorkflowRuntimeService;
  spaces: SpacesService;
  spaceTemplates: SpaceTemplatesService;
}

export interface McpToolGrade {
  /** Required OAuth scope; null = no scope category (grant + service ACL). */
  oauthScope: string | null;
  /** Schema-write family: OAuth refused outright (no schema:write scope). */
  oauthForbidden?: boolean;
  /** Required sb1_ action; null = application tokens cannot use the tool. */
  apiTokenAction: ApiTokenAction | null;
  /** sbg1_ search tokens may use the tool (search only). */
  searchToken?: boolean;
  /** args.appId is bound by the credential (sb1_ token app / OAuth grant apps). */
  appScoped?: boolean;
  /** OAuth calls must name an appId inside the grant (search). */
  oauthNeedsGrantApp?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean };
  inputSchema: Record<string, z.ZodType>;
  grade: McpToolGrade;
  run(services: McpServices, principal: McpPrincipal, args: Record<string, unknown>): Promise<CallToolResult>;
}

class McpDenied extends Error {}

function deny(message: string): never {
  throw new McpDenied(message);
}

export function jsonResult(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function errorResult(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function errorMessage(error: unknown): string {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    return typeof response === 'string' ? response : JSON.stringify(response);
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

function enforceGrade(principal: McpPrincipal, def: McpToolDefinition, args: Record<string, unknown>) {
  const grade = def.grade;
  if (principal.kind === 'search-token') {
    if (!grade.searchToken) deny('A search token may only use the kintone-search tool');
    return;
  }
  if (principal.kind === 'api-token') {
    if (!grade.apiTokenAction) deny('This tool is not available to application tokens');
    if (!principal.tokenActions!.includes(grade.apiTokenAction)) {
      deny(`The application token lacks the ${grade.apiTokenAction} action`);
    }
    if (grade.appScoped) {
      const appId = typeof args.appId === 'string' ? args.appId.toLowerCase() : '';
      if (appId !== principal.tokenAppId) deny('The application token is bound to a different application');
    }
    return;
  }
  // OAuth axis.
  if (grade.oauthForbidden) {
    deny('OAuth credentials cannot use schema write tools: no schema:write scope exists');
  }
  if (grade.oauthScope && !principal.scopes!.includes(grade.oauthScope)) {
    deny(`The OAuth grant lacks the ${grade.oauthScope} scope`);
  }
  if (grade.appScoped) {
    const appId = typeof args.appId === 'string' ? args.appId.toLowerCase() : '';
    if (!principal.appIds!.includes(appId)) deny('The OAuth grant does not cover this application');
  }
  if (grade.oauthNeedsGrantApp) {
    const appId = typeof args.appId === 'string' ? args.appId.toLowerCase() : '';
    if (!appId || !principal.appIds!.includes(appId)) {
      deny('OAuth search requires an appId inside the grant; tenant-wide search uses a search token');
    }
  }
}

const rateLimitPerMinute = () => {
  const value = Number(process.env.SUZUBASE_MCP_RATE_LIMIT_PER_MINUTE ?? 300);
  return Number.isSafeInteger(value) && value >= 0 ? value : 300;
};

/**
 * Executes one tool call with grading, per-credential window rate
 * limiting and complete audit (brief closing standards 5 and 10).
 * Never throws: outcomes are CallToolResult values.
 */
export async function executeMcpTool(
  services: McpServices, limiter: WindowLimiter,
  principal: McpPrincipal, def: McpToolDefinition, args: Record<string, unknown>,
): Promise<CallToolResult> {
  const credential = { kind: principal.kind, id: principal.credentialId };
  const target: Record<string, unknown> = { tool: def.name, credential };
  if (typeof args.appId === 'string') target.appId = args.appId;
  if (typeof args.recordId === 'string') target.recordId = args.recordId;
  const audit = async (outcome: 'ok' | 'denied' | 'error', error?: string) => {
    await writeStandaloneTenantAudit(principal.context, 'mcp.tool.call', {
      targetType: 'mcp-tool', targetId: def.name,
      denied: outcome === 'denied',
      detail: { ...target, ...(outcome === 'error' ? { result: 'error', error } : outcome === 'ok' ? { result: 'ok' } : {}) },
    });
  };
  try {
    const limit = rateLimitPerMinute();
    if (limit > 0 && limiter.exceeded(`mcp:${principal.kind}:${principal.credentialId}`, limit)) {
      deny('MCP rate limit exceeded for this credential');
    }
    enforceGrade(principal, def, args);
    const result = await def.run(services, principal, args);
    await audit('ok');
    return result;
  } catch (error) {
    const denied = error instanceof McpDenied
      || error instanceof HttpException && (error.getStatus() === 403 || error.getStatus() === 404);
    const message = errorMessage(error);
    await audit(denied ? 'denied' : 'error', denied ? undefined : message.slice(0, 300));
    return errorResult(message);
  }
}

const appIdArg = { appId: identifier };
const recordCursor = z.string().regex(/^[0-9]{1,19}$/);


/** Derives a schema code (^[a-z][a-z0-9_-]{0,63}$) from a display name. */
function slugifyCode(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  const withHead = /^[a-z]/.test(slug) ? slug : `app-${slug}`;
  return withHead.slice(0, 64).replace(/-+$/g, '') || 'app';
}

const layoutRow = z.object({
  id: z.string().min(1).max(120),
  groupFieldId: identifier.optional(),
  cells: z.array(z.object({
    fieldId: identifier,
    width: z.union([z.literal(3), z.literal(4), z.literal(6), z.literal(8), z.literal(9), z.literal(12)]),
  })).max(24),
});
const layoutArg = z.array(layoutRow).max(200);

export const MCP_TOOLS: McpToolDefinition[] = [
  // ---- Segment 1: protocol + read tools (13) -------------------------
  {
    name: 'kintone-get-apps',
    description: 'List applications visible to the credential. For OAuth principals the list is intersected with the grant applications.',
    annotations: { readOnlyHint: true },
    inputSchema: { spaceId: identifier.optional(), groupId: identifier.optional() },
    grade: { oauthScope: 'schema:view', apiTokenAction: null },
    run: async (services, principal, args) => {
      const apps = await services.schema.list(principal.context, false, {
        spaceId: args.spaceId as string | undefined,
        groupId: args.groupId as string | undefined,
      });
      if (principal.kind !== 'oauth') return jsonResult(apps);
      const granted = new Set(principal.appIds!);
      return jsonResult((apps as { id: string }[]).filter((app) => granted.has(app.id.toLowerCase())));
    },
  },
  {
    name: 'kintone-get-app',
    description: 'Get one application: published schema summary, fields, views and workflow states (the REST GET /apps/:appId surface).',
    annotations: { readOnlyHint: true },
    inputSchema: { ...appIdArg },
    grade: { oauthScope: 'schema:view', apiTokenAction: 'view', appScoped: true },
    run: async (services, principal, args) =>
      jsonResult(await services.schema.getPublished(principal.context, args.appId as string)),
  },
  {
    name: 'kintone-get-form-fields',
    description: 'Get the published field definitions of an application (fieldId, code, type, options).',
    annotations: { readOnlyHint: true },
    inputSchema: { ...appIdArg },
    grade: { oauthScope: 'schema:view', apiTokenAction: 'view', appScoped: true },
    run: async (services, principal, args) => {
      const app = await services.schema.getPublished(principal.context, args.appId as string);
      return jsonResult({ fields: app.fields });
    },
  },
  {
    name: 'kintone-get-form-layout',
    description: 'Get the published form layout of an application (rows of cells referencing fieldIds).',
    annotations: { readOnlyHint: true },
    inputSchema: { ...appIdArg },
    grade: { oauthScope: 'schema:view', apiTokenAction: 'view', appScoped: true },
    run: async (services, principal, args) => {
      const app = await services.schema.getPublished(principal.context, args.appId as string);
      return jsonResult({ formLayout: app.formLayout });
    },
  },
  {
    name: 'kintone-get-process-management',
    description: 'Get the workflow (process management) definition state of an application: enabled flag, versions and the current draft graph.',
    annotations: { readOnlyHint: true },
    inputSchema: { ...appIdArg },
    grade: { oauthScope: 'schema:view', apiTokenAction: 'manage', appScoped: true },
    run: async (services, principal, args) =>
      jsonResult(await services.workflowDefinitions.settings(principal.context, args.appId as string)),
  },
  {
    name: 'kintone-get-app-deploy-status',
    description: 'Get the deploy state of an application: draft version, published version and whether unpublished changes exist. Publishes are synchronous, so a present draft is the only not-deployed state.',
    annotations: { readOnlyHint: true },
    inputSchema: { ...appIdArg },
    grade: { oauthScope: 'schema:view', apiTokenAction: 'manage', appScoped: true },
    run: async (services, principal, args) => {
      const app = await services.schema.settings(principal.context, args.appId as string);
      return jsonResult({
        appId: app.id,
        draftStatus: app.draftStatus,
        draftSchemaVersion: app.draftSchemaVersion,
        publishedSchemaVersion: app.publishedSchemaVersion,
        deployed: app.draftSchemaVersion === null,
      });
    },
  },
  {
    name: 'kintone-get-general-settings',
    description: 'Get the general settings of an application (name, description, feature toggles, attachment limits and more).',
    annotations: { readOnlyHint: true },
    inputSchema: { ...appIdArg },
    grade: { oauthScope: 'schema:view', apiTokenAction: 'manage', appScoped: true },
    run: async (services, principal, args) =>
      jsonResult(await services.schema.settings(principal.context, args.appId as string)),
  },
  {
    name: 'kintone-get-customization',
    description: 'List the JavaScript / CSS customization resources of an application (metadata only, no file contents).',
    annotations: { readOnlyHint: true },
    inputSchema: { ...appIdArg },
    grade: { oauthScope: 'schema:view', apiTokenAction: 'manage', appScoped: true },
    run: async (services, principal, args) =>
      jsonResult(await services.customization.list(principal.context, args.appId as string)),
  },
  {
    name: 'kintone-get-records',
    description: 'List records of an application (cursor page, newest first). Record data is keyed by fieldId and every value is a string in SuzuBase record format: numbers as decimal strings, multi-choice and attachment values as JSON strings. Use viewId to read through a saved view, workflowState to filter by workflow state.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      ...appIdArg,
      viewId: identifier.optional(),
      after: recordCursor.optional(),
      limit: z.number().int().min(1).max(100).optional(),
      workflowState: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).optional(),
    },
    grade: { oauthScope: 'records:view', apiTokenAction: 'view', appScoped: true },
    run: async (services, principal, args) => jsonResult(await services.records.list(
      principal.context, args.appId as string, {
        view: args.viewId as string | undefined,
        after: args.after as string | undefined,
        limit: args.limit as number | undefined,
        workflowState: args.workflowState as string | undefined,
      })),
  },
  {
    name: 'kintone-get-record-comments',
    description: 'List comments on one record (cursor page).',
    annotations: { readOnlyHint: true },
    inputSchema: { ...appIdArg, recordId: identifier, after: identifier.optional() },
    grade: { oauthScope: 'comments:view', apiTokenAction: 'view', appScoped: true },
    run: async (services, principal, args) => jsonResult(await services.comments.list(
      principal.context, args.appId as string, args.recordId as string, args.after as string | undefined)),
  },
  {
    name: 'kintone-download-file',
    description: 'Download an attachment file by fileId. The file content is returned as an embedded resource (base64), not written to any server directory.',
    annotations: { readOnlyHint: true },
    inputSchema: { ...appIdArg, fileId: identifier },
    grade: { oauthScope: 'files:view', apiTokenAction: 'view', appScoped: true },
    run: async (services, principal, args) => {
      const appId = args.appId as string;
      const fileId = args.fileId as string;
      const { file } = await services.files.readAuthorized(principal.context, appId, fileId);
      const streamable = await services.files.download(principal.context, appId, fileId);
      const chunks: Buffer[] = [];
      for await (const chunk of streamable.getStream()) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      }
      const data = Buffer.concat(chunks);
      return {
        content: [
          { type: 'text', text: JSON.stringify({ fileId, name: file.name, size: data.length }) },
          {
            type: 'resource',
            resource: {
              uri: `suzubase://apps/${appId}/files/${fileId}`,
              mimeType: (file as { contentType?: string }).contentType ?? 'application/octet-stream',
              blob: data.toString('base64'),
            },
          },
        ],
      };
    },
  },
  {
    name: 'kintone-get-space',
    description: 'Get one space by id.',
    annotations: { readOnlyHint: true },
    inputSchema: { spaceId: identifier },
    grade: { oauthScope: null, apiTokenAction: null },
    run: async (services, principal, args) =>
      jsonResult(await services.spaces.getSpace(principal.context, args.spaceId as string)),
  },
  {
    name: 'kintone-search',
    description: 'Full-text search across the tenant (records and comments), the REST GET /search/global surface. Visibility is re-derived from the credential issuer current ACL on every call.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      q: z.string().trim().min(1).max(512),
      type: z.enum(['record', 'comment']).optional(),
      appId: identifier.optional(),
      spaceId: z.string().optional(),
      sort: z.enum(['relevance', 'created']).optional(),
      cursor: z.string().min(1).max(4096).optional(),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      creator: identifier.optional(),
    },
    grade: { oauthScope: null, apiTokenAction: null, searchToken: true, oauthNeedsGrantApp: true },
    run: async (services, principal, args) => jsonResult(await services.search.search(
      principal.context, parseInput(globalSearchInput, {
        q: args.q, type: args.type, appId: args.appId, spaceId: args.spaceId,
        sort: args.sort, cursor: args.cursor, from: args.from, to: args.to, creator: args.creator,
      }))),
  },
  // ---- Segment 2: record write tools (5) ------------------------------
  {
    name: 'kintone-add-records',
    description: 'Create records in one application (batch, per-item results). Record data keys are fieldIds and every value is a string (numbers as decimal strings, multi-value and attachment fields as JSON strings referencing existing fileIds), identical to the REST data shape.',
    annotations: { readOnlyHint: false },
    inputSchema: {
      ...appIdArg,
      records: z.array(z.object({
        data: z.record(identifier, z.string()),
        categoryIds: z.array(identifier).optional(),
      })).min(1).max(100),
    },
    grade: { oauthScope: 'records:add', apiTokenAction: 'create', appScoped: true },
    run: async (services, principal, args) => jsonResult(await services.records.batchCreate(
      principal.context, args.appId as string,
      args.records as { data: Record<string, string>; categoryIds?: string[] }[])),
  },
  {
    name: 'kintone-update-records',
    description: 'Update records by id with optimistic-concurrency revisions. Items are applied in order; when any item fails the call returns an error whose body carries the per-item results (there is no multi-record atomic primitive in the service layer).',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      ...appIdArg,
      records: z.array(z.object({
        id: identifier,
        revision: z.int().min(1).max(2147483647),
        data: z.record(identifier, z.string()),
        categoryIds: z.array(identifier).optional(),
      })).min(1).max(100),
    },
    grade: { oauthScope: 'records:edit', apiTokenAction: 'edit', appScoped: true },
    run: async (services, principal, args) => {
      const items = args.records as { id: string; revision: number; data: Record<string, string>; categoryIds?: string[] }[];
      const results: unknown[] = [];
      let failed = false;
      for (const [index, item] of items.entries()) {
        try {
          const record = await services.records.update(principal.context, args.appId as string, item.id, {
            data: item.data, revision: item.revision, categoryIds: item.categoryIds,
          });
          results.push({ index, id: item.id, status: 200, record });
        } catch (error) {
          failed = true;
          results.push({ index, id: item.id, error: errorMessage(error) });
        }
      }
      if (failed) throw new Error(JSON.stringify({ results }));
      return jsonResult({ results });
    },
  },
  {
    name: 'kintone-delete-records',
    description: 'Delete records by id with optimistic-concurrency revisions (soft delete into the recycle bin, audited as record egress). Items are applied in order; any failure fails the call with per-item results in the error body.',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      ...appIdArg,
      records: z.array(z.object({
        id: identifier,
        revision: z.int().min(1).max(2147483647),
      })).min(1).max(100),
    },
    grade: { oauthScope: 'records:delete', apiTokenAction: 'delete', appScoped: true },
    run: async (services, principal, args) => {
      const items = args.records as { id: string; revision: number }[];
      const results: unknown[] = [];
      let failed = false;
      for (const [index, item] of items.entries()) {
        try {
          await services.records.changeLifecycle(principal.context, args.appId as string, item.id, item.revision, false, undefined, true);
          results.push({ index, id: item.id, status: 200 });
        } catch (error) {
          failed = true;
          results.push({ index, id: item.id, error: errorMessage(error) });
        }
      }
      if (failed) throw new Error(JSON.stringify({ results }));
      return jsonResult({ results });
    },
  },
  {
    name: 'kintone-update-statuses',
    description: 'Run one process-management action over a batch of records (assignee/status transition), returning per-item outcomes including countersign-pending states.',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      ...appIdArg,
      actionId: identifier,
      items: z.array(z.object({
        recordId: identifier,
        revision: z.int().min(1).max(2147483647),
        comment: z.string().max(10000).optional(),
      })).min(1).max(100),
    },
    grade: { oauthScope: 'workflow:execute', apiTokenAction: 'workflow:execute', appScoped: true },
    run: async (services, principal, args) => jsonResult(await services.workflowRuntime.batch(
      principal.context, args.appId as string, {
        actionId: args.actionId as string,
        items: args.items as { recordId: string; revision: number; comment?: string }[],
      })),
  },
  {
    name: 'kintone-add-record-comment',
    description: 'Post a comment on a record, optionally mentioning tenant members by userId.',
    annotations: { readOnlyHint: false },
    inputSchema: {
      ...appIdArg,
      recordId: identifier,
      text: z.string().min(1).max(4000),
      mentions: z.array(identifier).max(20).optional(),
    },
    grade: { oauthScope: 'comments:add', apiTokenAction: 'create', appScoped: true },
    run: async (services, principal, args) => {
      const parts: ({ kind: 'text'; text: string } | { kind: 'mention'; userId: string })[] = [
        { kind: 'text', text: args.text as string },
        ...((args.mentions as string[] | undefined) ?? []).map((userId) => ({ kind: 'mention' as const, userId })),
      ];
      return jsonResult(await services.comments.create(
        principal.context, args.appId as string, args.recordId as string, { parts }));
    },
  },
  // ---- Segment 3: schema and space write tools (11) -------------------
  {
    name: 'kintone-add-app',
    description: 'Create a new application (draft) in the tenant, optionally inside a space. When code is omitted it is derived from the name.',
    annotations: { readOnlyHint: false },
    inputSchema: {
      name: z.string().min(1).max(120),
      code: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).optional(),
      spaceId: identifier.optional(),
    },
    grade: { oauthScope: null, apiTokenAction: null },
    run: async (services, principal, args) => {
      const name = args.name as string;
      const code = (args.code as string | undefined) ?? slugifyCode(name);
      return jsonResult(await services.schema.createApp(principal.context, {
        name, code, spaceId: args.spaceId as string | undefined,
      }));
    },
  },
  {
    name: 'kintone-add-form-fields',
    description: 'Add fields to the application DRAFT schema (never the published schema directly; publish with kintone-deploy-app). Option-typed fields (radio/checkbox/select/multiselect) require options.',
    annotations: { readOnlyHint: false },
    inputSchema: {
      ...appIdArg,
      fields: z.array(z.object({
        name: z.string().min(1).max(120),
        code: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).optional(),
        type: z.enum(['text', 'multiline', 'number', 'radio', 'checkbox', 'select', 'multiselect',
          'date', 'time', 'datetime', 'url', 'phone', 'email', 'autoNumber', 'attachment', 'user',
          'organization', 'group', 'richText', 'calculation', 'lookup', 'table', 'related', 'layout']),
        required: z.boolean().optional(),
        options: z.array(z.object({ value: z.string(), label: z.string().optional() })).max(200).optional(),
      })).min(1).max(50),
    },
    grade: { oauthScope: null, oauthForbidden: true, apiTokenAction: 'manage', appScoped: true },
    run: async (services, principal, args) => {
      const defs = args.fields as { name: string; code?: string; type: string; required?: boolean; options?: { value: string; label?: string }[] }[];
      const created: unknown[] = [];
      for (const def of defs) {
        created.push(await services.schema.addField(principal.context, args.appId as string, {
          name: def.name,
          code: def.code ?? slugifyCode(def.name),
          type: def.type,
          required: def.required ?? false,
          uniqueValue: false,
          options: (def.options ?? []).map((option) => ({
            value: option.value, label: option.label ?? option.value, disabled: false,
          })),
        } as never));
      }
      return jsonResult({ fields: created });
    },
  },
  {
    name: 'kintone-update-form-fields',
    description: 'Patch fields of the application DRAFT schema. The patch is the field-property subset to change (name, code, required, options, ...); at least one property per field.',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      ...appIdArg,
      fields: z.array(z.object({
        fieldId: identifier,
        patch: z.record(z.string(), z.unknown()),
      })).min(1).max(50),
    },
    grade: { oauthScope: null, oauthForbidden: true, apiTokenAction: 'manage', appScoped: true },
    run: async (services, principal, args) => {
      const items = args.fields as { fieldId: string; patch: Record<string, unknown> }[];
      const updated: unknown[] = [];
      for (const item of items) {
        updated.push(await services.schema.editField(
          principal.context, args.appId as string, item.fieldId, item.patch as never));
      }
      return jsonResult({ fields: updated });
    },
  },
  {
    name: 'kintone-delete-form-fields',
    description: 'Remove fields from the application DRAFT schema.',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      ...appIdArg,
      fieldIds: z.array(identifier).min(1).max(50),
    },
    grade: { oauthScope: null, oauthForbidden: true, apiTokenAction: 'manage', appScoped: true },
    run: async (services, principal, args) => {
      const removed: string[] = [];
      for (const fieldId of args.fieldIds as string[]) {
        await services.schema.editField(principal.context, args.appId as string, fieldId, null);
        removed.push(fieldId);
      }
      return jsonResult({ removed });
    },
  },
  {
    name: 'kintone-update-form-layout',
    description: 'Replace the whole form layout of the application DRAFT schema (rows of field cells; widths are 3, 4, 6, 8, 9 or 12). Optimistic concurrency uses the current draft layout revision.',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      ...appIdArg,
      formLayout: layoutArg,
    },
    grade: { oauthScope: null, oauthForbidden: true, apiTokenAction: 'manage', appScoped: true },
    run: async (services, principal, args) => {
      const draft = await services.schema.getDraft(principal.context, args.appId as string);
      const saved = await services.schema.saveLayout(
        principal.context, args.appId as string, args.formLayout as never, undefined, draft.layoutRevision);
      return jsonResult(saved ?? { saved: true });
    },
  },
  {
    name: 'kintone-patch-form-layout',
    description: 'Patch the DRAFT form layout row-wise: replace a row (matched by its row id), append a row, or remove a row by id. Operations apply in order against the current draft layout revision.',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      ...appIdArg,
      operations: z.array(z.object({
        op: z.enum(['replace', 'append', 'remove']),
        row: layoutRow.optional(),
        rowId: z.string().min(1).optional(),
      })).min(1).max(50),
    },
    grade: { oauthScope: null, oauthForbidden: true, apiTokenAction: 'manage', appScoped: true },
    run: async (services, principal, args) => {
      const appId = args.appId as string;
      const draft = await services.schema.getDraft(principal.context, appId);
      const rows = [...(draft.formLayout as { id: string }[])];
      const operations = args.operations as { op: string; row?: { id: string }; rowId?: string }[];
      for (const operation of operations) {
        if (operation.op === 'append') {
          if (!operation.row) deny('append requires a row');
          rows.push(operation.row);
        } else if (operation.op === 'replace') {
          if (!operation.row) deny('replace requires a row');
          const index = rows.findIndex((row) => row.id === operation.row!.id);
          if (index < 0) deny(`layout row ${operation.row.id} does not exist`);
          rows[index] = operation.row;
        } else {
          const rowId = operation.rowId ?? operation.row?.id;
          if (!rowId) deny('remove requires rowId');
          const index = rows.findIndex((row) => row.id === rowId);
          if (index < 0) deny(`layout row ${rowId} does not exist`);
          rows.splice(index, 1);
        }
      }
      const saved = await services.schema.saveLayout(
        principal.context, appId, rows as never, undefined, draft.layoutRevision);
      return jsonResult(saved ?? { saved: true });
    },
  },
  {
    name: 'kintone-deploy-app',
    description: 'Publish the application DRAFT schema (deploy). The service-layer publish impact gate is an invariant and applies exactly as on the REST surface.',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: { ...appIdArg },
    grade: { oauthScope: null, oauthForbidden: true, apiTokenAction: 'manage', appScoped: true },
    run: async (services, principal, args) => {
      const result = await services.schema.publish(principal.context, args.appId as string);
      return jsonResult(result ?? { deployed: true, appId: args.appId as string });
    },
  },
  {
    name: 'kintone-update-general-settings',
    description: 'Update application general settings (the provided subset only).',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      ...appIdArg,
      name: z.string().min(1).max(120).optional(),
      description: z.string().max(4000).optional(),
      localDrafts: z.boolean().optional(),
      commentsEnabled: z.boolean().optional(),
      inlineEditEnabled: z.boolean().optional(),
      thumbnailsEnabled: z.boolean().optional(),
      historyDisabled: z.boolean().optional(),
      maintenanceMode: z.boolean().optional(),
      searchExcluded: z.boolean().optional(),
      fiscalYearStartMonth: z.int().min(1).max(12).optional(),
      titleFieldId: identifier.nullable().optional(),
      icon: z.string().max(64).nullable().optional(),
      themeColor: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().optional(),
    },
    grade: { oauthScope: null, oauthForbidden: true, apiTokenAction: 'manage', appScoped: true },
    run: async (services, principal, args) => {
      const { appId, ...patch } = args;
      const input = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
      if (Object.keys(input).length === 0) deny('at least one setting must be provided');
      return jsonResult(await services.schema.settings(principal.context, appId as string, input as never));
    },
  },
  {
    name: 'kintone-add-space-from-template',
    description: 'Create a space from a space template.',
    annotations: { readOnlyHint: false },
    inputSchema: {
      templateId: identifier,
      name: z.string().min(1).max(120),
    },
    grade: { oauthScope: null, apiTokenAction: null },
    run: async (services, principal, args) => jsonResult(await services.spaceTemplates.createSpace(
      principal.context, args.templateId as string, { name: args.name as string })),
  },
  {
    name: 'kintone-update-space',
    description: 'Patch space metadata (the provided subset only).',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      spaceId: identifier,
      name: z.string().min(1).max(120).optional(),
      visibility: z.enum(['public', 'members-only']).optional(),
      category: z.string().max(60).nullable().optional(),
      portalMultiTopic: z.boolean().optional(),
      lockMembership: z.boolean().optional(),
      onlyAdminsCreateApps: z.boolean().optional(),
      searchExcluded: z.boolean().optional(),
    },
    grade: { oauthScope: null, apiTokenAction: null },
    run: async (services, principal, args) => {
      const { spaceId, ...patch } = args;
      const input = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
      if (Object.keys(input).length === 0) deny('at least one property must be provided');
      return jsonResult(await services.spaces.patchSpace(principal.context, spaceId as string, input as never));
    },
  },
  {
    name: 'kintone-delete-space',
    description: 'Delete a space.',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: { spaceId: identifier },
    grade: { oauthScope: null, apiTokenAction: null },
    run: async (services, principal, args) => {
      const result = await services.spaces.deleteSpace(principal.context, args.spaceId as string);
      return jsonResult(result ?? { deleted: true, spaceId: args.spaceId as string });
    },
  },
];
