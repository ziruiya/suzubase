// X-W5: external applications (spec BATCH3D-XW5-SPEC-20261212, frozen).
//
// Surfaces:
//  - tenant/external-connections: connection definitions (admin only).
//    Credentials are gcm1-encrypted at rest and NEVER returned; read
//    views expose credentialSet only (spec 5.2).
//  - tenant/external-apps: external app definitions bound to a normal
//    SuzuBase app row (fields, ACL, app lists all ride the existing app
//    framework, spec 5.1 / R-8), plus definition-time verification
//    (spec 3.5) and the member records gateway below.
//  - tenant/external-apps/:appId/records: the live records surface.
//    External record content is fetched write-through on every call and
//    is NEVER persisted in SuzuBase (spec 0-4 / 1.2 N3); the internal
//    /apps/:appId/records routes refuse external apps explicitly.
//
// Every surface is behind the xw5-external-apps feature gate (N1-17):
// deferred means invisible to everyone, preview means tenant admins
// only. Nothing here bypasses FeatureGateService.
//
// Main-line rulings implemented:
//  - U-11: private-network access exists ONLY for relational-DB
//    connections, per-connection, explicitly enabled by a tenant
//    administrator with the W2 caveat acknowledged; addresses are
//    checked and pinned on every connect. REST stays public-only.
//  - U-12: lookups whose source is an external app resolve live and
//    never copy snapshot values (see records.ts / record-query.ts).
import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, HttpException,
  Injectable, NotFoundException, Param, Post, Put, Query, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, apps, eq, externalAppFields, externalApps, externalConnections, sql,
  tenantMembers, withTenantTransaction,
  type ExternalConflictDetection, type ExternalDbConfig, type ExternalEntityConfig,
  type ExternalEntityDb, type ExternalEntityRest, type ExternalRestConfig,
  type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import type { FieldDefinition } from '@suzubase/shared-types';
import { z } from 'zod';
import { AppSchemaService } from './app-schema';
import { AuthorizationService } from './authorization';
import { decryptWebhookSecret, encryptWebhookSecret } from './automation-webhook';
import {
  DbSourceClient, ExternalCallFailure, RestSourceClient, checkExternalRestUrl,
  fromInternalValue, toInternalValue, type ExternalFailureCategory,
} from './external-transport';
import { FeatureGateService } from './feature-gates';
import { normalizeValue } from './field-values';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { writeTenantAudit } from './tenant-audit';
import { identifier, parseInput } from './validation';

export const XW5_FEATURE_ID = 'xw5-external-apps';

// Caveat texts (spec 5.4). W1 is shown on the external records surface,
// W2 must be acknowledged when a connection is created or its private
// network flag is enabled, W3 is shown when an app without conflict
// detection is enabled.
export const XW5_CAVEAT_W1 = {
  ja: 'このアプリのデータは外部システムに保存されています。表示・編集できる範囲は、外部システム側の権限設定によって決まります。SuzuBase のアプリ権限と外部システムの権限は別々に管理されています。',
  zh: '本应用的数据保存在外部系统中。可查看与编辑的范围由外部系统一侧的权限设置决定。SuzuBase 的应用权限与外部系统的权限是分别管理的。',
};
export const XW5_CAVEAT_W2 = {
  ja: 'この接続で使う外部アカウントがアクセスできるデータは、この接続を使うすべての利用者が（SuzuBase のアプリ権限の範囲内で）参照・更新できる場合があります。外部側では最小限の権限のアカウントを使用してください。行単位の権限は SuzuBase では制御できません。',
  zh: '使用本连接的外部账号所能访问的数据，可能被所有使用本连接的用户（在 SuzuBase 应用权限范围内）查看或更新。请在外部一侧使用最小权限账号。行级权限无法在 SuzuBase 一侧控制。',
};
export const XW5_CAVEAT_W3 = {
  ja: 'この接続では、他の利用者が外部側で加えた変更との競合を検出できません。保存時に外部側の新しい内容で上書きされる場合があります。',
  zh: '本连接无法检测与他人在外部一侧所做修改的冲突。保存时可能覆盖外部一侧的较新内容。',
};

// ---------------------------------------------------------------------------
// Input schemas.
// ---------------------------------------------------------------------------

const headerPair = z.strictObject({ name: z.string().min(1).max(128), value: z.string().max(2048) });
const restConfigInput = z.strictObject({
  timeoutMs: z.int().min(1000).max(60000).optional(),
  baseUrl: z.string().min(1).max(2048),
  authType: z.enum(['none', 'bearer', 'api_key_header', 'basic']),
  authHeaderName: z.string().min(1).max(128).optional(),
  authUsername: z.string().max(256).optional(),
  defaultHeaders: z.array(headerPair).max(16).optional(),
  tlsVerify: z.boolean().default(true),
});
const dbConfigInput = z.strictObject({
  timeoutMs: z.int().min(1000).max(60000).optional(),
  engine: z.enum(['postgresql', 'mysql']),
  host: z.string().min(1).max(512),
  port: z.int().min(1).max(65535),
  database: z.string().min(1).max(256),
  tlsMode: z.enum(['require', 'disable']).default('require'),
  authUser: z.string().min(1).max(256),
  poolMax: z.int().min(1).max(8).default(2),
});
const connectionCreateInput = z.strictObject({
  name: z.string().min(1).max(128),
  kind: z.enum(['rest', 'relational_db']),
  config: z.union([restConfigInput, dbConfigInput]),
  credential: z.string().min(1).max(8192).optional(),
  allowPrivateNetwork: z.boolean().default(false),
  caveatAcknowledged: z.boolean().default(false),
});
const connectionUpdateInput = z.strictObject({
  name: z.string().min(1).max(128).optional(),
  config: z.union([restConfigInput, dbConfigInput]).optional(),
  // null clears the stored credential; absence keeps it.
  credential: z.string().min(1).max(8192).nullable().optional(),
  enabled: z.boolean().optional(),
  allowPrivateNetwork: z.boolean().optional(),
  caveatAcknowledged: z.boolean().default(false),
});

const optionPair = z.strictObject({
  externalValue: z.string().min(1).max(512),
  optionValue: z.string().min(1).max(512),
  label: z.string().max(256).optional(),
});
const fieldMappingInput = z.strictObject({
  externalName: z.string().min(1).max(256),
  code: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  name: z.string().min(1).max(256),
  type: z.enum(['text', 'number', 'date', 'datetime', 'boolean', 'select']),
  required: z.boolean().default(false),
  writable: z.boolean().default(true),
  options: z.array(optionPair).max(200).optional(),
});
const restEntityInput = z.strictObject({
  kind: z.literal('rest'),
  resourcePath: z.string().min(1).max(1024),
  operations: z.strictObject({
    list: z.string().max(1024).optional(),
    get: z.string().max(1024).optional(),
    create: z.string().max(1024).optional(),
    update: z.string().max(1024).optional(),
    delete: z.string().max(1024).optional(),
    updateMethod: z.enum(['PUT', 'PATCH']).optional(),
  }),
  listShape: z.enum(['array', 'items']).default('array'),
  paging: z.strictObject({
    type: z.enum(['offset_limit', 'cursor', 'none']),
    offsetParam: z.string().max(128).optional(),
    limitParam: z.string().max(128).optional(),
    cursorParam: z.string().max(128).optional(),
    nextCursorPath: z.string().max(256).optional(),
  }),
  listParams: z.record(z.string(), z.string()).optional(),
  sortParam: z.string().max(128).optional(),
  maxRows: z.int().min(1).max(100000).optional(),
});
const dbEntityInput = z.strictObject({
  kind: z.literal('relational_db'),
  table: z.string().min(1).max(256),
  readOnly: z.boolean().default(false),
  maxRows: z.int().min(1).max(100000).optional(),
});
const conflictDetectionInput = z.strictObject({
  type: z.enum(['etag', 'version_field']),
  externalName: z.string().max(256).optional(),
}).nullable();
const externalAppCreateInput = z.strictObject({
  connectionId: identifier,
  code: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  name: z.string().min(1).max(256),
  spaceId: identifier.optional(),
  entity: z.union([restEntityInput, dbEntityInput]),
  primaryKeyExternal: z.string().min(1).max(256),
  conflictDetection: conflictDetectionInput.optional(),
  fields: z.array(fieldMappingInput).min(1).max(100),
});
const externalAppUpdateInput = z.strictObject({
  name: z.string().min(1).max(256).optional(),
  entity: z.union([restEntityInput, dbEntityInput]).optional(),
  primaryKeyExternal: z.string().min(1).max(256).optional(),
  conflictDetection: conflictDetectionInput.optional(),
  fields: z.array(z.strictObject({
    fieldId: identifier.optional(),
    externalName: z.string().min(1).max(256).optional(),
    writable: z.boolean().optional(),
    added: fieldMappingInput.optional(),
  })).max(100).optional(),
});
const recordDataInput = z.record(identifier, z.string().nullable());
const recordCreateInput = z.strictObject({ data: recordDataInput });
const recordUpdateInput = z.strictObject({
  data: recordDataInput,
  conflictToken: z.string().max(2048).nullable().optional(),
});
const recordBatchInput = z.strictObject({
  items: z.array(z.strictObject({
    key: z.string().min(1).max(2048).optional(),
    data: recordDataInput,
  })).min(1).max(100),
});
const listQueryInput = z.strictObject({
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).pipe(z.number().max(100)).optional(),
  cursor: z.string().max(4096).optional(),
  sort: z.string().max(256).optional(),
});

const connectionView = z.object({
  id: z.string(), name: z.string(), kind: z.enum(['rest', 'relational_db']),
  config: z.record(z.string(), z.unknown()),
  credentialSet: z.boolean(), enabled: z.boolean(), allowPrivateNetwork: z.boolean(),
  tlsWarning: z.boolean(),
  createdAt: z.string(), updatedAt: z.string(),
});
const connectionListReply = z.object({ connections: z.array(connectionView) });
const connectionTestReply = z.object({
  ok: z.boolean(), category: z.string().nullable(), status: z.number().nullable(),
  ddlWarning: z.boolean(),
});
const externalAppView = z.object({
  appId: z.string(), code: z.string(), name: z.string(), connectionId: z.string(),
  entity: z.record(z.string(), z.unknown()), primaryKeyExternal: z.string(),
  conflictDetection: z.unknown().nullable(), conflictUndetectable: z.boolean(),
  validated: z.boolean(), definitionVersion: z.number(),
  fields: z.array(z.object({
    fieldId: z.string(), code: z.string(), externalName: z.string(),
    externalType: z.string(), writable: z.boolean(), isPrimaryKey: z.boolean(),
  })),
});
const externalAppListReply = z.object({ apps: z.array(externalAppView) });
const verifyReply = z.object({
  validated: z.boolean(), category: z.string().nullable(), message: z.string().nullable(),
  sampledRows: z.number(),
});
const externalRecordView = z.object({
  id: z.string(),
  data: z.record(z.string(), z.string().nullable()),
  conflictToken: z.string().nullable(),
  rowError: z.object({ fieldCode: z.string(), message: z.string() }).nullable(),
});
const externalRecordListReply = z.object({
  items: z.array(externalRecordView), next: z.string().nullable(),
  caveat: z.object({ ja: z.string(), zh: z.string() }),
});
const externalRecordReply = externalRecordView;
const batchReply = z.object({
  results: z.array(z.object({
    index: z.number(), ok: z.boolean(), id: z.string().nullable(),
    category: z.string().nullable(), message: z.string().nullable(),
  })),
});
export const externalAppsHttp = {
  connectionCreateInput, connectionUpdateInput, connectionView, connectionListReply,
  connectionTestReply, externalAppCreateInput, externalAppUpdateInput, externalAppView,
  externalAppListReply, verifyReply, recordCreateInput, recordUpdateInput, recordBatchInput,
  externalRecordListReply, externalRecordReply, batchReply,
};

// ---------------------------------------------------------------------------
// Shared binding resolution + live data access. Used by the admin/gateway
// service below and by the internal lookup/reference machinery
// (record-query.ts, records.ts) for U-12 live resolution.
// ---------------------------------------------------------------------------

export interface ExternalFieldMapping {
  fieldId: string;
  code: string;
  externalName: string;
  externalType: 'text' | 'number' | 'date' | 'datetime' | 'boolean' | 'select';
  writable: boolean;
  isPrimaryKey: boolean;
  options: { externalValue: string; optionValue: string }[] | null;
  definition: FieldDefinition;
}

export interface ExternalBinding {
  appId: string;
  connectionId: string;
  connectionName: string;
  kind: 'rest' | 'relational_db';
  restConfig: ExternalRestConfig | null;
  dbConfig: ExternalDbConfig | null;
  credentialEncrypted: string | null;
  connectionEnabled: boolean;
  allowPrivateNetwork: boolean;
  connectionUpdatedAt: Date;
  entity: ExternalEntityConfig;
  primaryKeyExternal: string;
  conflictDetection: ExternalConflictDetection | null;
  validated: boolean;
  definitionVersion: number;
  mappings: ExternalFieldMapping[];
}

@Injectable()
export class ExternalDataService {
  private readonly dbClients = new Map<string, { fingerprint: string; client: DbSourceClient }>();

  constructor(
    private readonly appSchema: AppSchemaService,
    private readonly authorization: AuthorizationService,
  ) {}

  async binding(tx: TenantTransaction, context: TenantContext, appId: string): Promise<ExternalBinding | null> {
    const [row] = await tx.select().from(externalApps).where(and(
      eq(externalApps.tenantId, context.tenantId), eq(externalApps.appId, appId),
    ));
    if (!row) return null;
    const [connection] = await tx.select().from(externalConnections).where(and(
      eq(externalConnections.tenantId, context.tenantId), eq(externalConnections.id, row.connectionId),
    ));
    if (!connection) return null;
    const mappingRows = await tx.select().from(externalAppFields).where(and(
      eq(externalAppFields.tenantId, context.tenantId), eq(externalAppFields.appId, appId),
    ));
    const [app] = await tx.select({ publishedSchemaVersion: apps.publishedSchemaVersion }).from(apps)
      .where(and(eq(apps.tenantId, context.tenantId), eq(apps.id, appId)));
    const definitions = await this.appSchema.getFields(tx, context, appId, app?.publishedSchemaVersion ?? 1);
    const byId = new Map(definitions.map((definition) => [definition.fieldId, definition]));
    const mappings: ExternalFieldMapping[] = [];
    for (const mapping of mappingRows) {
      const definition = byId.get(mapping.fieldId);
      if (!definition) continue;
      mappings.push({
        fieldId: mapping.fieldId, code: definition.code, externalName: mapping.externalName,
        externalType: mapping.externalType, writable: mapping.writable,
        isPrimaryKey: mapping.isPrimaryKey, options: mapping.options, definition,
      });
    }
    return {
      appId, connectionId: connection.id, connectionName: connection.name, kind: connection.kind,
      restConfig: connection.kind === 'rest' ? connection.config as ExternalRestConfig : null,
      dbConfig: connection.kind === 'relational_db' ? connection.config as ExternalDbConfig : null,
      credentialEncrypted: connection.credentialEncrypted,
      connectionEnabled: connection.enabled, allowPrivateNetwork: connection.allowPrivateNetwork,
      connectionUpdatedAt: new Date(connection.updatedAt),
      entity: row.entity, primaryKeyExternal: row.primaryKeyExternal,
      conflictDetection: row.conflictDetection, validated: row.validated,
      definitionVersion: row.definitionVersion, mappings,
    };
  }

  async isExternalApp(tx: TenantTransaction, context: TenantContext, appId: string): Promise<boolean> {
    const [row] = await tx.select({ appId: externalApps.appId }).from(externalApps).where(and(
      eq(externalApps.tenantId, context.tenantId), eq(externalApps.appId, appId),
    ));
    return Boolean(row);
  }

  private credential(binding: ExternalBinding): string | null {
    if (!binding.credentialEncrypted) return null;
    return decryptWebhookSecret(binding.credentialEncrypted);
  }

  restClient(binding: ExternalBinding): RestSourceClient {
    if (!binding.restConfig) throw new ExternalCallFailure('definition', 'Connection is not a REST connection');
    // XW5-P3-3: the connection's own timeoutMs (§3.1), factory 10,000.
    const timeoutMs = binding.restConfig.timeoutMs ?? 10_000;
    return new RestSourceClient(binding.restConfig, this.credential(binding),
      binding.entity as ExternalEntityRest, timeoutMs);
  }

  dbClient(binding: ExternalBinding): DbSourceClient {
    if (!binding.dbConfig) throw new ExternalCallFailure('definition', 'Connection is not a database connection');
    const credential = this.credential(binding);
    if (credential === null) throw new ExternalCallFailure('definition', 'Database connection has no credential configured');
    const fingerprint = [
      binding.connectionId, binding.connectionUpdatedAt.toISOString(),
      JSON.stringify(binding.dbConfig), binding.allowPrivateNetwork,
      // The entity (table / readOnly / maxRows) is part of the client
      // identity: the connection-test probe binds a catalog entity for
      // the same connection, and two applications may share one
      // connection with different tables.
      JSON.stringify(binding.entity),
    ].join('|');
    const cached = this.dbClients.get(binding.connectionId);
    if (cached && cached.fingerprint === fingerprint) return cached.client;
    if (cached) void cached.client.close();
    const client = new DbSourceClient(binding.dbConfig, credential,
      binding.entity as ExternalEntityDb, binding.allowPrivateNetwork,
      binding.dbConfig.timeoutMs ?? 10_000);
    this.dbClients.set(binding.connectionId, { fingerprint, client });
    return client;
  }

  /**
   * XW5-P2-1: probe the bound DB object's type through the (cached)
   * source client. Null for non-DB bindings and for inconclusive
   * probes; callers that must not guess treat null as "not a view".
   */
  async dbObjectType(binding: ExternalBinding): Promise<'table' | 'view' | null> {
    if (binding.kind !== 'relational_db' || !binding.dbConfig) return null;
    try {
      return await this.dbClient(binding).objectType();
    } catch {
      return null;
    }
  }

  /** Convert one external row into SuzuBase record strings (fieldId keys). */
  convertRow(binding: ExternalBinding, row: Record<string, unknown>, visible?: Set<string>): {
    key: string | null;
    data: Record<string, string | null>;
    rowError: { fieldCode: string; message: string } | null;
    conflictToken: string | null;
  } {
    const data: Record<string, string | null> = {};
    let rowError: { fieldCode: string; message: string } | null = null;
    for (const mapping of binding.mappings) {
      if (visible && !visible.has(mapping.fieldId)) continue;
      try {
        const converted = toInternalValue(
          { type: mapping.externalType, options: mapping.options ?? undefined },
          row[mapping.externalName]);
        const normalized = converted === null ? null
          : normalizeValue(mapping.definition.type, converted, mapping.definition.options);
        if (converted !== null && normalized === undefined) {
          throw new ExternalCallFailure('conversion', `Value for ${mapping.externalName} does not fit the field type`);
        }
        data[mapping.fieldId] = normalized ?? null;
      } catch (error) {
        if (error instanceof ExternalCallFailure && error.category === 'conversion') {
          // F9: the row is shown as an error row; other rows still display.
          rowError = { fieldCode: mapping.code, message: error.message };
          data[mapping.fieldId] = null;
          continue;
        }
        throw error;
      }
    }
    const pkMapping = binding.mappings.find((mapping) => mapping.isPrimaryKey);
    const keyRaw = row[binding.primaryKeyExternal];
    const key = keyRaw === null || keyRaw === undefined ? null : String(keyRaw);
    void pkMapping;
    let conflictToken: string | null = null;
    if (binding.conflictDetection?.type === 'version_field' && binding.conflictDetection.externalName) {
      const value = row[binding.conflictDetection.externalName];
      conflictToken = value === null || value === undefined ? null : String(value);
    }
    return { key, data, rowError, conflictToken };
  }

  /** Convert caller-supplied record strings into an external payload. */
  convertPayload(binding: ExternalBinding, data: Record<string, string | null>,
    writableOnly: boolean): Record<string, unknown> {
    const payload: Record<string, unknown> = {};
    for (const [fieldId, value] of Object.entries(data)) {
      const mapping = binding.mappings.find((candidate) => candidate.fieldId === fieldId);
      if (!mapping) throw new BadRequestException([{ field: fieldId, message: 'Unknown field' }]);
      if (writableOnly && !mapping.writable) {
        throw new BadRequestException([{ field: fieldId, message: 'This field is read-only' }]);
      }
      const normalized = value === null ? null
        : normalizeValue(mapping.definition.type, value, mapping.definition.options);
      if (value !== null && normalized === undefined) {
        throw new BadRequestException([{ field: fieldId, message: 'Invalid value' }]);
      }
      payload[mapping.externalName] = fromInternalValue(
        { type: mapping.externalType, options: mapping.options ?? undefined }, normalized ?? null);
    }
    return payload;
  }

  assertUsable(binding: ExternalBinding): void {
    if (!binding.connectionEnabled) {
      throw new ExternalCallFailure('disabled', 'This external application is currently unavailable');
    }
    if (!binding.validated) {
      throw new ExternalCallFailure('disabled', 'This external application has not passed definition verification');
    }
  }

  async listRows(binding: ExternalBinding, options: {
    limit: number; cursor?: string | null;
    sort?: { externalName: string; direction: 'asc' | 'desc' } | null;
    filters?: { externalName: string; op: 'eq' | 'prefix'; value: string }[];
  }): Promise<{ rows: Record<string, unknown>[]; nextCursor: string | null }> {
    if (binding.kind === 'rest') return this.restClient(binding).list(options);
    return this.dbClient(binding).list({ primaryKey: binding.primaryKeyExternal, ...options });
  }

  async getRow(binding: ExternalBinding, key: string): Promise<Record<string, unknown> | null> {
    if (binding.kind === 'rest') {
      const result = await this.restClient(binding).get(key);
      return result?.row ?? null;
    }
    return this.dbClient(binding).get(binding.primaryKeyExternal, key);
  }

  /**
   * U-12 live lookup source resolution: find one external row by an
   * equality match on one mapped field. REST sources scan their declared
   * list operation page by page (key resolution, not list filtering);
   * DB sources push the predicate into the external database.
   */
  async sourceByMatch(binding: ExternalBinding, externalName: string, value: string): Promise<Record<string, unknown> | null> {
    if (binding.kind === 'relational_db') {
      const rows = await this.dbClient(binding).list({
        primaryKey: binding.primaryKeyExternal, limit: 1,
        filters: [{ externalName, op: 'eq', value }],
      });
      return rows.rows[0] ?? null;
    }
    const client = this.restClient(binding);
    const declared = (binding.entity as ExternalEntityRest).listParams?.[externalName];
    if (declared) {
      const page = await client.list({ limit: 50, filters: [{ externalName, op: 'eq', value }] });
      return page.rows.find((row) => String(row[externalName]) === value) ?? null;
    }
    let cursor: string | null = null;
    for (let page = 0; page < 20; page += 1) {
      const result = await client.list({ limit: 100, cursor });
      const found = result.rows.find((row) => String(row[externalName]) === value);
      if (found) return found;
      cursor = result.nextCursor;
      if (!cursor) return null;
    }
    return null;
  }

  /**
   * Reference-page surface for lookup pickers and related-record lists
   * whose target is an external application (spec 9 item 10). Reads are
   * live on every call (U-12). The caller-visible cursor is a numeric
   * offset (self-house rule: the existing reference routes validate the
   * cursor as a decimal string). Only eq conditions can be pushed to the
   * external side; anything else is refused explicitly rather than
   * post-filtered locally (spec 4.1-3).
   */
  async referencePage(binding: ExternalBinding, options: {
    matchFieldId: string;
    match: { value: string; prefix?: boolean };
    displayFieldIds: string[];
    conditions?: { fieldId: string; operator: string; value?: string }[];
    sort?: { fieldId: string; direction: 'asc' | 'desc' };
    limit: number;
    after?: string;
    includeCount?: boolean;
  }): Promise<{
    columns: { fieldId: string; name: string }[];
    items: Record<string, string>[];
    next: string | null;
    count?: string;
  }> {
    const byFieldId = new Map(binding.mappings.map((mapping) => [mapping.fieldId, mapping]));
    const matchMapping = byFieldId.get(options.matchFieldId);
    if (!matchMapping) throw new NotFoundException('无权限');
    const filters: { externalName: string; op: 'eq' | 'prefix'; value: string }[] = [];
    if (options.match.prefix) {
      filters.push({ externalName: matchMapping.externalName, op: 'prefix', value: options.match.value });
    } else if (options.match.value !== '') {
      const external = fromInternalValue(
        { type: matchMapping.externalType, options: matchMapping.options ?? undefined },
        options.match.value);
      filters.push({ externalName: matchMapping.externalName, op: 'eq', value: String(external) });
    } else {
      return { columns: [], items: [], next: null, ...(options.includeCount && { count: '0' }) };
    }
    for (const condition of options.conditions ?? []) {
      if (condition.operator !== 'eq' || condition.value === undefined) {
        throw new BadRequestException('Reference conditions other than equality are not supported for external applications');
      }
      const mapping = byFieldId.get(condition.fieldId);
      if (!mapping) throw new NotFoundException('无权限');
      const normalized = normalizeValue(mapping.definition.type, condition.value, mapping.definition.options);
      if (normalized === undefined) throw new BadRequestException('Invalid reference condition value');
      const external = fromInternalValue(
        { type: mapping.externalType, options: mapping.options ?? undefined }, normalized);
      filters.push({ externalName: mapping.externalName, op: 'eq', value: String(external) });
    }
    let sort: { externalName: string; direction: 'asc' | 'desc' } | null = null;
    if (options.sort) {
      const mapping = byFieldId.get(options.sort.fieldId);
      if (!mapping) throw new NotFoundException('无权限');
      sort = { externalName: mapping.externalName, direction: options.sort.direction };
    }
    const offset = options.after === undefined ? 0 : Number(options.after);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new BadRequestException('Invalid reference cursor');
    const display = [...new Set([...options.displayFieldIds, ...(options.match.prefix ? [options.matchFieldId] : [])])];
    const columns = display
      .map((fieldId) => byFieldId.get(fieldId))
      .filter((mapping): mapping is ExternalFieldMapping => Boolean(mapping))
      .map((mapping) => ({ fieldId: mapping.fieldId, name: mapping.definition.name }));
    const visible = new Set(display);
    const project = (rows: Record<string, unknown>[]) => rows.map((row) => {
      const converted = this.convertRow(binding, row, visible);
      const item: Record<string, string> = {};
      for (const fieldId of display) {
        const value = converted.data[fieldId];
        if (value !== null && value !== undefined) item[fieldId] = value;
      }
      return item;
    });

    if (binding.kind === 'relational_db') {
      const client = this.dbClient(binding);
      const rows = await client.listOffset({
        primaryKey: binding.primaryKeyExternal,
        limit: options.limit + 1, offset, sort, filters,
      });
      const count = options.includeCount ? await client.countMatching({ filters }) : undefined;
      return {
        columns,
        items: project(rows.slice(0, options.limit)),
        next: rows.length > options.limit ? String(offset + options.limit) : null,
        ...(count !== undefined && { count: String(count) }),
      };
    }

    const entity = binding.entity as ExternalEntityRest;
    for (const filter of filters) {
      if (!entity.listParams?.[filter.externalName]) {
        throw new BadRequestException(
          `Reference filtering by ${filter.externalName} is not declared for this external application`);
      }
    }
    if (sort && !entity.sortParam) {
      throw new BadRequestException('Reference sorting is not declared for this external application');
    }
    const client = this.restClient(binding);
    if (entity.paging.type === 'offset_limit') {
      const page = await client.list({
        limit: options.limit + 1, cursor: String(offset), sort, filters,
      });
      return {
        columns,
        items: project(page.rows.slice(0, options.limit)),
        next: page.rows.length > options.limit ? String(offset + options.limit) : null,
        ...(options.includeCount && page.nextCursor === null && offset === 0
          ? { count: String(page.rows.length) } : {}),
      };
    }
    // Cursor / no paging: walk pages until the requested window is
    // covered or the source is exhausted (bounded by maxRows).
    const maxRows = entity.maxRows ?? 1000;
    const collected: Record<string, unknown>[] = [];
    let cursor: string | null = null;
    let exhausted = false;
    for (let page = 0; page < 50 && collected.length < maxRows; page += 1) {
      const result = await client.list({ limit: 100, cursor, sort, filters });
      collected.push(...result.rows);
      cursor = result.nextCursor;
      if (!cursor || !result.rows.length) { exhausted = true; break; }
      if (collected.length >= offset + options.limit + 1 && !options.includeCount) break;
    }
    const window = collected.slice(offset, offset + options.limit);
    return {
      columns,
      items: project(window),
      next: collected.length > offset + options.limit ? String(offset + options.limit) : null,
      ...(options.includeCount && exhausted ? { count: String(collected.length) } : {}),
    };
  }
}

// ---------------------------------------------------------------------------
// Admin + gateway service.
// ---------------------------------------------------------------------------

/** The §4.3 failure-category -> HTTP mapping shared by every surface
 * that can surface an ExternalCallFailure. XW5-P3-2: the record
 * lookup-preview paths (records.ts) used to let the failure escape as
 * an unmapped 500; they convert through this same helper so the
 * category contract is identical on every route. */
export function externalFailureToHttp(error: ExternalCallFailure): HttpException {
  const status = {
    unreachable: 502, timeout: 502, uncertain: 502, auth: 502, server: 502,
    validation: 422, conversion: 422, gone: 404, conflict: 409,
    disabled: 503, pool_exhausted: 503, unsupported: 400, definition: 400,
  }[error.category];
  return new HttpException({
    category: error.category, message: error.message,
    ...(error.externalMessage && { externalMessage: error.externalMessage }),
    ...(error.status && { externalStatus: error.status }),
  }, status);
}

@Injectable()
export class ExternalAppsService {
  constructor(
    private readonly data: ExternalDataService,
    private readonly gates: FeatureGateService,
    private readonly appSchema: AppSchemaService,
    private readonly authorization: AuthorizationService,
  ) {}

  private async gate(tx: TenantTransaction, context: TenantContext): Promise<void> {
    if (!await this.gates.isUsable(tx, context, XW5_FEATURE_ID)) throw new NotFoundException('无权限');
  }

  private async requireAdmin(tx: TenantTransaction, context: TenantContext) {
    const [member] = await tx.select().from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
    ));
    if (!member?.isAdmin || member.disabledAt) throw new ForbiddenException('无权限');
    return member;
  }

  private fail(error: unknown): never {
    if (error instanceof ExternalCallFailure) throw externalFailureToHttp(error);
    throw error;
  }

  private connectionViewOf(row: typeof externalConnections.$inferSelect) {
    const config = row.config as ExternalRestConfig | ExternalDbConfig;
    const tlsWarning = row.kind === 'rest'
      ? (config as ExternalRestConfig).tlsVerify === false
      : (config as ExternalDbConfig).tlsMode === 'disable';
    return {
      id: row.id, name: row.name, kind: row.kind, config: config as unknown as Record<string, unknown>,
      credentialSet: Boolean(row.credentialEncrypted), enabled: row.enabled,
      allowPrivateNetwork: row.allowPrivateNetwork, tlsWarning,
      createdAt: new Date(row.createdAt).toISOString(), updatedAt: new Date(row.updatedAt).toISOString(),
    };
  }

  private validateConnectionConfig(kind: 'rest' | 'relational_db', config: ExternalRestConfig | ExternalDbConfig): void {
    if (kind === 'rest') {
      const rest = config as ExternalRestConfig;
      const safety = checkExternalRestUrl(rest.baseUrl);
      if (!safety.ok) throw new BadRequestException(safety.message);
      if (rest.authType === 'api_key_header' && !rest.authHeaderName) {
        throw new BadRequestException('authHeaderName is required for api_key_header authentication');
      }
      for (const header of rest.defaultHeaders ?? []) {
        if (/^(host|content-length|authorization)$/i.test(header.name)) {
          throw new BadRequestException(`Header ${header.name} must not be set as a default header`);
        }
      }
    }
  }

  async listConnections(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await this.gate(tx, context);
      await this.requireAdmin(tx, context);
      const rows = await tx.select().from(externalConnections)
        .where(eq(externalConnections.tenantId, context.tenantId));
      return { connections: rows.map((row) => this.connectionViewOf(row)) };
    });
  }

  async createConnection(context: TenantContext, input: z.infer<typeof connectionCreateInput>) {
    this.validateConnectionConfig(input.kind, input.config as ExternalRestConfig | ExternalDbConfig);
    if (input.allowPrivateNetwork && input.kind !== 'relational_db') {
      throw new BadRequestException('Private-network access is only available for relational database connections');
    }
    if (!input.caveatAcknowledged) {
      throw new BadRequestException('The connection caveat (W2) must be acknowledged');
    }
    return withTenantTransaction(context, async (tx) => {
      await this.gate(tx, context);
      await this.requireAdmin(tx, context);
      const [row] = await tx.insert(externalConnections).values({
        tenantId: context.tenantId, name: input.name, kind: input.kind,
        config: input.config, allowPrivateNetwork: input.allowPrivateNetwork,
        credentialEncrypted: input.credential ? encryptWebhookSecret(input.credential) : null,
        createdBy: context.userId,
      }).returning();
      const view = this.connectionViewOf(row);
      await writeTenantAudit(tx, context, 'external-connection.create', 'external-connection', row.id, {
        name: input.name, kind: input.kind, credentialSet: Boolean(input.credential),
        allowPrivateNetwork: input.allowPrivateNetwork, tlsWarning: view.tlsWarning,
      });
      return view;
    });
  }

  async updateConnection(context: TenantContext, connectionId: string, input: z.infer<typeof connectionUpdateInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.gate(tx, context);
      await this.requireAdmin(tx, context);
      const [existing] = await tx.select().from(externalConnections).where(and(
        eq(externalConnections.tenantId, context.tenantId), eq(externalConnections.id, connectionId),
      ));
      if (!existing) throw new NotFoundException('无权限');
      const enablingPrivate = input.allowPrivateNetwork === true && !existing.allowPrivateNetwork;
      if (enablingPrivate && existing.kind !== 'relational_db') {
        throw new BadRequestException('Private-network access is only available for relational database connections');
      }
      if (enablingPrivate && !input.caveatAcknowledged) {
        throw new BadRequestException('The connection caveat (W2) must be acknowledged');
      }
      if (input.config) {
        this.validateConnectionConfig(existing.kind, input.config as ExternalRestConfig | ExternalDbConfig);
      }
      const patch: Record<string, unknown> = { updatedAt: sql`clock_timestamp()` };
      if (input.name !== undefined) patch.name = input.name;
      if (input.config !== undefined) patch.config = input.config;
      if (input.enabled !== undefined) patch.enabled = input.enabled;
      if (input.allowPrivateNetwork !== undefined) patch.allowPrivateNetwork = input.allowPrivateNetwork;
      if (input.credential !== undefined) {
        patch.credentialEncrypted = input.credential ? encryptWebhookSecret(input.credential) : null;
      }
      const [row] = await tx.update(externalConnections).set(patch).where(and(
        eq(externalConnections.tenantId, context.tenantId), eq(externalConnections.id, connectionId),
      )).returning();
      const view = this.connectionViewOf(row);
      await writeTenantAudit(tx, context, 'external-connection.update', 'external-connection', connectionId, {
        changed: Object.keys(input).filter((key) => key !== 'caveatAcknowledged'),
        credentialChanged: input.credential !== undefined,
        allowPrivateNetwork: row.allowPrivateNetwork, tlsWarning: view.tlsWarning,
        enabled: row.enabled,
      });
      return view;
    });
  }

  async deleteConnection(context: TenantContext, connectionId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.gate(tx, context);
      await this.requireAdmin(tx, context);
      const bound = await tx.select({ appId: externalApps.appId }).from(externalApps).where(and(
        eq(externalApps.tenantId, context.tenantId), eq(externalApps.connectionId, connectionId),
      ));
      if (bound.length) {
        throw new BadRequestException('Delete the external applications using this connection first');
      }
      const [row] = await tx.delete(externalConnections).where(and(
        eq(externalConnections.tenantId, context.tenantId), eq(externalConnections.id, connectionId),
      )).returning();
      if (!row) throw new NotFoundException('无权限');
      await writeTenantAudit(tx, context, 'external-connection.delete', 'external-connection', connectionId, {
        name: row.name, kind: row.kind,
      });
      return { deleted: true };
    });
  }

  async testConnection(context: TenantContext, connectionId: string) {
    const prepared = await withTenantTransaction(context, async (tx) => {
      await this.gate(tx, context);
      await this.requireAdmin(tx, context);
      const [row] = await tx.select().from(externalConnections).where(and(
        eq(externalConnections.tenantId, context.tenantId), eq(externalConnections.id, connectionId),
      ));
      if (!row) throw new NotFoundException('无权限');
      return row;
    });
    const binding = {
      kind: prepared.kind,
      restConfig: prepared.kind === 'rest' ? prepared.config as ExternalRestConfig : null,
      dbConfig: prepared.kind === 'relational_db' ? prepared.config as ExternalDbConfig : null,
      credentialEncrypted: prepared.credentialEncrypted,
      allowPrivateNetwork: prepared.allowPrivateNetwork,
      connectionId: prepared.id, connectionUpdatedAt: new Date(prepared.updatedAt),
      entity: prepared.kind === 'rest'
        ? { kind: 'rest', resourcePath: '', operations: {}, listShape: 'array', paging: { type: 'none' } } as ExternalEntityRest
        : { kind: 'relational_db', table: 'pg_catalog.pg_class', readOnly: true } as ExternalEntityDb,
    } as ExternalBinding;
    try {
      if (prepared.kind === 'rest') {
        const probe = await this.data.restClient(binding).probe();
        return { ok: probe.ok, category: probe.category, status: probe.status, ddlWarning: false };
      }
      const probe = await this.data.dbClient(binding).probe();
      if (probe.ddlWarning) {
        await withTenantTransaction(context, async (tx) => {
          await writeTenantAudit(tx, context, 'external-connection.ddl-warning', 'external-connection', connectionId, {});
        });
      }
      return { ok: probe.ok, category: probe.category, status: null, ddlWarning: probe.ddlWarning };
    } catch (error) {
      return this.fail(error);
    }
  }

  // -- external app definitions -------------------------------------------

  /**
   * XW5-P2-1: at definition time a view binding is forced read-only,
   * whatever was declared. The probe is best-effort: when it is
   * inconclusive (source unreachable, object not yet visible in the
   * catalog) the definition is stored as declared -- verification
   * re-probes and persists the forced flag, and the write path refuses
   * view writes by object type regardless of the stored flag.
   */
  private async entityForStorage(
    probe: ExternalBinding,
    entity: ExternalEntityConfig,
  ): Promise<ExternalEntityConfig> {
    if (entity.kind !== 'relational_db' || (entity as ExternalEntityDb).readOnly) return entity;
    const type = await this.data.dbObjectType({ ...probe, entity });
    return type === 'view' ? { ...(entity as ExternalEntityDb), readOnly: true } : entity;
  }

  private async appView(tx: TenantTransaction, context: TenantContext, appId: string) {
    const binding = await this.data.binding(tx, context, appId);
    if (!binding) throw new NotFoundException('无权限');
    const [app] = await tx.select().from(apps).where(and(
      eq(apps.tenantId, context.tenantId), eq(apps.id, appId),
    ));
    return {
      appId, code: app.code, name: app.name, connectionId: binding.connectionId,
      entity: binding.entity as unknown as Record<string, unknown>,
      primaryKeyExternal: binding.primaryKeyExternal,
      conflictDetection: binding.conflictDetection,
      conflictUndetectable: !binding.conflictDetection,
      validated: binding.validated, definitionVersion: binding.definitionVersion,
      fields: binding.mappings.map((mapping) => ({
        fieldId: mapping.fieldId, code: mapping.code, externalName: mapping.externalName,
        externalType: mapping.externalType, writable: mapping.writable,
        isPrimaryKey: mapping.isPrimaryKey,
      })),
    };
  }

  async listApps(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await this.gate(tx, context);
      await this.requireAdmin(tx, context);
      const rows = await tx.select({ appId: externalApps.appId }).from(externalApps)
        .where(eq(externalApps.tenantId, context.tenantId));
      const views = [];
      for (const row of rows) views.push(await this.appView(tx, context, row.appId));
      return { apps: views };
    });
  }

  async getApp(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.gate(tx, context);
      await this.requireAdmin(tx, context);
      return this.appView(tx, context, appId);
    });
  }

  async createApp(context: TenantContext, input: z.infer<typeof externalAppCreateInput>) {
    const pkFields = input.fields.filter((field) => field.externalName === input.primaryKeyExternal);
    if (pkFields.length !== 1) {
      throw new BadRequestException('Exactly one mapped field must be the primary key');
    }
    // XW5-P2-1: fetch the connection outside the write transaction
    // (the same phase split as testConnection) so a view binding can
    // be probed and forced read-only before it is stored.
    const connection = await withTenantTransaction(context, async (tx) => {
      await this.gate(tx, context);
      await this.requireAdmin(tx, context);
      const [row] = await tx.select().from(externalConnections).where(and(
        eq(externalConnections.tenantId, context.tenantId), eq(externalConnections.id, input.connectionId),
      ));
      if (!row) throw new NotFoundException('无权限');
      return row;
    });
    const entity = await this.entityForStorage({
      kind: connection.kind,
      restConfig: connection.kind === 'rest' ? connection.config as ExternalRestConfig : null,
      dbConfig: connection.kind === 'relational_db' ? connection.config as ExternalDbConfig : null,
      credentialEncrypted: connection.credentialEncrypted,
      allowPrivateNetwork: connection.allowPrivateNetwork,
      connectionId: connection.id, connectionUpdatedAt: new Date(connection.updatedAt),
      entity: input.entity,
    } as ExternalBinding, input.entity);
    return withTenantTransaction(context, async (tx) => {
      await this.gate(tx, context);
      await this.requireAdmin(tx, context);
      const [connection] = await tx.select().from(externalConnections).where(and(
        eq(externalConnections.tenantId, context.tenantId), eq(externalConnections.id, input.connectionId),
      ));
      if (!connection) throw new NotFoundException('无权限');
      if (connection.kind !== input.entity.kind) {
        throw new BadRequestException('Entity kind does not match the connection kind');
      }
      if (input.conflictDetection?.type === 'etag' && connection.kind !== 'rest') {
        throw new BadRequestException('ETag conflict detection is only available for REST connections');
      }
      if (input.conflictDetection?.type === 'version_field' && !input.conflictDetection.externalName) {
        throw new BadRequestException('version_field conflict detection requires externalName');
      }
      const app = await this.appSchema.createApp(context, {
        code: input.code, name: input.name, ...(input.spaceId && { spaceId: input.spaceId }),
        // CORE-B1 scope: external apps are admin-bound integration
        // surfaces, not one of the six product creation funnels; they
        // keep the creator-only start instead of the workspace default.
        initialAudience: 'creator-only',
      } as never, tx);
      const fieldIds = new Map<string, string>();
      for (const field of input.fields) {
        const suzuType = field.type === 'boolean' ? 'radio' : field.type === 'select' ? 'select' : field.type;
        const options = field.type === 'boolean'
          ? [{ value: 'true', label: 'Yes', disabled: false }, { value: 'false', label: 'No', disabled: false }]
          : field.type === 'select'
            ? (field.options ?? []).map((option) => ({
              value: option.optionValue, label: option.label ?? option.optionValue, disabled: false,
            }))
            : [];
        const created = await this.appSchema.addField(context, app.id, {
          code: field.code, name: field.name, type: suzuType as never,
          required: field.required, uniqueValue: field.externalName === input.primaryKeyExternal,
          options,
        } as never, tx);
        fieldIds.set(field.code, (created as { fieldId: string }).fieldId);
      }
      await this.appSchema.publish(context, app.id, undefined, tx);
      await tx.insert(externalApps).values({
        tenantId: context.tenantId, appId: app.id, connectionId: input.connectionId,
        entity, primaryKeyExternal: input.primaryKeyExternal,
        conflictDetection: input.conflictDetection ?? null, createdBy: context.userId,
      });
      for (const field of input.fields) {
        await tx.insert(externalAppFields).values({
          tenantId: context.tenantId, appId: app.id, fieldId: fieldIds.get(field.code)!,
          externalName: field.externalName, externalType: field.type, writable: field.writable,
          isPrimaryKey: field.externalName === input.primaryKeyExternal,
          options: field.options ?? null,
        });
      }
      await writeTenantAudit(tx, context, 'external-app.create', 'external-app', app.id, {
        connectionId: input.connectionId, kind: input.entity.kind,
        conflictUndetectable: !input.conflictDetection,
      });
      return this.appView(tx, context, app.id);
    });
  }

  async updateApp(context: TenantContext, appId: string, input: z.infer<typeof externalAppUpdateInput>) {
    // XW5-P2-1: an entity change is probed outside the write
    // transaction, exactly as at creation time, so a retarget onto a
    // view is stored forced read-only as well.
    let entity = input.entity;
    if (entity?.kind === 'relational_db' && !(entity as ExternalEntityDb).readOnly) {
      const prepared = await withTenantTransaction(context, async (tx) => {
        await this.gate(tx, context);
        await this.requireAdmin(tx, context);
        return this.data.binding(tx, context, appId);
      });
      if (!prepared) throw new NotFoundException('无权限');
      entity = await this.entityForStorage(prepared, entity) as typeof entity;
    }
    return withTenantTransaction(context, async (tx) => {
      await this.gate(tx, context);
      await this.requireAdmin(tx, context);
      const binding = await this.data.binding(tx, context, appId);
      if (!binding) throw new NotFoundException('无权限');
      const changed: string[] = [];
      let definitionChanged = false;
      if (input.name !== undefined) {
        await tx.update(apps).set({ name: input.name }).where(and(
          eq(apps.tenantId, context.tenantId), eq(apps.id, appId),
        ));
        changed.push('name');
      }
      const patch: Record<string, unknown> = { updatedAt: sql`clock_timestamp()` };
      if (entity !== undefined) { patch.entity = entity; definitionChanged = true; changed.push('entity'); }
      if (input.primaryKeyExternal !== undefined) {
        patch.primaryKeyExternal = input.primaryKeyExternal; definitionChanged = true; changed.push('primaryKeyExternal');
      }
      if (input.conflictDetection !== undefined) {
        patch.conflictDetection = input.conflictDetection; changed.push('conflictDetection');
      }
      let addedFields = false;
      for (const change of input.fields ?? []) {
        if (change.added) {
          const field = change.added;
          const suzuType = field.type === 'boolean' ? 'radio' : field.type === 'select' ? 'select' : field.type;
          const options = field.type === 'boolean'
            ? [{ value: 'true', label: 'Yes', disabled: false }, { value: 'false', label: 'No', disabled: false }]
            : field.type === 'select'
              ? (field.options ?? []).map((option) => ({
                value: option.optionValue, label: option.label ?? option.optionValue, disabled: false,
              }))
              : [];
          const created = await this.appSchema.addField(context, appId, {
            code: field.code, name: field.name, type: suzuType as never,
            required: field.required, uniqueValue: false, options,
          } as never, tx);
          await tx.insert(externalAppFields).values({
            tenantId: context.tenantId, appId, fieldId: (created as { fieldId: string }).fieldId,
            externalName: field.externalName, externalType: field.type, writable: field.writable,
            isPrimaryKey: false, options: field.options ?? null,
          });
          addedFields = true; definitionChanged = true; changed.push('field.add:' + field.code);
        } else if (change.fieldId) {
          const patchField: Partial<typeof externalAppFields.$inferInsert> = {};
          if (change.externalName !== undefined) { patchField.externalName = change.externalName; definitionChanged = true; }
          if (change.writable !== undefined) patchField.writable = change.writable;
          if (Object.keys(patchField).length) {
            await tx.update(externalAppFields).set(patchField).where(and(
              eq(externalAppFields.tenantId, context.tenantId),
              eq(externalAppFields.appId, appId), eq(externalAppFields.fieldId, change.fieldId),
            ));
            changed.push('field.update:' + change.fieldId);
          }
        }
      }
      if (addedFields) await this.appSchema.publish(context, appId, undefined, tx);
      if (definitionChanged) patch.validated = false;
      patch.definitionVersion = binding.definitionVersion + 1;
      await tx.update(externalApps).set(patch).where(and(
        eq(externalApps.tenantId, context.tenantId), eq(externalApps.appId, appId),
      ));
      await writeTenantAudit(tx, context, 'external-app.update', 'external-app', appId, {
        changed, definitionVersion: binding.definitionVersion + 1,
      });
      return this.appView(tx, context, appId);
    });
  }

  async deleteApp(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.gate(tx, context);
      await this.requireAdmin(tx, context);
      const binding = await this.data.binding(tx, context, appId);
      if (!binding) throw new NotFoundException('无权限');
      // Spec 2-5: deleting an external app deletes ONLY the definition;
      // external data is never touched.
      await tx.delete(externalApps).where(and(
        eq(externalApps.tenantId, context.tenantId), eq(externalApps.appId, appId),
      ));
      await writeTenantAudit(tx, context, 'external-app.delete', 'external-app', appId, {
        connectionId: binding.connectionId,
      });
      return { deleted: true };
    }).then(async (result) => {
      await this.appSchema.changeLifecycle(context, appId, 'delete').catch(() => undefined);
      return result;
    });
  }

  async verifyApp(context: TenantContext, appId: string) {
    const binding = await withTenantTransaction(context, async (tx) => {
      await this.gate(tx, context);
      await this.requireAdmin(tx, context);
      return this.data.binding(tx, context, appId);
    });
    if (!binding) throw new NotFoundException('无权限');
    let rows: Record<string, unknown>[];
    try {
      if (binding.kind === 'rest') {
        rows = (await this.data.restClient(binding).list({ limit: 5 })).rows;
      } else {
        rows = await this.data.dbClient(binding).sample(5);
      }
    } catch (error) {
      if (error instanceof ExternalCallFailure) {
        return { validated: false, category: error.category, message: error.message, sampledRows: 0 };
      }
      throw error;
    }
    const failure = (message: string) => ({ validated: false, category: 'definition', message, sampledRows: rows.length });
    if (!rows.length) {
      // DB sources confirm the shape through the catalog instead; REST
      // sources with an empty sample cannot be verified (self-house rule).
      if (binding.kind === 'relational_db') {
        return failure('External table returned no sample rows; definition cannot be verified');
      }
      return failure('External list returned no sample rows; definition cannot be verified');
    }
    const seen = new Set<string>();
    for (const row of rows) {
      const key = row[binding.primaryKeyExternal];
      if (key === null || key === undefined) return failure('Sample rows are missing the primary key');
      const text = String(key);
      if (seen.has(text)) return failure('Sample rows contain a duplicate primary key');
      seen.add(text);
    }
    const present = new Set<string>();
    for (const row of rows) for (const name of Object.keys(row)) present.add(name);
    for (const mapping of binding.mappings) {
      if (!present.has(mapping.externalName)) {
        return failure(`Mapped external field ${mapping.externalName} is absent from the sample`);
      }
    }
    // XW5-P2-1: verification re-probes the object type; a view binding
    // is persisted forced read-only here even when the definition was
    // stored before detection could run (or before it existed).
    const objectType = binding.kind === 'relational_db'
      ? await this.data.dbObjectType(binding) : null;
    const forcedEntity = objectType === 'view'
      && !(binding.entity as ExternalEntityDb).readOnly
      ? { ...(binding.entity as ExternalEntityDb), readOnly: true }
      : null;
    await withTenantTransaction(context, async (tx) => {
      await tx.update(externalApps).set({
        validated: true, updatedAt: sql`clock_timestamp()`,
        ...(forcedEntity && { entity: forcedEntity }),
      }).where(and(
        eq(externalApps.tenantId, context.tenantId), eq(externalApps.appId, appId),
      ));
      await writeTenantAudit(tx, context, 'external-app.verify', 'external-app', appId, {
        sampledRows: rows.length,
      });
    });
    return { validated: true, category: null, message: null, sampledRows: rows.length };
  }

  // -- records gateway ------------------------------------------------------

  private async gatewayBinding(context: TenantContext, appId: string, action: 'view' | 'create' | 'edit' | 'delete') {
    return withTenantTransaction(context, async (tx) => {
      await this.gate(tx, context);
      const binding = await this.data.binding(tx, context, appId);
      if (!binding) throw new NotFoundException('无权限');
      const { access } = await this.appSchema.access(tx, context, appId, action);
      return { binding, access };
    });
  }

  private visibleFields(binding: ExternalBinding, access: Awaited<ReturnType<AppSchemaService['access']>>['access']): Set<string> {
    const visible = new Set<string>();
    for (const mapping of binding.mappings) {
      if (this.authorization.fieldDecision(access, mapping.fieldId, 'view').allowed) visible.add(mapping.fieldId);
    }
    return visible;
  }

  private async auditWriteFailure(context: TenantContext, appId: string, connectionId: string,
    operation: string, error: ExternalCallFailure): Promise<void> {
    await withTenantTransaction(context, async (tx) => {
      await writeTenantAudit(tx, context, 'external-app.write-failed', 'external-app', appId, {
        connectionId, operation, category: error.category,
        ...(error.status && { externalStatus: error.status }),
      });
    }).catch(() => undefined);
  }

  async listRecords(context: TenantContext, appId: string, query: z.infer<typeof listQueryInput>) {
    const { binding, access } = await this.gatewayBinding(context, appId, 'view');
    try {
      this.data.assertUsable(binding);
      let sort: { externalName: string; direction: 'asc' | 'desc' } | null = null;
      if (query.sort) {
        const [code, direction] = query.sort.split(':');
        const mapping = binding.mappings.find((candidate) => candidate.code === code);
        if (!mapping) throw new BadRequestException('Unknown sort field');
        if (direction !== 'asc' && direction !== 'desc') throw new BadRequestException('Invalid sort direction');
        sort = { externalName: mapping.externalName, direction };
      }
      const page = await this.data.listRows(binding, {
        limit: query.limit ?? 50, cursor: query.cursor ?? null, sort,
      });
      const visible = this.visibleFields(binding, access);
      return {
        items: page.rows.map((row) => {
          const converted = this.data.convertRow(binding, row, visible);
          return {
            id: converted.key ?? '', data: converted.data,
            conflictToken: converted.conflictToken, rowError: converted.rowError,
          };
        }),
        next: page.nextCursor,
        caveat: XW5_CAVEAT_W1,
      };
    } catch (error) {
      return this.fail(error);
    }
  }

  async getRecord(context: TenantContext, appId: string, key: string) {
    const { binding, access } = await this.gatewayBinding(context, appId, 'view');
    try {
      this.data.assertUsable(binding);
      const row = await this.data.getRow(binding, key);
      if (!row) throw new ExternalCallFailure('gone', 'The record does not exist on the external side');
      const visible = this.visibleFields(binding, access);
      const converted = this.data.convertRow(binding, row, visible);
      let conflictToken = converted.conflictToken;
      if (binding.conflictDetection?.type === 'etag' && binding.kind === 'rest') {
        const result = await this.data.restClient(binding).get(key);
        conflictToken = result?.etag ?? null;
      }
      return { id: converted.key ?? key, data: converted.data, conflictToken, rowError: converted.rowError };
    } catch (error) {
      return this.fail(error);
    }
  }

  private async checkWritableFields(binding: ExternalBinding,
    access: Awaited<ReturnType<AppSchemaService['access']>>['access'],
    data: Record<string, string | null>): Promise<void> {
    for (const fieldId of Object.keys(data)) {
      const mapping = binding.mappings.find((candidate) => candidate.fieldId === fieldId);
      if (!mapping) throw new BadRequestException([{ field: fieldId, message: 'Unknown field' }]);
      if (!this.authorization.editable(access, fieldId)) {
        throw new ForbiddenException('无权限');
      }
    }
  }

  async createRecord(context: TenantContext, appId: string, input: z.infer<typeof recordCreateInput>) {
    const { binding, access } = await this.gatewayBinding(context, appId, 'create');
    try {
      this.data.assertUsable(binding);
      if (binding.kind === 'relational_db' && (binding.entity as ExternalEntityDb).readOnly) {
        throw new ExternalCallFailure('unsupported', 'This external application is read-only');
      }
      await this.checkWritableFields(binding, access, input.data);
      for (const mapping of binding.mappings) {
        if (mapping.definition.required && (input.data[mapping.fieldId] === undefined || input.data[mapping.fieldId] === null)) {
          throw new BadRequestException([{ field: mapping.fieldId, message: 'Required' }]);
        }
      }
      const payload = this.data.convertPayload(binding, input.data, true);
      let createdRow: Record<string, unknown> | null = null;
      if (binding.kind === 'rest') {
        createdRow = (await this.data.restClient(binding).create(payload)).row;
      } else {
        createdRow = await this.data.dbClient(binding).create(binding.primaryKeyExternal, payload);
      }
      if (!createdRow) {
        const key = payload[binding.primaryKeyExternal];
        if (key !== undefined && key !== null) createdRow = await this.data.getRow(binding, String(key));
      }
      if (!createdRow) {
        return {
          id: payload[binding.primaryKeyExternal] !== undefined ? String(payload[binding.primaryKeyExternal]) : '',
          data: Object.fromEntries(Object.entries(input.data)), conflictToken: null, rowError: null,
        };
      }
      const visible = this.visibleFields(binding, access);
      const converted = this.data.convertRow(binding, createdRow, visible);
      return { id: converted.key ?? '', data: converted.data, conflictToken: converted.conflictToken, rowError: converted.rowError };
    } catch (error) {
      if (error instanceof ExternalCallFailure) {
        await this.auditWriteFailure(context, appId, binding.connectionId, 'create', error);
      }
      return this.fail(error);
    }
  }

  async updateRecord(context: TenantContext, appId: string, key: string, input: z.infer<typeof recordUpdateInput>) {
    const { binding, access } = await this.gatewayBinding(context, appId, 'edit');
    try {
      this.data.assertUsable(binding);
      if (binding.kind === 'relational_db' && (binding.entity as ExternalEntityDb).readOnly) {
        throw new ExternalCallFailure('unsupported', 'This external application is read-only');
      }
      await this.checkWritableFields(binding, access, input.data);
      const payload = this.data.convertPayload(binding, input.data, true);
      let updatedRow: Record<string, unknown> | null = null;
      if (binding.conflictDetection?.type === 'etag') {
        if (!input.conflictToken) {
          throw new BadRequestException('A conflict token from the last read is required for this application');
        }
        updatedRow = (await this.data.restClient(binding).update(key, payload, input.conflictToken)).row;
      } else if (binding.conflictDetection?.type === 'version_field') {
        if (!input.conflictToken) {
          throw new BadRequestException('A conflict token from the last read is required for this application');
        }
        const versionName = binding.conflictDetection.externalName!;
        const versionMapping = binding.mappings.find((mapping) => mapping.externalName === versionName);
        const versionValue = versionMapping
          ? fromInternalValue({ type: versionMapping.externalType, options: versionMapping.options ?? undefined }, input.conflictToken)
          : input.conflictToken;
        if (binding.kind === 'relational_db') {
          updatedRow = await this.data.dbClient(binding).update(
            binding.primaryKeyExternal, key, payload, versionName, versionValue);
        } else {
          updatedRow = (await this.data.restClient(binding).update(key, payload)).row;
        }
      } else if (binding.kind === 'rest') {
        updatedRow = (await this.data.restClient(binding).update(key, payload)).row;
      } else {
        updatedRow = await this.data.dbClient(binding).update(binding.primaryKeyExternal, key, payload);
      }
      if (!updatedRow) updatedRow = await this.data.getRow(binding, key);
      if (!updatedRow) throw new ExternalCallFailure('gone', 'The record no longer exists on the external side');
      const visible = this.visibleFields(binding, access);
      const converted = this.data.convertRow(binding, updatedRow, visible);
      return { id: converted.key ?? key, data: converted.data, conflictToken: converted.conflictToken, rowError: converted.rowError };
    } catch (error) {
      if (error instanceof ExternalCallFailure) {
        await this.auditWriteFailure(context, appId, binding.connectionId, 'update', error);
      }
      return this.fail(error);
    }
  }

  async deleteRecord(context: TenantContext, appId: string, key: string) {
    const { binding } = await this.gatewayBinding(context, appId, 'delete');
    try {
      this.data.assertUsable(binding);
      if (binding.kind === 'relational_db' && (binding.entity as ExternalEntityDb).readOnly) {
        throw new ExternalCallFailure('unsupported', 'This external application is read-only');
      }
      if (binding.kind === 'rest') await this.data.restClient(binding).remove(key);
      else await this.data.dbClient(binding).remove(binding.primaryKeyExternal, key);
      return { deleted: true };
    } catch (error) {
      if (error instanceof ExternalCallFailure) {
        await this.auditWriteFailure(context, appId, binding.connectionId, 'delete', error);
      }
      return this.fail(error);
    }
  }

  async batchRecords(context: TenantContext, appId: string, input: z.infer<typeof recordBatchInput>) {
    const results = [];
    for (const [index, item] of input.items.entries()) {
      try {
        const saved = item.key
          ? await this.updateRecord(context, appId, item.key, { data: item.data })
          : await this.createRecord(context, appId, { data: item.data });
        results.push({ index, ok: true, id: saved.id, category: null, message: null });
      } catch (error) {
        // F12: rows are reported individually; a failed row never rolls
        // back rows the external side already accepted.
        if (error instanceof HttpException) {
          const body = error.getResponse() as { category?: string; message?: string };
          results.push({ index, ok: false, id: null, category: body.category ?? 'server', message: body.message ?? 'Failed' });
        } else if (error instanceof BadRequestException) {
          results.push({ index, ok: false, id: null, category: 'validation', message: 'Invalid value' });
        } else if (error instanceof ForbiddenException || error instanceof NotFoundException) {
          results.push({ index, ok: false, id: null, category: 'auth', message: 'Not permitted' });
        } else {
          results.push({ index, ok: false, id: null, category: 'server', message: 'Failed' });
        }
      }
    }
    return { results };
  }
}

// ---------------------------------------------------------------------------
// Controllers.
// ---------------------------------------------------------------------------

@ApiTags('external-connections')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant/external-connections')
export class ExternalConnectionsController {
  constructor(private readonly service: ExternalAppsService) {}

  @Get()
  list(@AuthenticatedTenant() context: TenantContext) {
    return this.service.listConnections(context);
  }

  @Post()
  create(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.service.createConnection(context, parseInput(connectionCreateInput, body));
  }

  @Put(':connectionId')
  update(@AuthenticatedTenant() context: TenantContext, @Param('connectionId') connectionId: string, @Body() body: unknown) {
    return this.service.updateConnection(context, parseInput(identifier, connectionId), parseInput(connectionUpdateInput, body));
  }

  @Delete(':connectionId')
  remove(@AuthenticatedTenant() context: TenantContext, @Param('connectionId') connectionId: string) {
    return this.service.deleteConnection(context, parseInput(identifier, connectionId));
  }

  @Post(':connectionId/test')
  @HttpCode(200)
  test(@AuthenticatedTenant() context: TenantContext, @Param('connectionId') connectionId: string) {
    return this.service.testConnection(context, parseInput(identifier, connectionId));
  }
}

@ApiTags('external-apps')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant/external-apps')
export class ExternalAppsController {
  constructor(private readonly service: ExternalAppsService) {}

  @Get()
  list(@AuthenticatedTenant() context: TenantContext) {
    return this.service.listApps(context);
  }

  @Post()
  create(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.service.createApp(context, parseInput(externalAppCreateInput, body));
  }

  @Get(':appId')
  get(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.service.getApp(context, parseInput(identifier, appId));
  }

  @Put(':appId')
  update(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.service.updateApp(context, parseInput(identifier, appId), parseInput(externalAppUpdateInput, body));
  }

  @Delete(':appId')
  remove(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.service.deleteApp(context, parseInput(identifier, appId));
  }

  @Post(':appId/verify')
  @HttpCode(200)
  verify(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.service.verifyApp(context, parseInput(identifier, appId));
  }
}

@ApiTags('external-records')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant/external-apps/:appId/records')
export class ExternalRecordsController {
  constructor(private readonly service: ExternalAppsService) {}

  @Get()
  list(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Query() query: unknown) {
    return this.service.listRecords(context, parseInput(identifier, appId), parseInput(listQueryInput, query ?? {}));
  }

  @Post()
  create(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.service.createRecord(context, parseInput(identifier, appId), parseInput(recordCreateInput, body));
  }

  @Post('batch')
  batch(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.service.batchRecords(context, parseInput(identifier, appId), parseInput(recordBatchInput, body));
  }

  @Get(':key')
  get(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('key') key: string) {
    return this.service.getRecord(context, parseInput(identifier, appId), key);
  }

  @Put(':key')
  update(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('key') key: string, @Body() body: unknown) {
    return this.service.updateRecord(context, parseInput(identifier, appId), key, parseInput(recordUpdateInput, body));
  }

  @Delete(':key')
  remove(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('key') key: string) {
    return this.service.deleteRecord(context, parseInput(identifier, appId), key);
  }
}
