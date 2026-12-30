import type { OpenAPIObject, OperationObject, ParameterObject, ResponseObject, SchemaObject } from '@nestjs/swagger';
import { apiTokenActions, fieldTypes, indexPurposes, textSearchModes } from '@suzubase/shared-types';
import { z } from 'zod';
import { appHttp } from './app-schema';
import { designerCreateInput } from './designer-entry';
import { authHttp } from './identity';
import { sampleHttp } from './sample';
import { notificationHttp, systemNotificationHttp } from './notifications';
import { commentHttp } from './comments';
import { csvHttp } from './csv';
import { appCreationHttp } from './app-creation';
import { spaceTemplatesHttp } from './space-templates';
import { fileHttp } from './files';
import { recordHttp } from './records';
import { indexHttp } from './runtime-indexes';
import { tenantHttp } from './tenant-admin';
import { directoryHttp } from './directory-api';
import { oauthHttp } from './oauth';
import { samlHttp } from './saml';
import { secureAccessHttp } from './secure-access';
import { basicGateHttp } from './basic-gate-admin';
import { brandingHttp } from './branding';
import { performanceHttp, statisticsHttp } from './statistics';
import { featureGateHttp } from './feature-gates';
import { connectorHttp } from './connectors';
import { externalAppsHttp } from './external-apps';
import { governanceHttp } from './governance';
import { siemHttp } from './siem';
import { aiHttp } from './ai';
import { aiFeaturesHttp } from './ai-features';
import { appWebhookHttp, bulkDeleteHttp } from './admin-collab';
import { workflowRuntimeHttp } from './workflow-runtime';
import { workflowHttp } from './workflow-definitions';
import { workflowOverviewHttp } from './workflow-overview';
import { tokenHttp } from './api-tokens';
import { formulaInput } from './formula';
import { importHttp, importHttp2, importHttp3 } from './import';
import { identifier } from './validation';
import { automationHttp } from './automation';
import { categoryHttp } from './categories';
import { portalHttp } from './portal';
import { spacesHttp } from './spaces';
import { spaceFileHttp } from './space-files';
import { guestHttp } from './guests';
import { searchHttp } from './global-search';
import { searchTokenHttp } from './search-tokens';
import { pushHttp } from './push';
import { peopleHttp } from './people';
import { publicFormsHttp } from './public-forms';
import { formVariantInput, formVariantsHttp } from './form-variants';
import { profileFieldHttp } from './profile-fields';
import { mailSharingHttp } from './mail-sharing';

import { customizationGovernanceHttp } from './customization-governance';
import { aggregateQueryInput, chartInput } from './chart-input';

const id = identifier;
const text = z.string();
const integer = z.int();
const flag = z.boolean();
const timestamp = text.describe('PostgreSQL timestamp with time zone');
const dateOrNull = timestamp.nullable();
const nullableId = id.nullable();
const recordNo = text.regex(/^[0-9]+$/);
const tenantId = z.object({ tenantId: id });
const appId = tenantId.extend({ appId: id });
const result = (name: string) => z.object({ [name]: z.literal(true) });
const field = z.object({
  fieldId: id, code: text, name: text, type: z.enum(fieldTypes), required: flag, uniqueValue: flag,
  options: z.array(appHttp.option), formula: formulaInput.nullable(), layoutElement: appHttp.layoutInput.nullable(),
  lookup: appHttp.lookupInput.nullable().optional(),
  related: appHttp.relatedInput.nullable().optional(),
  table: appHttp.tableInput.nullable().optional(),
  autoNumber: appHttp.numbering.nullable(), searchMode: z.enum(textSearchModes).nullable(),
  attributes: appHttp.fieldAttributes.nullable().optional(),
});
const recordAction = z.object({
  id, name: text, targetAppId: id,
  mappings: z.array(z.object({
    targetFieldId: id,
    source: z.union([
      z.object({ kind: z.literal('field'), fieldId: id }),
      z.object({ kind: z.literal('constant'), value: text }),
    ]),
  })),
});
const announcement = z.object({
  tenantId: id, id, kind: z.enum(['announcement', 'todo']), title: text, body: text, pinned: flag, createdBy: id, createdAt: timestamp, updatedAt: timestamp,
});
const displayTarget = z.object({
  principalKind: z.enum(['user', 'group', 'organization']), principalId: id, includeDescendants: flag,
});
const displayTargetsReply = z.object({ itemKind: z.enum(['app', 'space', 'announcement']), itemId: id, targets: z.array(displayTarget) });
const displayTargetsOverview = z.object({
  apps: z.array(z.object({ id, name: text, targets: z.array(displayTarget) })),
  spaces: z.array(z.object({ id, name: text, targets: z.array(displayTarget) })),
  announcements: z.array(z.object({ id, title: text, kind: z.enum(['announcement', 'todo']), targets: z.array(displayTarget) })),
});
const templateInfo = z.object({
  id: text, name: text, category: text, description: text, creates: z.array(text),
});
const workInbox = z.object({
  pending: z.array(z.object({ appId: id, appName: text, recordId: id, recordNo, state: text, stateName: text })),
  processed: z.array(z.object({
    appId: id, appName: text, recordId: id, recordNo, state: text.nullable(), stateName: text.nullable(), actedAt: timestamp,
  })),
});
const formField = field.extend({ editable: flag });
const viewConfiguration = z.object({
  views: z.array(appHttp.viewInput.extend({ id })), defaultId: nullableId,
});
const versionedViews = viewConfiguration.extend({ version: integer });
const acl = z.object({
  app: z.array(appHttp.aclInput.shape.app.element.extend({ id })),
  record: z.array(appHttp.aclInput.shape.record.element.extend({ id })),
  field: z.array(appHttp.aclInput.shape.field.element.extend({ id })),
});
const grant = z.object({ allowed: flag, matched: z.array(text), allowedRecords: recordNo.optional() });
const preview = z.object({
  app: z.record(text, grant), record: z.record(text, grant), fields: z.record(text, z.record(text, grant)), matchedRecords: recordNo.optional(),
});
const appSummary = z.object({ id, name: text, code: text, description: text, icon: text.nullable(), sortOrder: z.int().nullable(), recordUpdatedAt: dateOrNull, archivedAt: dateOrNull, deletedAt: dateOrNull });
const draftStatus = z.enum(['editing', 'validation-failed', 'publishable']).nullable();
const app = appSummary.extend({
  tenantId: id, icon: text.nullable(), themeColor: text.nullable(), titleFieldId: nullableId, duplicateHint: flag,
  numericPrecision: integer, attachmentMaxBytes: integer, attachmentMaxCount: integer, attachmentTypes: z.array(text),
  localDrafts: flag, commentsEnabled: flag, inlineEditEnabled: flag, adminMemo: text, createdBy: id, publishedSchemaVersion: integer,
  historyDisabled: flag.optional(), maintenanceMode: flag.optional(), searchExcluded: flag.optional(), fiscalYearStartMonth: integer.optional(),
  draftSchemaVersion: integer.nullable(), draftStatus,
});
const creationPreview = z.object({
  kind: text, encoding: text.nullable(), rowCount: integer,
  columns: z.array(z.object({
    header: text, name: text, type: text, mixed: flag, note: text.nullable(), samples: z.array(text),
  })),
});
const creationResult = z.object({
  app: z.object({ id, name: text, code: text }),
  deduplicated: z.boolean().optional(),
  import: z.object({
    id, schemaVersion: integer, eligible: integer, failed: integer, imported: integer,
    remaining: integer, lookupColumns: z.array(z.looseObject({})), eligibleRows: integer,
    importedRows: integer,
    errorReport: z.array(z.object({ line: integer, issues: z.array(z.looseObject({})) })),
  }),
});
const spaceTemplateSummary = z.object({
  id, name: text, sourceSpaceId: id.nullable(), createdBy: id,
  createdAt: timestamp, updatedAt: timestamp, appCount: integer,
  apps: z.array(z.object({ sourceAppId: id, code: text, name: text })),
  space: z.object({
    name: text, visibility: text, coverRef: text.nullable(),
    portalMultiTopic: flag, lockMembership: flag, onlyAdminsCreateApps: flag,
  }),
});
const spaceTemplateCreateResult = z.object({
  template: spaceTemplateSummary,
  skippedApps: z.array(z.object({ appId: id, name: text, reason: text })),
});
const spaceTemplateBuildResult = z.object({
  space: z.object({ id, name: text }),
  apps: z.array(z.object({ sourceAppId: id, appId: id, code: text, name: text })),
  convertedFields: z.array(z.object({ appCode: text, fieldCode: text, fieldName: text, reason: text })),
  droppedActions: z.array(z.object({ appCode: text, actionName: text, reason: text })),
  strippedAssignees: z.array(z.object({ appCode: text, count: integer })),
  resetSettings: z.array(text),
  workflowNotes: z.array(text),
});
const referencedBy = z.object({
  references: z.array(z.object({
    appId: id, appName: text, fieldId: id, fieldName: text, kind: z.enum(['lookup', 'related']),
  })),
});
const migrationIssue = z.looseObject({
  fieldId: text.optional(), recordNo: recordNo.optional(), value: text.nullable().optional(), reason: text,
});
const migrationReport = z.object({
  strategy: z.object({ incompatible: z.enum(['reject', 'clear-optional']) }), actorId: id, occurredAt: timestamp,
  migrated: integer, failed: integer, incompatibleValues: z.array(migrationIssue),
});
const impactUnknown = z.looseObject({ id: text, level: z.enum(['blocking', 'low']), category: text, message: text, object: text.optional() });
const publishConflict = z.looseObject({
  message: text, appId: id.optional(), version: integer.optional(), problems: z.array(migrationIssue).optional(),
  migrationRequired: flag.optional(), skippedDependencies: z.array(text).optional(),
  staleImpact: flag.optional(), blockingUnknowns: z.array(impactUnknown).optional(),
  unacknowledgedUnknowns: z.array(impactUnknown).optional(), impact: z.looseObject({}).optional(),
});
// Batch 1 segment B: NB-G02 written ruling (full text and rationale in
// docs/publish-guard.md). Locked verbatim by packages/db/test/batch1-publish-guard.test.cjs.
export const publishGuardDescription = [
  'Publish guard (P2-01 / NB-G02 ruling: guard fields stay OPTIONAL).',
  'Order of checks: (1) stale guard, (2) blocking unknowns, (3) low-risk acknowledgement.',
  '(1) expectedBaseVersion / expectedImpactDigest are optional. When supplied, a mismatch with the published version or the recomputed impact digest is a 409 with staleImpact=true and the recomputed impact.',
  'DEGRADED SEMANTICS WHEN OMITTED: an omitted guard field is not checked at all; the server publishes the live draft as it stands at publish time, so the caller forfeits stale-confirmation protection (a draft edited after the caller reviewed it is not detected).',
  'Omitting the guard never relaxes (2) or (3).',
  '(2) Any blocking unknown is a 409 with blockingUnknowns, whether or not the guard or acknowledgements are supplied.',
  '(3) When the recomputed impact contains low-risk unknowns, acknowledgeLowRiskUnknowns must name every one of them by id; a missing or partial acknowledgement is a 409 with unacknowledgedUnknowns listing exactly the items still unacknowledged, whether or not the guard is supplied.',
].join(' ');
const publishedApp = appSummary.omit({ deletedAt: true }).extend({
  icon: text.nullable(), themeColor: text.nullable(), titleFieldId: nullableId, localDrafts: flag, schemaVersion: integer,
  commentsEnabled: flag, inlineEditEnabled: flag, actions: z.array(recordAction),
  workflowStates: z.array(z.object({ code: text, name: text })),
  fields: z.array(formField), formLayout: appHttp.formLayoutInput, categories: categoryHttp.reply,
  formVariant: formVariantsHttp.resolvedReply.optional()
    .describe('J1: present only when a form variant resolves for the caller; the create form uses it instead of fields/formLayout.'),
  can: z.object({ edit: flag, delete: flag, create: flag, manage: flag, export: flag }),
  ...viewConfiguration.shape,
});
const draft = z.object({
  version: integer.nullable(), status: draftStatus, autoNumberHelp: text,
  fields: z.array(field), publishedFields: z.array(field), formLayout: appHttp.formLayoutInput,
  categories: categoryHttp.reply, actions: z.array(recordAction), ...viewConfiguration.shape,
  // CORE-B2 (contract SS2.3): server-computed draft state -- which parts
  // of the open draft are not yet effective, plus the last draft edit
  // and last publish as recorded server facts (actor + time).
  state: z.object({
    permissionChanged: flag, formChanged: flag, publishedVersion: integer,
    lastDraftEdit: z.object({ by: id, byName: text.nullable(), at: timestamp }).nullable(),
    lastPublish: z.object({ by: id, byName: text.nullable(), at: timestamp }).nullable(),
  }),
});
const choice = z.object({ id, name: text });
const selectors = z.object({ user: z.array(choice.extend({ disabled: flag })), organization: z.array(choice), group: z.array(choice) });
const data = z.record(text, text).describe('Values keyed by field UUID. Numeric values are canonical decimal strings.');
const record = z.object({
  id, appId: id, recordNo, data, schemaVersion: integer, revision: integer, status: text,
  createdBy: id, createdAt: timestamp, updatedBy: id, updatedAt: timestamp,
  categoryIds: z.array(id).optional().describe(
    'Category node ids assigned to this record. Optional compatibility property: ' +
    'ABSENCE means this response did not provide the property (legacy shape for apps ' +
    'that never used categories) and is NOT proof that the record has no category ' +
    'assignments; an empty array is an explicit empty assignment set. Never use the ' +
    'presence or absence of this property as an authorization signal.'),
});
const revisionConflict = z.looseObject({ code: z.literal('REVISION_CONFLICT'), message: text, current: record });
const recordForm = z.object({
  record, fields: z.array(formField), formLayout: appHttp.formLayoutInput, can: z.object({ edit: flag, delete: flag }),
  editForm: formVariantsHttp.editFormReply.optional()
    .describe('J1: present only when a form variant resolves for the caller; the edit form uses it instead of fields/formLayout. The detail payload stays the standard form.'),
});
const listTotals = z.object({ count: text, summaries: z.array(z.object({
  fieldId: id, method: z.enum(['sum', 'average', 'max', 'min', 'count']), value: text.nullable(),
})) });
const page = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), nextCursor: recordNo.nullable() });
const recycle = z.object({ id, recordNo, revision: integer, deletedAt: timestamp });
const rowIssue = z.object({ field: text, message: text });
const errorSchema = z.looseObject({
  statusCode: integer.optional(), error: text.optional(), code: text.optional(),
  message: z.union([text, z.array(text), z.array(rowIssue)]).optional(),
});
const rowError = z.union([text, errorSchema]);
const batch = z.object({
  results: z.array(z.union([z.object({ index: integer, record }), z.object({ index: integer, status: integer, error: rowError })])),
});
const batchUpdate = z.object({
  results: z.array(z.union([
    z.object({ index: integer, id, status: z.literal(200), record }),
    z.object({ index: integer, id, status: integer, error: rowError }),
  ])),
});
const search = z.object({
  totals: listTotals.optional(),
  count: recordNo, items: z.array(record.pick({ id: true, recordNo: true, data: true, revision: true, schemaVersion: true })),
  databaseRoundTripMs: z.number().optional(),
});
const chartReply = chartInput.extend({
  id, createdBy: id, schedule: chartInput.shape.schedule.unwrap().nullable(),
});
const chartList = z.array(chartReply);
const versionedCharts = z.object({ version: integer, charts: z.array(chartReply) });
const aggregateReply = z.object({
  kind: z.enum(['aggregate', 'crosstab']),
  chart: z.object({ id, name: text }).nullable(),
  result: z.looseObject({}),
});
const chartSnapshots = z.array(z.object({
  id, slotKey: text, status: text, payload: z.looseObject({}).nullable(), takenAt: timestamp,
}));
const aggregates = z.object({
  count: recordNo, fields: z.array(z.object({ fieldId: id, sum: text.nullable(), average: text.nullable() })),
});
const archive = z.object({ data, definitions: z.record(text, field) });
const history = z.object({
  historyDisabled: flag.optional(),
  schemas: z.record(text, z.array(field)),
  events: z.array(z.object({
    eventId: id, recordRevision: integer, schemaVersion: integer, occurredAt: timestamp, actorId: id,
    restoredFromRevision: integer.nullable().optional(),
    actorLabel: text, source: text, kind: text, objectType: text, objectId: nullableId,
    recorded: flag.optional(),
    workflow: z.object({ action: text.nullable(), from: text.nullable(), to: text.nullable(),
      reason: text.nullable(), assigneeIds: z.array(id) }).optional(),
    changes: z.array(z.object({ fieldId: id, rowId: id.optional(), childFieldId: id.optional(),
      rowChange: z.enum(['added', 'removed', 'moved']).optional(), oldValue: text.nullable(), newValue: text.nullable() })),
  })),
});
const historyExport = history.extend({ recordId: id, recordNo, recordRevision: integer, archive: archive.optional() });
const settings = z.object({
  id, name: text, allowAppCreation: flag, localDrafts: flag, timeZone: text, passwordMinimum: integer, passwordComplexity: flag,
});
const rolePasswordPolicy = z.object({ minimum: integer, complexity: flag, forbidLoginName: flag, maxAgeDays: integer.nullable(), history: integer });
const passwordPolicyView = z.object({ member: rolePasswordPolicy, admin: rolePasswordPolicy, expiryGraceUntil: text.nullable() });
const user = z.object({ id, email: text, loginName: text.nullable(), displayName: text.nullable() });
const grants = z.object({ canManageRecycleBin: flag, canReadArchivedFields: flag, isAdmin: flag });
const profile = user.pick({ email: true, displayName: true }).extend({
  tenantId: id, userId: id, ...grants.shape, canCreateApps: flag, allowAppCreation: flag, localDrafts: flag,
  timeZone: text, localDraftLogout: z.literal('clear'), draftExpiryHours: integer, sampleGuest: flag,
  authMethod: z.enum(['password', 'saml']),
  // B2-C X-M1-L: effective member locale + tenant system values.
  language: z.enum(['ja', 'zh']), systemLanguage: z.enum(['ja', 'zh']),
  displayTimeZone: text.nullable(), systemTimeZone: text,
});
const organization = tenantId.extend({ id, name: text, parentId: nullableId, code: text });
const organizationReservation = tenantId.extend({
  id, status: z.enum(['DRAFT', 'SCHEDULED', 'APPLYING', 'APPLIED', 'FAILED', 'CANCELED']),
  executeAt: timestamp.nullable(), timeZone: text,
  baseline: z.object({ organizations: z.array(z.looseObject({})), members: z.array(z.looseObject({})), groups: z.array(z.looseObject({})) }),
  baselineHash: text, operations: z.array(z.looseObject({})), createdBy: id,
  createdAt: timestamp, updatedAt: timestamp, claimedAt: dateOrNull, appliedAt: dateOrNull, failureReason: text.nullable(),
});
const group = tenantId.extend({ id, name: text, code: text });
// B2-B seg1 (U-01): three-state deactivation.
const memberStatus = z.enum(['active', 'deactivation_pending_transfer', 'inactive']);
const directory = z.object({
  settings, members: z.array(user.extend({ ...grants.shape, label: text, disabledAt: dateOrNull, organizationId: nullableId,
    status: memberStatus, transfereeUserId: nullableId })),
  organizations: z.array(organization), groups: z.array(group), groupMembers: z.array(tenantId.extend({ groupId: id, userId: id })),
});
const file = z.object({ id, state: z.literal('READY'), name: text, bytes: integer, sha256: text });
const csvMappingSummary = z.object({ id, name: text });
const csvMapping = csvMappingSummary.extend({
  tenantId: id, appId: id, mapping: csvHttp.mappingInput.shape.mapping, createdBy: id,
  createdAt: timestamp, updatedAt: timestamp,
});
const importJob = z.object({
  id, schemaVersion: integer, eligible: integer, failed: integer, imported: integer, remaining: integer,
  eligibleRows: integer, importedRows: integer,
  lookupColumns: z.array(text),
  errorReport: z.array(z.object({ line: integer, issues: z.array(z.union([errorSchema, z.object({ column: text, message: text })])) })),
});
const token = z.object({
  id, label: text, actions: z.array(z.enum(apiTokenActions)), createdAt: timestamp, issuedBy: id, revokedAt: dateOrNull,
});
const runtimeIndex = appId.extend({
  id, fieldId: id, fieldType: z.enum(fieldTypes), purpose: z.enum(indexPurposes), reason: text,
  state: z.enum(['building', 'available', 'failed']), requestedBy: id, requestedAt: timestamp, availableAt: dateOrNull,
  failureReason: text.nullable(), problems: z.array(z.object({ recordNo, value: text.nullable(), reason: text })),
  problemCount: integer, retireRequested: dateOrNull, retireReason: text.nullable(), retiredAt: dateOrNull, lastUsedAt: dateOrNull,
});

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
type Media = 'application/json' | 'application/octet-stream' | 'application/zip' | 'text/csv' | 'image/png' | 'image/jpeg' | 'image/webp' | 'application/samlmetadata+xml';
type Contract = {
  reply?: z.ZodType;
  body?: z.ZodType;
  query?: z.ZodType;
  status?: number;
  optionalBody?: boolean;
  description?: string;
  conflict?: z.ZodType;
  download?: Media[];
  binaryBody?: boolean;
  formBody?: z.ZodType;
};

const exportJob = z.object({
  id, appId: id, status: z.enum(['queued', 'running', 'sealed', 'failed', 'cancelled']),
  stage: text, progress: z.record(text, integer), snapshotCutoff: timestamp.nullable(),
  attempts: integer, error: text.nullable(), packageSha256: text.nullable(), packageBytes: integer.nullable(),
  createdAt: timestamp, updatedAt: timestamp, sealedAt: timestamp.nullable(), sensitiveDataNotice: text,
});
const exportDetail = exportJob.extend({ manifest: z.looseObject({}).nullable() });

const migrationJob = z.object({
  id, status: z.enum(['uploaded', 'staging', 'ready', 'activated', 'failed', 'cancelled']),
  stage: text, completion: z.enum(['complete', 'pending']).nullable(),
  sourceExportId: text.nullable(), sourceInstanceId: text.nullable(), sourceTenantId: nullableId,
  sourceAppId: nullableId, sourceAppCode: text.nullable(), packageSha256: text, packageBytes: integer,
  targetAppId: nullableId, duplicateOf: nullableId, duplicateConfirmed: flag,
  userMapping: z.record(text, text), groupMapping: z.record(text, text),
  organizationMapping: z.record(text, text), dependencyDecisions: z.looseObject({}),
  pending: z.looseObject({}), entityMapping: z.array(z.looseObject({})),
  attempts: integer, error: text.nullable(), report: z.looseObject({}).nullable(),
  errorReport: z.looseObject({}).nullable(),
  createdAt: timestamp, updatedAt: timestamp, activatedAt: timestamp.nullable(),
  sensitiveDataNotice: text,
});
const migrationAuditEntry = z.object({
  id, action: text, objectType: text, objectId: text.nullable(),
  fieldSurface: z.array(text), createdAt: timestamp,
});

const applications = '/apps/{appId}';
const records = applications + '/records';
const entry = records + '/{recordId}';
const tenant = '/tenant';
const csv = applications + '/csv';
const views = applications + '/draft/views';
const indexes = applications + '/indexes';
const portalSummary = z.looseObject({
  id, name: text, kind: text,
  currentPublishedVersion: integer.nullable(), currentDraftVersion: integer.nullable(),
  archivedAt: timestamp.nullable().optional(),
});
const portalWidgetDoc = z.looseObject({
  instanceId: text, typeId: text, config: z.record(text, z.unknown()),
  layout: z.looseObject({ x: integer, y: integer, w: integer, h: integer }),
});
const portalPageDoc = z.looseObject({ id: text, title: text, widgets: z.array(portalWidgetDoc) });
const portalViewReply = z.looseObject({
  portal: portalSummary, hasPublished: flag, version: integer.nullable(), pages: z.array(portalPageDoc),
});
const portalDraftReply = z.looseObject({
  portalId: id, version: integer.nullable(), revision: integer, baseVersion: integer.nullable(),
  basePublishedVersion: integer.nullable(), stale: flag,
  pages: z.array(portalPageDoc),
  evaluations: z.array(z.looseObject({ instanceId: text, status: text, reason: text.optional() })),
});
const widgetOutcomeReply = z.looseObject({ state: text, data: z.unknown().optional() });
const testrunRole = z.enum(['submitter', 'approver']);
const testrunRecord = z.object({
  id, appId: id, data: z.record(text, z.unknown()),
  status: z.enum(['draft', 'submitted', 'approved', 'completed']), createdByRole: text,
});
const testrunAction = z.object({
  id, recordId: nullableId,
  kind: z.enum(['create_record', 'notify', 'webhook', 'update_fields', 'advance_workflow', 'workflow', 'other']),
  summary: z.record(text, z.unknown()), executed: flag,
});
const testrunSession = z.object({
  session: z.object({ id, appId: id, role: testrunRole, status: z.enum(['active', 'closed']) }),
  records: z.array(testrunRecord), actions: z.array(testrunAction),
});

// B2-B seg2 (X-S5 User API).
const dirRef = z.object({ id, code: text });
const dirServices = z.object({ canCreateApps: flag, canManageRecycleBin: flag, canReadArchivedFields: flag });
const dirUser = z.object({
  id, code: text.nullable(), email: text, name: text.nullable(), status: memberStatus, valid: flag, isAdmin: flag,
  transfereeUserId: nullableId, primaryOrganization: dirRef.nullable(), groups: z.array(dirRef), services: dirServices,
});
const dirOrganization = z.object({ id, code: text, name: text, parentId: nullableId, parentCode: text.nullable() });
const dirGroup = z.object({ id, code: text, name: text });
const codeChanged = z.object({ id, code: text, changed: flag });
const deactivation = z.object({
  disabled: z.literal(true), status: memberStatus, alreadyDeactivated: flag.optional(), openExceptions: integer.optional(),
  revoked: z.looseObject({ sessionVersion: integer, apiTokens: integer, oauthGrants: integer, oauthTokens: integer, oauthCodes: integer,
    directoryTokens: integer, clientCertificates: integer }).optional(),
  transfer: z.object({ transferred: integer, queued: integer }).optional(),
});
const dirRowError = z.object({ line: integer, column: text.optional(), code: text, message: text });
const csvJob = z.looseObject({
  jobId: id, target: z.enum(['users', 'organizations', 'groups', 'user_organizations', 'user_groups', 'user_services']),
  status: z.enum(['previewed', 'completed', 'completed_with_errors', 'failed']), mode: z.enum(['atomic', 'partial']).nullable(),
  requestKey: text.nullable(), impactDigest: text, preview: z.looseObject({ counts: z.record(text, integer), rows: z.array(z.looseObject({ line: integer, key: text, kind: text })) }),
  errors: z.array(dirRowError), result: z.looseObject({}).nullable(), createdAt: timestamp, expiresAt: timestamp, executedAt: dateOrNull,
  replayed: flag.optional(),
});
const scimToken = z.object({ id, issuedBy: id, createdAt: timestamp, expiresAt: timestamp, lastUsedAt: dateOrNull, revokedAt: dateOrNull, rotatedFrom: nullableId });
const scimConnector = z.object({ tenantId: id, id, name: text, createdBy: id, createdAt: timestamp, disabledAt: dateOrNull });
const scimSecret = z.object({ id, issuedBy: id, expiresAt: timestamp, createdAt: timestamp, secret: text.describe('sbs1_ secret, shown once') });
const directoryToken = z.object({ id, label: text, scopes: z.array(text), issuedBy: id, expiresAt: dateOrNull, lastUsedAt: dateOrNull.optional(), createdAt: timestamp, revokedAt: dateOrNull.optional() });
const compatUser = z.object({ id, code: text.nullable(), name: text.nullable(), email: text, valid: flag, status: memberStatus, primaryOrganization: text.nullable() });
const dirAuth = ' Authentication (U-06 order): directory token (Bearer sbd1_, scope ';
const scoped = (scope: string, text: string) => text + dirAuth + scope + ') > password (X-Cybozu-Authorization: not supported, refused with 401 password_auth_not_supported) > tenant administrator session. Application tokens (sb1_) are refused.';
const compatNote = ' kintone migration compatibility adapter: official code locators, resolved to internal ids, same write rules as /directory. Multi-item requests are atomic.';

// X-W10 customization governance chain (house rules, see
// docs/customization-governance.md). Reply shapes follow the service
// return values in customization-governance.ts.
const govManifestCategory = z.looseObject({ granted: flag, note: text });
const govManifest = z.looseObject({
  record_read: govManifestCategory, record_write: govManifestCategory,
  network_egress: z.looseObject({ granted: flag, note: text, domains: z.array(text) }),
  external_notify: govManifestCategory, dom_custom: govManifestCategory,
});
const govMode = z.enum(['STANDARD', 'SMALL_TENANT']);
const govSettingsReply = z.looseObject({
  tenantId: id, governanceEnabled: flag, mode: govMode, mandatory: flag,
  reviewerPool: z.array(id), approverPool: z.array(id),
});
const govExemption = z.looseObject({
  tenantId: id, appId: id, reason: text, exemptedBy: id, createdAt: timestamp,
  revokedBy: nullableId, revokedAt: dateOrNull,
});
const govTemplateVersion = z.looseObject({
  tenantId: id, id, templateId: id, version: integer, contentDigest: text,
  capabilityManifest: govManifest, itemsSnapshot: z.array(z.record(text, z.unknown())),
  createdBy: id, createdAt: timestamp,
});
const govTemplate = z.looseObject({
  tenantId: id, id, name: text, purpose: text, scopeNote: text, maintainedBy: id,
  status: z.enum(['ACTIVE', 'RETIRED']), createdAt: timestamp, updatedAt: timestamp,
});
const govTemplateWithVersions = z.looseObject({
  tenantId: id, id, name: text, purpose: text, scopeNote: text, maintainedBy: id,
  status: z.enum(['ACTIVE', 'RETIRED']), createdAt: timestamp, updatedAt: timestamp,
  versions: z.array(govTemplateVersion),
});
const govRequestStatus = z.enum(['DRAFT', 'IN_REVIEW', 'CHANGES_REQUESTED', 'REJECTED', 'REVIEW_PASSED',
  'TEST_PASSED', 'APPROVED', 'DEPLOYED', 'WITHDRAWN', 'APPROVAL_INVALIDATED']);
const govRequestRow = z.looseObject({
  tenantId: id, id, appId: id, requestType: z.enum(['JS_CSS', 'CUSTOM_VIEW', 'CAPABILITY', 'BUNDLED']),
  title: text, purpose: text, applicantId: id, status: govRequestStatus,
  templateVersionId: nullableId, baseAppVersion: text, currentDecisionRound: integer,
  attentionReason: text.nullable(), createdAt: timestamp, updatedAt: timestamp, submittedAt: dateOrNull,
});
const govItem = z.looseObject({
  tenantId: id, id, requestId: id, position: integer,
  itemKind: z.enum(['CUSTOMIZATION_VERSION', 'CUSTOM_VIEW_CANDIDATE', 'CAPABILITY_MANIFEST']),
  customizationVersionId: nullableId, customizationVersionNo: integer.nullable(),
  viewCandidateRef: z.record(text, z.unknown()).nullable(), capabilityManifestId: nullableId,
  artifactDigest: text,
});
const govDecision = z.looseObject({
  tenantId: id, id, requestId: id, round: integer, kind: z.enum(['REVIEW', 'APPROVAL']),
  decision: z.enum(['PASS', 'APPROVE', 'REQUEST_CHANGES', 'REJECT']), deciderId: id,
  comment: text.nullable(), candidateSetDigest: text, baseAppVersion: text,
  bindingCustomizationVersionRef: text.nullable(), bindingArtifactDigest: text.nullable(),
  bindingCapabilityManifestDigest: text.nullable(), bindingReviewDecisionId: nullableId,
  bindingTestReceiptId: nullableId, createdAt: timestamp,
});
const govReceipt = z.looseObject({
  tenantId: id, id, requestId: id, round: integer, candidateSetDigest: text, configDigest: text,
  environmentKind: z.literal('ISOLATED_TEST'), isolationAttestation: z.record(text, z.unknown()),
  result: z.enum(['PASSED', 'FAILED']), executedBy: id, detail: text.nullable(), createdAt: timestamp,
});
const govDeployment = z.looseObject({
  tenantId: id, id, requestId: id, approvalDecisionId: id,
  bindingSnapshot: z.record(text, z.unknown()), revalidationResult: z.record(text, z.unknown()),
  deployedBy: id, outcome: z.enum(['SUCCEEDED', 'FAILED']), failureReason: text.nullable(),
  createdAt: timestamp,
});
const govDetail = z.looseObject({
  tenantId: id, id, appId: id, requestType: z.enum(['JS_CSS', 'CUSTOM_VIEW', 'CAPABILITY', 'BUNDLED']),
  title: text, purpose: text, applicantId: id, status: govRequestStatus,
  templateVersionId: nullableId, baseAppVersion: text, currentDecisionRound: integer,
  attentionReason: text.nullable(), createdAt: timestamp, updatedAt: timestamp, submittedAt: dateOrNull,
  items: z.array(govItem), candidateSetDigest: text,
  manifest: z.looseObject({ id, manifest: govManifest, manifestDigest: text }).nullable(),
  decisions: z.array(govDecision), testReceipts: z.array(govReceipt),
  deployments: z.array(govDeployment),
  approvalBinding: z.looseObject({
    tenantId: id, appId: id, customizationVersionRef: text.nullable(),
    artifactDigest: text.nullable(), capabilityManifestDigest: text.nullable(),
    baseAppVersion: text, reviewDecisionId: nullableId, approvalDecisionId: id,
    testReceiptId: nullableId,
  }).nullable(),
});

const contracts: Record<string, Partial<Record<Method, Contract>>> = {
  '/health': { get: { reply: z.object({ status: z.literal('ok'), database: z.literal('connected'), version: z.string() }) } },
  '/apps/{appId}/customization/resources': {
    get: { reply: z.array(z.looseObject({ id, name: text, kind: z.enum(['javascript', 'css']), sha256: text, version: integer, enabled: flag })) },
    post: { body: z.looseObject({ name: text, kind: z.enum(['javascript', 'css']), content: text }), reply: z.looseObject({ id, name: text, kind: z.enum(['javascript', 'css']), sha256: text, version: integer, enabled: flag }), conflict: errorSchema },
  },
  '/apps/{appId}/customization/resources/{resourceId}': {
    patch: { body: z.looseObject({ name: text.optional(), kind: z.enum(['javascript', 'css']).optional(), content: text.optional(), sortOrder: integer.optional(), enabled: flag.optional() }), reply: z.looseObject({ id, name: text, kind: z.enum(['javascript', 'css']), sha256: text, version: integer, enabled: flag }) },
    delete: { reply: z.looseObject({ id, deletedAt: dateOrNull }) },
  },
  '/apps/{appId}/customization/resources/{resourceId}/versions': {
    get: { reply: z.array(z.looseObject({ version: integer, kind: z.enum(['javascript', 'css']), sha256: text, createdBy: id, createdAt: text })) },
  },
  '/apps/{appId}/customization/resources/{resourceId}/rollback': {
    post: { body: z.object({ version: integer }), reply: z.looseObject({ id, kind: z.enum(['javascript', 'css']), sha256: text, version: integer, restoredVersion: integer }) },
  },
  '/apps/{appId}/customization/resources/reorder': {
    post: { body: z.object({ items: z.array(z.object({ id, sortOrder: integer })) }), reply: z.object({ ok: flag }) },
  },
  '/apps/{appId}/customization/emergency-disable': {
    post: { reply: z.object({ disabled: integer }) },
  },
  '/apps/{appId}/customization/bootstrap': {
    get: { query: z.object({ session: z.string() }), reply: z.looseObject({
      protocol: z.literal('suzubase.customization.v1'), appId: id, sessionId: text,
      capability: text, resources: z.array(z.looseObject({ id, kind: z.enum(['javascript', 'css']), sha256: text, version: integer })),
    }) },
  },
  '/customization/resource/{appId}/{resourceId}': {
    get: { query: z.object({ token: z.string() }), reply: text },
  },
  '/tenant/customization-governance/status': {
    get: { reply: z.object({ gate: text, governanceEnabled: flag, mode: govMode, mandatory: flag }),
      description: 'X-W10 governance chain: gate + tenant switch state for the caller tenant. Answers 404 while the feature gate is not usable for the caller.' },
  },
  '/tenant/customization-governance/settings': {
    get: { reply: govSettingsReply, description: 'X-W10 governance chain: tenant governance settings (governance roles only).' },
    put: { body: customizationGovernanceHttp.settingsInput, reply: govSettingsReply, conflict: errorSchema,
      description: 'X-W10 governance chain: update governance settings (tenant administrators). Enabling mandatory mode runs the independent-authorization precheck and answers 400 with the failed checks.' },
  },
  '/tenant/customization-governance/exemptions': {
    get: { reply: z.array(govExemption), description: 'X-W10 governance chain: per-application mandatory-mode exemptions (governance roles only).' },
    post: { body: customizationGovernanceHttp.exemptionInput, reply: govExemption,
      description: 'X-W10 governance chain: grant (or refresh) a per-application exemption (tenant administrators).' },
  },
  '/tenant/customization-governance/exemptions/{appId}': {
    delete: { reply: govExemption, description: 'X-W10 governance chain: revoke the active exemption of one application (tenant administrators).' },
  },
  '/tenant/customization-governance/requests': {
    get: { reply: z.array(govRequestRow), description: 'X-W10 governance chain: tenant-wide change request list (governance roles only).' },
  },
  '/tenant/customization-governance/templates': {
    get: { reply: z.array(govTemplateWithVersions),
      description: 'X-W10 governance chain: governance templates with their versions.' },
    post: { body: customizationGovernanceHttp.templateInput, reply: govTemplate,
      description: 'X-W10 governance chain: create a governance template (tenant administrators).' },
  },
  '/tenant/customization-governance/templates/{templateId}/versions': {
    post: { body: customizationGovernanceHttp.templateVersionInput, reply: govTemplateVersion,
      description: 'X-W10 governance chain: append an immutable template version (tenant administrators).' },
  },
  '/tenant/customization-governance/templates/{templateId}/retire': {
    post: { reply: govTemplate, description: 'X-W10 governance chain: retire a template; in-flight requests keep their bound version (tenant administrators).' },
  },
  '/apps/{appId}/customization/governance/requests': {
    get: { reply: z.array(govRequestRow), description: 'X-W10 governance chain: change requests of one application.' },
    post: { body: customizationGovernanceHttp.createRequestInput, reply: govDetail, conflict: errorSchema,
      description: 'X-W10 governance chain: create a change request in DRAFT (application administrators).' },
  },
  '/apps/{appId}/customization/governance/requests/{requestId}': {
    get: { reply: govDetail, description: 'X-W10 governance chain: change request detail with items, decisions, test receipts, deployments and the approval binding. Reading evaluates baseline drift (T11/T14).' },
  },
  '/apps/{appId}/customization/governance/requests/{requestId}/items': {
    put: { body: customizationGovernanceHttp.itemsInput, reply: govDetail, conflict: errorSchema,
      description: 'X-W10 governance chain: replace the candidate composition (applicant only, DRAFT / CHANGES_REQUESTED only).' },
  },
  '/apps/{appId}/customization/governance/requests/{requestId}/manifest': {
    put: { body: customizationGovernanceHttp.manifestInput, reply: govDetail, conflict: errorSchema,
      description: 'X-W10 governance chain: replace the capability declaration (applicant only, DRAFT / CHANGES_REQUESTED only).' },
  },
  '/apps/{appId}/customization/governance/requests/{requestId}/submit': {
    post: { reply: govDetail, conflict: errorSchema,
      description: 'X-W10 governance chain: submit (T2 / T6 / T12). A second open request for the application answers 409 naming the occupying request.' },
  },
  '/apps/{appId}/customization/governance/requests/{requestId}/withdraw': {
    post: { reply: govDetail, conflict: errorSchema, description: 'X-W10 governance chain: withdraw (T13, applicant only).' },
  },
  '/apps/{appId}/customization/governance/requests/{requestId}/review': {
    post: { body: customizationGovernanceHttp.reviewInput, reply: govDetail, conflict: errorSchema,
      description: 'X-W10 governance chain: review decision (T3 / T4 / T5, assigned reviewers only, never the applicant).' },
  },
  '/apps/{appId}/customization/governance/requests/{requestId}/test-runs': {
    post: { body: customizationGovernanceHttp.testRunInput, reply: govDetail, conflict: errorSchema,
      description: 'X-W10 governance chain: run the isolated candidate test and issue the test receipt (T7, applicant only). An incomplete isolation attestation answers 400 and no receipt is issued.' },
  },
  '/apps/{appId}/customization/governance/requests/{requestId}/approval': {
    post: { body: customizationGovernanceHttp.approvalInput, reply: govDetail, conflict: errorSchema,
      description: 'X-W10 governance chain: approval decision (T8 / T9, assigned approvers only; in STANDARD mode the approver must differ from the reviewer). Approval freezes the nine-element binding.' },
  },
  '/apps/{appId}/customization/governance/requests/{requestId}/deploy': {
    post: { reply: govDetail, conflict: errorSchema,
      description: 'X-W10 governance chain: deploy the approved candidate (T10, applicant only). The nine-element binding is revalidated first; a revalidation failure invalidates the approval (T11) and returns the per-item report.' },
  },
  '/auth/local-login/accept': { post: { status: 200, body: tenantHttp.localLoginAcceptInput, reply: z.object({ enabled: z.literal(true), email: text }), conflict: errorSchema,
    description: 'The invited member sets their own local password (tenant password policy applies). One-time; expired or used invitations are not found.' } },
  '/auth/login': { post: { status: 200, body: authHttp.loginInput, description: 'Supply exactly one email or login name. Supply a factor after a two-factor challenge.',
    reply: z.union([z.object({ accessToken: text, expiresIn: integer }), z.object({ secondFactorRequired: z.literal(true) }),
      z.object({ accessToken: text, expiresIn: integer, passwordChangeRequired: z.literal(true), reason: z.enum(['must_change', 'expired']) })]) } },
  '/auth/password': { post: { status: 200, body: authHttp.changePasswordInput, reply: z.object({ accessToken: text, expiresIn: integer }),
    description: 'Changes the signed-in user\'s own password under the tenant policy for the user\'s role. Allowed for restricted (password-change-required) sessions. Revokes every previous session and returns a new full session.' } },
  '/auth/password-reset/request': { post: { status: 200, body: authHttp.passwordResetRequestInput, reply: z.object({ accepted: z.literal(true) }),
    description: 'CORE-B8 (U-02 / P-04): starts the self-service password reset. The response is identical whether or not the address belongs to a resettable account (anti-enumeration); when it does, a single-use sbr1_ token (30 minutes) is mailed as a /#reset-password= link through the tenant sender. SAML-only and break-glass accounts are not resettable here.' } },
  '/auth/password-reset/confirm': { post: { status: 200, body: authHttp.passwordResetConfirmInput, reply: z.object({ reset: z.literal(true) }),
    description: 'CORE-B8 (U-02 / P-04): consumes a password reset token and sets the new password under the tenant policy for the member\'s role. Unknown, superseded, used and expired tokens all return the same 401. A policy rejection leaves the token pending. Success revokes every existing session.' } },
  '/auth/profile': { get: { reply: profile } },
  '/auth/profile/locale': { put: { body: authHttp.localeInput, reply: authHttp.localeReply,
    description: 'B2-C X-M1-L: the member maintains their own locale (language and display time zone); null clears back to inheriting the tenant system values.' } },
  '/api/v1/apps/statistics': { get: { query: statisticsHttp.query, reply: statisticsHttp.appStatisticsReply,
    description: 'B2-D X-W8: application statistics for the applications the caller manages (U-12 shape: string counts, limit 1..100 default 100, offset default 0). dailyRequestCount is null while metering has never covered the tenant; the statistics block reports coverage (ok / partial / unknown). modifier is always null: last-modifier is not tracked.' } },
  '/api/v1/spaces/statistics': { get: { query: statisticsHttp.query, reply: statisticsHttp.spaceStatisticsReply,
    description: 'B2-D X-W8: space statistics for the spaces visible to the caller (tenant administrators see all; members see public and joined spaces; guests only their guest spaces). memberCount expands user / group / organization subjects and excludes space guests. modifier is always null: last-modifier is not tracked.' } },
  '/api/v1/governance/overview': { get: { reply: governanceHttp.overviewReply,
    description: 'B2-D X-W2: governance overview -- latest and latest completed analysis runs, active violation counts, rule count. Tenant administrators only (governance.read).' } },
  '/api/v1/governance/apps': { get: { reply: governanceHttp.appsReply,
    description: 'B2-D X-W2: per-application governance results of the latest completed run (fact metrics + governance scores + active violations). Tenant administrators only.' } },
  '/api/v1/governance/apps/{appId}': { get: { reply: governanceHttp.appDetailReply,
    description: 'B2-D X-W2: one application -- latest snapshot, score/metric trend over recent runs, and its violations. Tenant administrators only.' } },
  '/api/v1/governance/violations': { get: { reply: governanceHttp.violationsReply,
    description: 'B2-D X-W2: governance violations (lifecycle: open / acknowledged / exempted / resolved), optionally filtered by ?status=. Tenant administrators only.' } },
  '/api/v1/governance/violations/{violationId}/acknowledge': { post: { status: 200, reply: governanceHttp.violationReply,
    description: 'B2-D X-W2: acknowledge an open violation (it stays visible, marked acknowledged, until it resolves or reopens). Tenant administrators only.' } },
  '/api/v1/governance/rules': {
    get: { reply: governanceHttp.rulesReply, description: 'B2-D X-W2: the effective governance rule set (presets with tenant overrides applied, plus tenant-defined rules) and its rules version. Tenant administrators only.' },
    post: { status: 201, body: governanceHttp.ruleCreateInput, reply: governanceHttp.rulesReply,
      description: 'B2-D X-W2: define a tenant governance rule in the restricted rule DSL (metric conditions only; no SQL, no scripts). Tenant administrators only.' } },
  '/api/v1/governance/rules/{code}': {
    put: { body: governanceHttp.ruleUpsertInput, reply: governanceHttp.rulesReply,
      description: 'B2-D X-W2: override a preset rule (thresholds, severity, scope, enablement) or update a tenant rule. Tenant administrators only.' },
    delete: { reply: governanceHttp.rulesReply,
      description: 'B2-D X-W2: remove a tenant override (restoring the preset) or delete a tenant rule. Tenant administrators only.' } },
  '/api/v1/governance/exemptions': { post: { status: 201, body: governanceHttp.exemptionCreateInput, reply: governanceHttp.exemptionReply,
    description: 'B2-D X-W2: grant a time-boxed exemption for a rule (optionally for one application). Tenant administrators only.' } },
  '/api/v1/governance/exemptions/{exemptionId}': { delete: { reply: governanceHttp.deletedReply,
    description: 'B2-D X-W2: revoke an exemption. Tenant administrators only.' } },
  '/api/v1/governance/approvals': { post: { status: 201, body: governanceHttp.approvalCreateInput, reply: governanceHttp.approvalReply,
    description: 'B2-D X-W2: record a governance approval for an application custom code. Tenant administrators only.' } },
  '/api/v1/governance/approvals/{approvalId}': { delete: { reply: governanceHttp.deletedReply,
    description: 'B2-D X-W2: revoke a custom-code approval. Tenant administrators only.' } },
  '/api/v1/governance/analysis-runs': { post: { status: 201, reply: governanceHttp.runCreatedReply,
    description: 'B2-D X-W2: queue a manual governance analysis run; the worker executes it under the per-tenant run lock. Tenant administrators only.' } },
  '/api/v1/siem/destinations': {
    get: { reply: siemHttp.destinationsReply,
      description: 'B2-E X-W7: SIEM push destinations (Splunk HEC / Microsoft Sentinel / generic HTTPS JSON). Secrets are write-only: the view reports secretSet, never a value. Tenant administrators only.' },
    post: { status: 201, body: siemHttp.destinationCreateInput, reply: siemHttp.destinationReply,
      description: 'B2-E X-W7: create a SIEM destination. The endpoint passes the structural SSRF gate (HTTPS, no private targets; Sentinel must be a real DCE host). startFrom seeds the per-destination fan-out cursor (now, or epoch for a retention backfill). Tenant administrators only.' } },
  '/api/v1/siem/destinations/{id}': {
    patch: { body: siemHttp.destinationUpdateInput, reply: siemHttp.destinationReply,
      description: 'B2-E X-W7: update a destination (secret: absent keeps, null clears, string replaces). Tenant administrators only.' },
    delete: { reply: siemHttp.deletedReply,
      description: 'B2-E X-W7: delete a destination; its deliveries cascade. Tenant administrators only.' } },
  '/api/v1/siem/destinations/{id}/status': { get: { reply: siemHttp.destinationStatusReply,
    description: 'B2-E X-W7: per-stage delivery counts for one destination. sent / acknowledged / indexed are distinct confirmation layers and are reported distinctly. Tenant administrators only.' } },
  '/api/v1/siem/destinations/{id}/test': { post: { status: 200, reply: siemHttp.destinationTestReply,
    description: 'B2-E X-W7: send one synthetic event through the real adapter (never an audit record, never stored as a delivery). For Splunk with acknowledgment enabled, ackConfirmed reports the live indexer acknowledgment. Tenant administrators only.' } },
  '/api/v1/siem/deliveries': { get: { query: siemHttp.deliveriesQuery, reply: siemHttp.deliveriesReply,
    description: 'B2-E X-W7: the delivery status surface -- durable per-event delivery rows with stage, attempts and last error. Tenant administrators only.' } },
  '/api/v1/siem/deliveries/{id}/replay': { post: { status: 200, reply: siemHttp.replayReply,
    description: 'B2-E X-W7: manually replay a dead, uncertain or permanently failed delivery (the only retry path for uncertain outcomes under the MANUAL_ON_UNCERTAIN policy). Tenant administrators only.' } },
  '/api/v1/siem/pull-tokens': {
    get: { reply: siemHttp.pullTokensReply,
      description: 'B2-E X-W7: SIEM Pull tokens (sba1_); hashes are never read back. Tenant administrators only.' },
    post: { status: 201, body: siemHttp.pullTokenCreateInput, reply: siemHttp.pullTokenCreatedReply,
      description: 'B2-E X-W7: issue an sba1_ Pull token. The token value is returned exactly once; it opens only the Pull stream route. Tenant administrators only.' } },
  '/api/v1/siem/pull-tokens/{id}': { delete: { reply: siemHttp.pullTokenRevokedReply,
    description: 'B2-E X-W7: revoke a Pull token (effective immediately). Tenant administrators only.' } },
  '/api/v1/siem/audit-events': { get: { query: siemHttp.pullQuery, reply: siemHttp.pullEventsReply,
    description: 'B2-E X-W7: the read-only incremental Pull stream of the unified audit event model, (occurred_at, event_id) keyset order with an opaque cursor. Delivery is at-least-once; siem.* events are excluded. Authenticated ONLY by an sba1_ Pull token (closed route mapping in the session guard); sessions and API tokens are refused.' } },
  '/tenant/branding': { get: { reply: brandingHttp.view,
    description: 'B2-C X-S4: the tenant branding view (asset metadata, logo link target, upload limits). Tenant administrators only.' } },
  '/tenant/branding/logo': {
    put: { binaryBody: true, reply: brandingHttp.asset,
      description: 'B2-C X-S4: upload or replace the tenant logo. The body is the raw image (PNG, JPEG or WebP, sent as its image media type or application/octet-stream); the real format is sniffed from the content and SVG is always rejected.' },
    delete: { reply: brandingHttp.removed, description: 'B2-C X-S4: remove the tenant logo.' } },
  '/tenant/branding/background': {
    put: { binaryBody: true, reply: brandingHttp.asset,
      description: 'B2-C X-S4: upload or replace the login background image (same sniffing rules as the logo).' },
    delete: { reply: brandingHttp.removed, description: 'B2-C X-S4: remove the login background image.' } },
  '/tenant/branding/link': { put: { body: brandingHttp.linkInput, reply: brandingHttp.link,
    description: 'B2-C X-S4: set or clear (null) the logo link target; https URLs without credentials only.' } },
  '/tenant/mail-settings': { get: { reply: tenantHttp.mailSettingsReply,
    description: 'B2-C X-M1-P: platform mail status (Relay mode, sender, relay authorization state; never credentials). X-M1-S: also the tenant effective sending mode and its own SMTP settings view (never the password). Tenant administrators only (B2C-P3-5).' } },
  '/tenant/mail-settings/smtp': { put: { body: tenantHttp.mailSmtpInput, reply: tenantHttp.mailSmtpReply,
    description: 'X-M1-S: save the tenant sending mode and its own SMTP settings (sender address, host, port + encryption, auth toggle, account name, password). The password is stored only as credential-channel ciphertext and is never returned; omitting it keeps the stored password. Tenant administrators only.' } },
  '/tenant/mail-settings/test': { post: { status: 200, body: tenantHttp.mailTestInput, reply: tenantHttp.mailTestReply,
    description: 'X-M1-S: send a test mail with the submitted (not necessarily saved) SMTP settings. A failed attempt is recorded in the tenant send failure history. Tenant administrators only.' } },
  '/tenant/mail-failures': { get: { reply: tenantHttp.mailFailuresReply,
    description: 'B2-C X-M1-P: the send failure history -- the last 10 failed attempts within the last month (recipient, time, server, error).' } },
  '/tenant/ai/settings': { get: { reply: aiHttp.settingsReply,
      description: 'BATCH3-A X-AI6: AI management plane -- master switch (default off), channel preference, BYOK cap, platform channel status (trial grade, configured providers, monthly cap), per-feature settings and BYOK keys (keySet only, never the secret). Tenant administrators only.' },
    put: { body: aiHttp.settingsInput, reply: aiHttp.settingsReply,
      description: 'BATCH3-A X-AI6: update the master switch, channel preference and the tenant BYOK monthly cap (null clears it). Tenant administrators only.' } },
  '/tenant/ai/features/{featureId}': { put: { body: aiHttp.featureInput, reply: aiHttp.featureReply,
      description: 'BATCH3-A X-AI6: per-feature switch, user/group restriction, app scope, BYOK key assignment and model override. Tenant administrators only.' } },
  '/tenant/ai/keys': { post: { status: 201, body: aiHttp.keyCreateInput, reply: aiHttp.keyReply,
      description: 'BATCH3-A: register a BYOK provider key. The secret is stored only as gcm1 credential ciphertext and is never returned (keySet only). Tenant administrators only.' } },
  '/tenant/ai/keys/{keyId}': { delete: { reply: aiHttp.deletedReply,
      description: 'BATCH3-A: delete a BYOK key; features referencing it fall back to no key. Tenant administrators only.' } },
  '/tenant/ai/usage': { get: { query: aiHttp.usageQuery, reply: aiHttp.usageReply,
      description: 'BATCH3-A U3-06 metering surface: calls + tokens in tenant x feature x user dimensions (detail 90 days, daily aggregates 13 months). No billing data exists. Tenant administrators only.' } },
  '/tenant/ai/invoke': { post: { status: 200, body: aiHttp.invokeInput, reply: aiHttp.invokeReply,
      description: 'BATCH3-A U3-01 AI gateway: feature-gated dual-channel call (BYOK first by default, platform trial channel as configured alternative; per-feature degradation, failures surface their category). Every call is metered and audited with metadata only -- prompts and replies are never logged.' } },
  '/tenant/ai/proposals': { post: { status: 201, body: aiHttp.proposalCreateInput, reply: aiHttp.proposalReply,
      description: 'BATCH3-A U3-02 proposal framework intake (app-structure for C7, process-config for X-AI4): items are add / modify / unchanged with rationale and source references. Requires the source feature to be enabled for the caller.' },
    get: { reply: aiHttp.proposalsReply,
      description: 'BATCH3-A U3-02: proposals visible to the caller (own proposals; administrators see the tenant list).' } },
  '/tenant/ai/proposals/{id}': { get: { reply: aiHttp.proposalReply,
      description: 'BATCH3-A U3-02: one proposal with its item states.' } },
  '/tenant/ai/proposals/{id}/decide': { post: { status: 200, body: aiHttp.proposalDecideInput, reply: aiHttp.proposalReply,
      description: 'BATCH3-A U3-02: adopt items and land them as DRAFTS only (schema draft fields / workflow draft save); unchanged items can never be adopted; publishing is never part of a decision.' } },
  '/tenant/ai/proposals/{id}/discard': { post: { status: 200, reply: aiHttp.proposalReply,
      description: 'BATCH3-A U3-02: discard a proposal.' } },
  '/tenant/ai/features/app-creation/propose': { post: { status: 201, body: aiFeaturesHttp.proposeStructureInput, reply: aiFeaturesHttp.proposalEnvelope,
      description: 'BATCH3-B C7: incremental app-structure proposal. The model may only add/modify fields by code; the server appends unchanged items for every untouched field, so existing fields can never be dropped or silently rewritten by generation.' } },
  '/tenant/ai/features/app-review/run': { post: { status: 201, body: aiFeaturesHttp.reviewRunInput, reply: aiFeaturesHttp.reviewRunReply,
      description: 'BATCH3-B X-AI5: settings review. X-W2 rule-engine conclusions are quoted as authoritative items; AI assertion items are kept only when their citation verifies against the server-built fact sheet (false assertions in output: zero by construction).' } },
  '/tenant/ai/features/app-review/runs': { get: { query: aiFeaturesHttp.appScopedQuery, reply: aiFeaturesHttp.reviewRunsReply,
      description: 'BATCH3-B X-AI5: recent review runs for one app (app managers).' } },
  '/tenant/ai/features/record-search/ask': { post: { status: 200, body: aiFeaturesHttp.recordSearchInput, reply: aiFeaturesHttp.recordSearchReply,
      description: 'BATCH3-B X-AI1 (U3-03): record Q&A over the in-process global search service. Candidates are re-verified by direct authorized reads before entering the model context; citations are server markers validated against the context set. No candidates -> explicit no-evidence answer without a model call.' } },
  '/tenant/ai/features/record-analysis/analyze': { post: { status: 201, body: aiFeaturesHttp.analysisInput, reply: aiFeaturesHttp.analysisRunReply,
      description: 'BATCH3-B X-AI2 (U3-04): next-action analysis. All numbers are computed server-side through the aggregation engine over authorized records only; sample < 2 returns an explicit insufficiency result. Actions are proposals only.' } },
  '/tenant/ai/features/record-analysis/runs': { get: { query: aiFeaturesHttp.appScopedQuery, reply: aiFeaturesHttp.analysisRunsReply,
      description: 'BATCH3-B X-AI2: recent analysis runs for one app (own runs; administrators see all).' } },
  '/tenant/ai/features/record-analysis/runs/{runId}/actions/{actionId}/draft': { post: { status: 200, body: aiFeaturesHttp.analysisDraftInput, reply: aiFeaturesHttp.analysisDraftReply,
      description: 'BATCH3-B X-AI2 (U3-04): convert one proposed action into an X1 automation rule DRAFT (always disabled, draft version). The AI has no path to enable a rule; enabling is a separate human action in the automation UI.' } },
  '/tenant/ai/features/thread-summary/summarize': { post: { status: 201, body: aiFeaturesHttp.threadSummaryInput, reply: aiFeaturesHttp.threadSummaryReply,
      description: 'BATCH3-B X-AI3: thread summary over ALL posts (attachment content never enters the context; names only). Long threads are chunk-summarized then merged. Regeneration supersedes the previous summary row.' } },
  '/tenant/ai/features/thread-summary': { get: { query: aiFeaturesHttp.threadSummaryInput, reply: aiFeaturesHttp.threadSummaryReply,
      description: 'BATCH3-B X-AI3: the current summary plus a stale flag computed from the live topic fingerprint; a stale summary is reported, never silently overwritten.' } },
  '/tenant/ai/features/process-settings/propose': { post: { status: 201, body: aiFeaturesHttp.processProposeInput, reply: aiFeaturesHttp.processProposeReply,
      description: 'BATCH3-B X-AI4: incremental process-setting proposal on the shared framework. Missing assignee sources or model-flagged uncertainties return 422 with a clarification list and create NO proposal — the model may not fill gaps.' } },
  '/tenant/ai/features/process-settings/proposals/{proposalId}/prepare-decision': { post: { status: 200, body: aiFeaturesHttp.prepareDecisionInput, reply: aiFeaturesHttp.proposalEnvelope,
      description: 'BATCH3-B X-AI4: rewrite the proposal graph item from ONLY the add items the user checked, so the framework decision lands exactly the adopted subset as a workflow draft.' } },
  '/tenant/ai/features/app-finder/find': { post: { status: 200, body: aiFeaturesHttp.finderInput, reply: aiFeaturesHttp.finderReply,
      description: 'BATCH3-B N1-12 (K-4: independent from X-AI1): app discovery over the same global-search foundation. Candidates are only apps the caller may view — unauthorized apps never enter the count, prompt or result. Returns app metadata only, never record content.' } },
  '/public-branding/{tenantId}': { get: { reply: brandingHttp.publicView,
    description: 'B2-C X-S4: public (pre-login) branding for one tenant: display name, logo link target and asset URLs.' } },
  '/public-branding/{tenantId}/logo': { get: { download: ['image/png', 'image/jpeg', 'image/webp'],
    description: 'B2-C X-S4: the tenant logo image bytes (public, pre-login).' } },
  '/public-branding/{tenantId}/background': { get: { download: ['image/png', 'image/jpeg', 'image/webp'],
    description: 'B2-C X-S4: the tenant login background image bytes (public, pre-login).' } },
  '/auth/sample': { get: { reply: z.object({ enabled: flag, siteKey: text.optional() }),
    description: 'Public discovery for the optional public sample site: whether it is enabled and its public Turnstile site key.' } },
  '/auth/sample-session': { post: { status: 200, body: sampleHttp.sampleSessionInput,
    reply: z.object({ accessToken: text, expiresIn: integer }),
    description: 'Exchanges a passing Cloudflare Turnstile token for a one-hour session of the designated sample guest. The guest can only write structured field values; free-text writes, deletes, uploads and comments are refused.' } },
  '/auth/totp': { get: { reply: z.object({ enabled: flag }) } },
  '/auth/saml/{tenantId}/metadata': { get: { download: ['application/samlmetadata+xml'],
    description: 'SAML 2.0 SP metadata (Entity ID, ACS URL, NameID format) for the tenant. URLs derive from the tenant public base URL (or the platform SUZUBASE_PUBLIC_BASE_URL), never from the request Host.' } },
  '/auth/saml/{tenantId}/login': { get: { reply: samlHttp.location,
    description: 'SP-initiated sign-in: redirects (302) to the IdP SSO URL with a SAML AuthnRequest (HTTP-Redirect binding) and a server-bound RelayState.' } },
  '/auth/saml/{tenantId}/acs': { post: { status: 200, formBody: samlHttp.acsInput, reply: samlHttp.location,
    description: 'Assertion consumer service (HTTP-POST binding). Validates the response with @node-saml/node-saml (signature, Issuer, Audience, InResponseTo one-time, time window) plus Destination and Recipient, maps the NameID to an existing member, and redirects (303) to the web app with a one-time handoff code (#saml-handoff=) or a generic failure marker (#saml-error=). Never returns a session.' } },
  '/auth/saml/exchange': { post: { status: 200, body: samlHttp.exchangeInput, reply: samlHttp.exchangeReply,
    description: 'Exchanges the one-time SAML handoff code for a session. TOTP-protected administrators receive secondFactorRequired first and must resubmit with the local TOTP factor.' } },
  '/auth/saml/{tenantId}/logout': { get: { reply: samlHttp.location,
    description: 'Controlled redirect (303) after local sign-out to the tenant post-logout URL. Not SAML Single Logout.' } },
  '/auth/totp/enrollment': { post: { body: authHttp.enrollTotpInput, reply: z.object({ secret: text, expiresIn: integer }) } },
  '/auth/totp/enable': { post: { body: authHttp.changeTotpInput, reply: z.object({ enabled: z.literal(true), recoveryCodes: z.array(text).length(10) }),
    description: 'Enables two-factor authentication and revokes previous sessions. Store the one-time recovery codes before leaving this screen.' } },
  '/auth/totp/disable': { post: { body: authHttp.changeTotpInput, reply: z.object({ enabled: z.literal(false) }) } },
  '/apps': {
    get: { query: z.object({ bin: appHttp.binQuery }), reply: z.array(appSummary) },
    post: { body: appHttp.createAppInput, reply: app, conflict: errorSchema },
  },
  '/apps/designer': {
    get: { reply: z.array(z.object({ id: text, name: z.object({ ja: text, zh: text }),
      description: z.object({ ja: text, zh: text }), icon: text })) },
    post: { body: designerCreateInput, reply: app, conflict: errorSchema },
  },
  [applications]: { get: { reply: publishedApp }, delete: { reply: app, conflict: errorSchema } },
  [applications + '/settings']: { get: { reply: app }, patch: { body: appHttp.settingsInput, reply: app, conflict: errorSchema } },
  [applications + '/referenced-by']: { get: { reply: referencedBy } },
  '/app-creation/preview': { post: { body: appCreationHttp.sourceInput, reply: creationPreview } },
  '/app-creation': { post: { body: appCreationHttp.createInput, reply: creationResult, conflict: errorSchema } },
  '/space-templates': {
    post: { body: spaceTemplatesHttp.createInput, reply: spaceTemplateCreateResult },
    get: { reply: z.array(spaceTemplateSummary) },
  },
  '/space-templates/{id}': {
    get: { reply: spaceTemplateSummary },
    patch: { body: spaceTemplatesHttp.renameInput, reply: spaceTemplateSummary },
    delete: { reply: z.object({ deleted: flag }) },
  },
  '/space-templates/{id}/create-space': {
    post: { body: spaceTemplatesHttp.createSpaceInput, reply: spaceTemplateBuildResult, conflict: errorSchema },
  },
  [applications + '/lifecycle']: { post: { body: appHttp.lifecycleInput, reply: app, conflict: errorSchema } },
  [applications + '/copy']: { post: { body: appHttp.appInput, reply: app, conflict: errorSchema } },
  [applications + '/selector-options']: { get: { reply: selectors } },
  [applications + '/favorite']: {
    put: { reply: z.object({ isFavorite: flag }) },
    delete: { reply: z.object({ isFavorite: flag }) },
  },
  [applications + '/fields']: { post: { body: appHttp.fieldInput, reply: field.extend({ tenantId: id, appId: id, introducedIn: integer }), conflict: errorSchema } },
  [applications + '/draft']: { get: { reply: draft } },
  [applications + '/draft/fields/{fieldId}']: {
    patch: { body: appHttp.fieldPatch, reply: field, conflict: errorSchema },
    delete: { reply: z.object({ fieldId: id, deleted: z.literal(true) }) },
  },
  [applications + '/draft/layout']: { put: { body: appHttp.formLayoutInput, reply: z.object({ version: integer, formLayout: appHttp.formLayoutInput }) } },
  [applications + '/draft/composite']: { post: {
    status: 200, body: appHttp.draftCompositeInput, conflict: errorSchema,
    reply: z.object({
      version: integer.nullable(), revision: integer, layoutRevision: integer,
      field: field.optional(), formLayout: appHttp.formLayoutInput.optional(), views: versionedViews.optional(),
    }),
    description: 'Designer composite save (NB-G01): field create or field PATCH, layout and default list view columns in ONE server transaction. Every part runs the same checks as its single-item endpoint; any failing part (400/404/409) rolls back every part, so the draft is unchanged. x-draft-base-revision guards the fields channel, x-draft-layout-base-revision the layout channel.',
  } },
  [applications + '/rollback-display']: { post: { body: appHttp.rollbackDisplayInput, reply: app, conflict: errorSchema } },
  [applications + '/rollback-display/preflight']: { get: { reply: z.object({
    targetVersion: integer, currentVersion: integer,
    classification: z.enum(['proven-complete', 'legacy-unverifiable']),
    requiresDispositions: flag,
    components: z.array(z.object({
      component: z.enum(['formLayout', 'viewConfiguration', 'chartConfiguration', 'categoryConfiguration', 'notificationRules']),
      targetEmpty: flag, currentEmpty: flag,
      // M-04: per-component classification + blocked marker so the client
      // can bind its confirmation (expectedCurrentVersion /
      // expectedTargetVersion / per-entry sourceVersion) to exactly what
      // preflight resolved.
      classification: z.enum(['proven-complete', 'legacy-unverifiable']),
      blocked: flag,
      disposition: z.enum(['from-target', 'blocked']),
    })),
  }), conflict: errorSchema } },
  [views]: { post: { body: appHttp.viewInput, reply: versionedViews } },
  [views + '/default']: { put: { body: appHttp.defaultViewInput, reply: versionedViews } },
  [views + '/{viewId}']: { put: { body: appHttp.viewInput, reply: versionedViews }, delete: { reply: versionedViews } },
  '/apps/templates': { get: { reply: z.array(templateInfo) } },
  '/announcements': {
    get: { reply: z.array(announcement) },
    post: { body: portalHttp.announcementInput, reply: announcement, description: 'Tenant administrators only.' },
  },
  '/announcements/{id}': {
    patch: { body: portalHttp.announcementPatch, reply: announcement, description: 'Tenant administrators only.' },
    delete: { reply: result('deleted'), description: 'Tenant administrators only.' },
  },
  '/work-inbox': { get: { reply: workInbox } },
  '/portal-display-targets': {
    get: { reply: displayTargetsOverview, description: 'BATCH3-C X-W1: portal display targets overview (tenant administrators only). An item with an empty target list is visible to everyone.' },
    put: { body: portalHttp.displayTargetInput, reply: displayTargetsReply, description: 'Tenant administrators only. Replaces the audience of one portal item; audited as portal.display_target.update.' },
  },
  '/portal-display-targets/item': {
    get: { query: portalHttp.displayTargetQuery, reply: displayTargetsReply, description: 'Tenant administrators only.' },
  },
  '/tenant/performance': { get: { query: performanceHttp.query, reply: performanceHttp.reply,
    description: 'BATCH3-C X-W3: tenant performance surface (tenant administrators only) over the X-W8 metering store extended with response durations: minute buckets retained 7 days, hourly aggregates 90 days, split by the rollup watermark. loadIndex is the official parallel-processing equivalent (total response seconds per window second).' } },
  '/platform/performance/host': { get: { reply: z.looseObject({ sampledAt: timestamp, cpuPercent: z.number().nullable(), memoryUsedPercent: z.number().nullable(), loadAverage: z.array(z.number()).nullable() }),
    description: 'Platform operations only: guarded by the SUZUBASE_PLATFORM_OPS_TOKEN environment token; answers 404 when the token is not configured or does not match. Host CPU / memory never appear on tenant surfaces.' } },
  '/tenant/feature-gates': { get: { reply: featureGateHttp.listReply,
    description: 'N4 N1-17: tenant feature gates (tenant administrators only): every registered feature with its factory state, the tenant override and the effective state.' } },
  '/tenant/feature-gates/availability': { get: { reply: featureGateHttp.availabilityReply,
    description: 'N4 N1-17: member-facing feature availability: effective state and whether the caller may use the feature (preview is administrator-only).' } },
  '/tenant/feature-gates/{featureId}': { put: { body: featureGateHttp.stateInput, reply: featureGateHttp.gateView,
    description: 'N4 N1-17: tenant administrators only. Sets a tenant state override; state null clears the override and restores the factory state. Audited as feature-gate.state.update; never touches the feature data itself.' } },
  '/tenant/external-connections': {
    get: { reply: externalAppsHttp.connectionListReply, description: 'X-W5: external connection definitions (tenant administrators only, feature-gated). Credentials are never returned; credentialSet only.' },
    post: { body: externalAppsHttp.connectionCreateInput, reply: externalAppsHttp.connectionView, description: 'X-W5: create a connection definition. The W2 caveat must be acknowledged. Private-network access is relational-DB only (U-11).' },
  },
  '/tenant/external-connections/{connectionId}': {
    put: { body: externalAppsHttp.connectionUpdateInput, reply: externalAppsHttp.connectionView, description: 'X-W5: update a connection definition; credential null clears the stored credential.' },
    delete: { reply: z.object({ deleted: z.boolean() }), description: 'X-W5: delete a connection definition and its credential. Refused while external applications use it.' },
  },
  '/tenant/external-connections/{connectionId}/test': {
    post: { body: z.object({}), reply: externalAppsHttp.connectionTestReply, status: 200, description: 'X-W5: connection test through the same network gate as live calls. Database connections also probe for DDL privileges (warning only, spec 5.3).' },
  },
  '/tenant/connector-connections': {
    get: { reply: connectorHttp.connectionListReply, description: 'J5: connector connections (tenant administrators only, feature-gated j5-connectors). Credentials are never returned; credentialSet only.' },
    post: { body: connectorHttp.connectionInput, reply: connectorHttp.connectionReply, description: 'J5: register a Teams, Outlook, OneDrive or SharePoint connector connection; it starts pending authorization.' },
  },
  '/tenant/connector-connections/usage': {
    get: { reply: connectorHttp.usageReply, description: 'J5: current-month connector step usage against the operator-configured tenant cap.' },
  },
  '/tenant/connector-connections/{id}': {
    put: { body: connectorHttp.connectionUpdateInput, reply: connectorHttp.connectionReply, description: 'J5: update a connector connection.' },
    delete: { reply: z.object({ deleted: z.boolean() }), description: 'J5: delete a connector connection and its stored credentials.' },
  },
  '/tenant/connector-connections/{id}/authorize-start': {
    post: { body: z.object({}), reply: connectorHttp.authorizeStartReply, description: 'J5: begin delegated Entra authorization (authorization code + PKCE, state-checked); returns the authorize URL.' },
  },
  '/tenant/connector-connections/{id}/authorize-complete': {
    post: { body: connectorHttp.authorizeCompleteInput, reply: connectorHttp.connectionReply, description: 'J5: complete delegated authorization from the identity-provider redirect parameters. A missing organization admin consent answers 422 with category consent_required and an admin-consent URL.' },
  },
  '/tenant/connector-connections/{id}/revoke': {
    post: { body: z.object({}), reply: connectorHttp.connectionReply, description: 'J5: revoke a connection: stored credentials are erased and the status becomes revoked.' },
  },
  '/tenant/connector-connections/{id}/teams': {
    get: { reply: connectorHttp.teamsReply, description: 'J5: teams visible to the authorized account; enumeration never leaves the authorized identity.' },
  },
  '/tenant/connector-connections/{id}/teams/{teamId}/channels': {
    get: { reply: connectorHttp.channelsReply, description: 'J5: channels of one team visible to the authorized account.' },
  },
  '/tenant/connector-connections/{id}/calendars': {
    get: { reply: connectorHttp.calendarsReply, description: 'J5: calendars visible to the authorized account.' },
  },
  '/tenant/connector-connections/{id}/drives': {
    get: { reply: connectorHttp.drivesReply, description: 'J5-3: drives visible to the authorized OneDrive account; enumeration never leaves the authorized identity.' },
  },
  '/tenant/connector-connections/{id}/sites': {
    get: { reply: connectorHttp.sitesReply, description: 'J5-4: SharePoint sites visible to the authorized account; the provider search only returns sites the account can access, so enumeration never leaves the authorized identity and never leaks the existence of sites outside it.' },
  },
  '/tenant/connector-connections/{id}/sites/{siteId}/drives': {
    get: { reply: connectorHttp.drivesReply, description: 'J5-4: document libraries (drives) of one visible SharePoint site.' },
  },
  '/tenant/connector-connections/{id}/sites/{siteId}/lists': {
    get: { reply: connectorHttp.listsReply, description: 'J5-4: lists of one visible SharePoint site.' },
  },
  '/tenant/connector-connections/{id}/workbook-items/{itemId}/tables': {
    get: { reply: connectorHttp.tablesReply, description: 'J5-5: tables of the workbook item visible to the authorized Excel account; enumeration never leaves the authorized identity.' },
  },
  '/tenant/connector-connections/{id}/workbook-items/{itemId}/worksheets': {
    get: { reply: connectorHttp.worksheetsReply, description: 'J5-5: worksheets of the workbook item visible to the authorized Excel account.' },
  },
  '/tenant/external-apps': {
    get: { reply: externalAppsHttp.externalAppListReply, description: 'X-W5: external application definitions (tenant administrators only, feature-gated).' },
    post: { body: externalAppsHttp.externalAppCreateInput, reply: externalAppsHttp.externalAppView, description: 'X-W5: define an external application over a connection. The app starts unverified; records stay unavailable until verification passes (spec 3.5).' },
  },
  '/tenant/external-apps/{appId}': {
    get: { reply: externalAppsHttp.externalAppView, description: 'X-W5: one external application definition.' },
    put: { body: externalAppsHttp.externalAppUpdateInput, reply: externalAppsHttp.externalAppView, description: 'X-W5: update a definition. Definition changes reset verification and are audited with the changed keys.' },
    delete: { reply: z.object({ deleted: z.boolean() }), description: 'X-W5: delete the definition only; external data is never touched (spec 2-5).' },
  },
  '/tenant/external-apps/{appId}/verify': {
    post: { body: z.object({}), reply: externalAppsHttp.verifyReply, status: 200, description: 'X-W5: definition-time verification: sample the external entity, check primary-key presence and uniqueness and mapped-field presence (spec 3.5).' },
  },
  '/tenant/external-apps/{appId}/records': {
    get: { reply: externalAppsHttp.externalRecordListReply, description: 'X-W5: live external record list. Fetched from the external system on every call; nothing is copied into SuzuBase (spec 0-4). Failures are returned as failure states, never as an empty list.' },
    post: { body: externalAppsHttp.recordCreateInput, reply: externalAppsHttp.externalRecordReply, description: 'X-W5: synchronous write-through create. Success is reported only after the external system accepts the write.' },
  },
  '/tenant/external-apps/{appId}/records/batch': {
    post: { body: externalAppsHttp.recordBatchInput, reply: externalAppsHttp.batchReply, description: 'X-W5: bulk save with per-row results (F12). No cross-row rollback is promised.' },
  },
  '/tenant/external-apps/{appId}/records/{key}': {
    get: { reply: externalAppsHttp.externalRecordReply, description: 'X-W5: live external record detail, fetched on every call.' },
    put: { body: externalAppsHttp.recordUpdateInput, reply: externalAppsHttp.externalRecordReply, description: 'X-W5: synchronous write-through update of the provided mapped fields only; unmapped external fields are never overwritten.' },
    delete: { reply: z.object({ deleted: z.boolean() }), description: 'X-W5: write-through delete; complete only on the external success response.' },
  },
  '/search/global': { get: { query: searchHttp.globalQuery, reply: searchHttp.globalReply, description: 'Session or an sbg1_ search token (B2-G N2-F1). Token callers are re-authorized per request against the issuing member current ACL; N1-20 index-excluded apps never appear.' } },
  '/search/admin/status': { get: { reply: searchHttp.statusReply, description: 'Tenant administrators only.' } },
  '/search/admin/reprojection-tasks': { get: { reply: searchHttp.reprojectionTasksReply, description: 'Tenant administrators only. Recent search reprojection tasks (O4): a task is DONE only after its reprojection has actually been applied by the indexer.' } },
  '/search/admin/rebuild': { post: { body: z.object({}), reply: searchHttp.rebuildReply, status: 200, conflict: errorSchema, description: 'Tenant administrators only. A build already in progress is a 409.' } },
  '/search/admin/sync': { post: { body: z.object({}), reply: searchHttp.syncReply, status: 200, description: 'Tenant administrators only.' } },
  '/search/admin/tokens': {
    get: { reply: searchTokenHttp.listReply, description: 'Tenant administrators only. B2-G N2-F1 (plan C): tenant global-search tokens (sbg1_).' },
    post: { body: searchTokenHttp.createInput, reply: searchTokenHttp.issueReply, description: 'Tenant administrators only. Issues an sbg1_ search token; the secret is returned exactly once. Issue is written to the tenant audit log (search_token.issued).' },
  },
  '/search/admin/tokens/{id}': { delete: { reply: searchTokenHttp.revokeReply, description: 'Tenant administrators only. Revokes an sbg1_ search token (search_token.revoked).' } },
  '/portals': {
    get: { query: portalHttp.portalListQuery, reply: z.array(portalSummary), description: 'Tenant administrators only.' },
    post: { body: portalHttp.createPortalInput, reply: portalSummary, description: 'Tenant administrators only.' },
  },
  '/portals/home': { get: { reply: portalViewReply } },
  '/portals/{id}/view': { get: { reply: portalViewReply } },
  '/portals/{id}/draft': {
    get: { reply: portalDraftReply, description: 'Tenant administrators only.' },
    put: { body: portalHttp.draftSaveInput, reply: z.looseObject({ version: integer, revision: integer }), conflict: errorSchema, description: 'Tenant administrators only. Optimistic lock: a stale baseVersion or baseRevision is a 409.' },
    delete: { reply: z.looseObject({ discarded: z.literal(true) }), description: 'Tenant administrators only. Discards the current draft (the rebase path after a rollback or another publish moved the baseline).' },
  },
  '/portals/{id}/publish': { post: { reply: z.looseObject({ published: integer }), conflict: errorSchema, description: 'Tenant administrators only. A draft whose published baseline moved fails with 409 (rebase required); a draft referencing missing or inaccessible targets fails with 422 and per-widget problems.' } },
  '/portals/{id}/versions': { get: { reply: z.array(z.looseObject({ version: integer, status: text, sourceVersion: integer.nullable(), revision: integer, createdBy: id, createdAt: timestamp, publishedAt: timestamp.nullable() })), description: 'Tenant administrators only.' } },
  '/portals/{id}/rollback': { post: { body: portalHttp.rollbackInput, reply: z.looseObject({ published: integer, rolledBackFrom: integer }), description: 'Tenant administrators only. The superseded source version is copied into a new published version (contract III M-03); pointers are never moved backwards.' } },
  '/portals/{id}': {
    patch: { body: portalHttp.renamePortalInput, reply: portalSummary, description: 'Tenant administrators only.' },
    delete: { reply: z.looseObject({ archived: z.literal(true) }), description: 'Tenant administrators only. The home portal cannot be archived.' },
  },
  '/portals/{id}/widgets/{instanceId}/data': { post: { body: portalHttp.widgetDataInput, reply: widgetOutcomeReply, description: 'Data is resolved through the same authorization path as the target application; an inaccessible widget answers 404.' } },
  '/spaces/{spaceId}/topic-embeds/data': { post: { body: portalHttp.topicEmbedDataInput, reply: widgetOutcomeReply, description: 'Resolves a topic post embed for the current reader; inaccessible targets answer a placeholder state, never data.' } },
  '/spaces': {
    get: { reply: z.array(z.looseObject({ id, name: text, visibility: text, myRole: z.string().nullable() })) },
    post: { body: spacesHttp.createSpaceInput, reply: z.looseObject({ id, name: text, defaultTopicId: id }), conflict: errorSchema },
  },
  '/spaces/directory': { get: { reply: z.looseObject({ users: z.array(z.looseObject({})), organizations: z.array(z.looseObject({})), groups: z.array(z.looseObject({})) }) } },
  '/spaces/{spaceId}/guests/access': { patch: { body: guestHttp.accessInput, reply: z.object({ spaceId: id, guestAccess: flag }),
    description: 'R7 sub-gate B: enable or disable guest access for one space (space admin or tenant admin). Disabling rejects pending invitations at acceptance and blocks every guest path into the space.' } },
  '/spaces/{spaceId}/guests/invitations': { post: { body: guestHttp.inviteInput, conflict: errorSchema,
    reply: z.object({ invitationId: id, token: text, expiresAt: timestamp }),
    description: 'Issues a guest invitation (single active pending invitation per space and email, 7-day expiry, token shown once). Member and system addresses are refused.' } },
  '/spaces/{spaceId}/guests': { get: { reply: z.object({
      guestAccess: flag,
      memberships: z.array(z.object({ userId: id, email: text, displayName: text.nullable(), status: text, invitedBy: id, createdAt: timestamp, updatedAt: timestamp })),
      invitations: z.array(z.object({ id, email: text, expiresAt: timestamp, createdAt: timestamp, invitedBy: id })),
    }), description: 'Guest access state, guest memberships and pending invitations for one space (space admin or tenant admin).' } },
  '/spaces/{spaceId}/guests/{userId}': { delete: { reply: z.object({ revoked: z.literal(true) }),
    description: 'Revokes one guest membership; the guest sessions are invalidated tenant-wide at once.' } },
  '/spaces/{spaceId}/guests/leave': { post: { reply: z.object({ left: z.literal(true) }),
    description: 'The calling guest leaves the space; their sessions are invalidated at once.' } },
  '/guest-invitations/accept': { post: { body: guestHttp.acceptInput,
    reply: z.object({ tenantId: id, spaceId: id, userId: id, email: text }),
    description: 'Public invitation acceptance: creates the guest account, or reuses the existing guest account after password proof. All acceptance conditions are re-checked at acceptance time.' } },
  '/spaces/{id}': {
    get: { reply: z.looseObject({ space: z.looseObject({ id, name: text }), access: z.looseObject({ canEnter: flag }) }) },
    patch: { body: spacesHttp.patchSpaceInput, reply: z.looseObject({ id, name: text }), conflict: errorSchema },
    delete: { reply: z.looseObject({ id, status: text }) },
  },
  '/spaces/{id}/cover': {
    get: { download: ['application/octet-stream'] },
    post: { body: spacesHttp.coverInput, reply: z.looseObject({ coverRef: text, bytes: integer }) },
  },
  '/spaces/{id}/apps/order': { patch: { body: spacesHttp.appOrderInput, reply: z.looseObject({ spaceId: id, ordered: integer }),
    description: 'CORE-B9 item 3: persist the space app order (apps.sort_order = list position). Space metadata managers only; every id must be a live app of the space.' } },
  '/spaces/{id}/members': { post: { body: spacesHttp.memberInput, reply: z.looseObject({ subjectKind: text, subjectId: id, role: text }), conflict: errorSchema } },
  '/spaces/{id}/members/{kind}/{subjectId}': { delete: { reply: result('removed') } },
  '/spaces/{id}/join': { post: { reply: z.looseObject({ joined: flag }) } },
  '/spaces/{id}/leave': { post: { reply: z.looseObject({ left: flag }), conflict: errorSchema } },
  '/spaces/{id}/elevate': {
    post: { reply: z.looseObject({ elevated: flag }) },
    delete: { reply: z.looseObject({ revoked: flag }) },
  },
  '/spaces/{id}/restore': { post: { reply: z.looseObject({ id, status: text }) } },
  '/spaces/{id}/purge': { post: { reply: result('purged'), conflict: errorSchema } },
  '/spaces/{id}/topics': { post: { body: spacesHttp.topicInput, reply: z.looseObject({ id, title: text }), conflict: errorSchema } },
  '/spaces/{id}/topics/{topicId}': { delete: { reply: result('archived') } },
  '/spaces/{id}/topics/{topicId}/posts': {
    get: { reply: z.array(z.looseObject({ id, body: text, authorId: id })) },
    post: { body: spacesHttp.postInput, reply: z.looseObject({ id, body: text, authorId: id }), conflict: errorSchema },
  },
  '/spaces/{id}/topics/{topicId}/posts/{postId}': {
    patch: { body: spacesHttp.postPatch, reply: z.looseObject({ id, body: text }), conflict: errorSchema },
    delete: { reply: result('deleted') },
  },
  '/spaces/{id}/topics/{topicId}/posts/{postId}/reactions': { post: { body: spacesHttp.reactionInput, reply: z.looseObject({ reacted: flag }) } },
  '/spaces/{id}/topics/{topicId}/files': { post: { query: spaceFileHttp.uploadInput, binaryBody: true, reply: z.looseObject({ id, state: text, name: text }) } },
  '/spaces/{id}/topics/{topicId}/posts/{postId}/files/{fileId}': { get: { download: ['application/octet-stream'] } },
  '/spaces/{id}/file-cleanup-tasks': { get: { reply: z.looseObject({ tasks: z.array(z.looseObject({ id, fileId: id, state: text, attempts: integer })) }),
    description: 'SPA-CODE-01: tenant-admin view of space-purge storage cleanup tasks, including parked FAILED tasks.' } },
  '/spaces/{id}/file-cleanup-tasks/{taskId}/retry': { post: { reply: z.looseObject({ id, state: text, attempts: integer }), conflict: errorSchema,
    description: 'SPA-CODE-01: requeue a FAILED cleanup task (tenant admin). The worker still completes it only after exists() proves the object is gone.' } },
  '/spaces/{id}/topics/{topicId}/notify': { post: { body: spacesHttp.notifyInput, reply: z.looseObject({ notified: integer }) } },
  '/admin/deleted-spaces': { get: { reply: z.array(z.looseObject({ id, name: text, restorable: flag })) } },
  [applications + '/move-space/precheck']: { post: { body: spacesHttp.movePrecheckInput, reply: z.looseObject({ appId: id, aclImpact: z.looseObject({ boundaryGaining: integer, boundaryLosing: integer }) }), conflict: errorSchema } },
  [applications + '/move-space']: { post: { body: spacesHttp.moveInput, reply: z.looseObject({ appId: id, replayed: flag }), conflict: errorSchema } },
  [applications + '/draft/actions']: {
    get: { reply: z.array(recordAction) },
    put: { body: appHttp.actionsInput, reply: z.array(recordAction) },
  },
  [applications + '/draft/acl']: { get: { reply: acl }, put: { body: appHttp.aclInput, reply: acl } },
  [applications + '/draft/categories']: { get: { reply: categoryHttp.reply }, put: { body: categoryHttp.categoryConfigurationInput, reply: categoryHttp.reply } },
  [applications + '/permissions/preview']: { post: { body: appHttp.previewInput, reply: preview,
    description: 'Evaluate a published record, a bounded set of matching records, or application permissions. Preview calls are audited.' } },
  [applications + '/permissions/compare']: { post: { body: appHttp.compareInput,
    reply: z.looseObject({ targetUserId: id, recordId: id.nullable(), publishedVersion: integer, draftVersion: integer,
      rows: z.array(z.looseObject({ key: text, published: text, draft: text, changed: flag })),
      summary: z.looseObject({ changedForTarget: flag }) }),
    description: 'Track C: compare one identity x record between the published ACL and the draft ACL using the existing preview engine. Indeterminate items are reported as their own state, never as allowed.' } },
  [applications + '/permissions/compare/recheck']: { post: { body: appHttp.recheckInput,
    reply: z.looseObject({ ok: flag, reason: text }),
    description: 'R2 Track B (B-M03): server-verified recheck that the compared draft is exactly what is now published for the same target x record. Never returns success for an unpublished draft, a mismatched snapshot, or a comparison with no decidable items.' } },
  [applications + '/publish/impact']: { post: {
    reply: z.looseObject({ baseVersion: integer, hasDraft: flag, permissionChanged: flag, hasBlockingUnknowns: flag, noImpact: flag,
      changes: z.array(z.looseObject({})), unknowns: z.array(z.looseObject({})) }),
    conflict: errorSchema,
    description: 'Track C: publish impact statement (changes, affected people/records, what stays, what could not be verified) computed from the current draft against the published version.' } },
  [applications + '/testrun/session']: {
    post: { body: z.strictObject({ role: testrunRole.optional() }), optionalBody: true, reply: testrunSession,
      description: 'Track T: open (or resume) the preset-role test run for the current draft. Test-run data lives only in the test-run tables; formal records, notifications and webhooks are never written.' },
    get: { reply: testrunSession,
      description: 'Track T: read the active test-run session with its shadow records and shadow action results (every action is reported with executed=false).' },
    delete: { reply: z.object({ closed: flag }),
      description: 'Track T: close the active test-run session; its shadow records and actions are deleted with it and never promoted to formal data.' },
  },
  [applications + '/testrun/session/role']: { put: { body: z.strictObject({ role: testrunRole }), reply: testrunSession,
    description: 'Track T: switch the simulated role (submitter/approver) of the active test-run session. The role is a label on the session, never another identity.' } },
  [applications + '/testrun/records']: { post: { body: z.strictObject({ data: z.record(text, z.unknown()) }),
    reply: z.object({ record: testrunRecord, actions: z.array(testrunAction) }),
    description: 'Track T: create a shadow record inside the test run and compute the shadow automation results for it; nothing is executed against formal data.' } },
  [applications + '/testrun/records/{recordId}/transition']: { post: {
    body: z.strictObject({ to: z.enum(['submitted', 'approved', 'completed']) }),
    reply: z.object({ record: testrunRecord }),
    description: 'Track T: advance a shadow record through the simulated workflow (draft to submitted to approved to completed), gated by the session role.' } },
  [applications + '/testrun/lookup-refs']: { get: { query: z.object({ fieldId: id }),
    reply: z.object({ fieldId: id, targetAppId: id, readOnly: z.literal(true), items: z.array(z.object({ id, label: text })) }),
    description: 'Track T: read-only master-data reference for a draft lookup field; returns only the id and display label of formal records in the referenced app.' } },
  [applications + '/draft/dependencies']: { post: { body: appHttp.dependencyInput,
    reply: z.looseObject({ fieldId: id, recordCount: integer, hasDependencies: flag, affected: z.array(z.looseObject({})) }),
    description: 'Track C: named dependencies of a field or option, evaluated at the moment a deletion is initiated in the designer.' } },
  [applications + '/notification-rules']: {
    get: { reply: z.object({ published: z.array(notificationHttp.ruleInput), draft: z.array(notificationHttp.ruleInput).nullable(),
      actions: z.array(choice), states: z.array(z.object({ code: text, name: text })), directory: selectors }) },
    put: { body: notificationHttp.rulesInput, reply: notificationHttp.rulesInput },
  },
  '/notifications': { get: { query: notificationHttp.centerFilter, reply: notificationHttp.centerReply } },
  '/notification-preferences': { get: { reply: notificationHttp.preferences }, put: { body: notificationHttp.preferences, reply: notificationHttp.preferences } },
  '/notifications/unread': { get: { query: notificationHttp.appFilter, reply: z.object({ count: recordNo }) } },
  '/notifications/push/public-key': { get: { reply: pushHttp.publicKeyReply, description: 'B2-G X-W6: the platform VAPID public key for PushManager.subscribe; configured=false when the platform keys are not set.' } },
  '/notifications/push/subscriptions': {
    get: { reply: pushHttp.listReply, description: 'B2-G X-W6: the caller own Web Push subscriptions.' },
    post: { body: pushHttp.subscribeInput, reply: z.object({ subscription: pushHttp.subscriptionReply }), description: 'B2-G X-W6: register (or refresh) this browser Web Push subscription for the caller. Explicit opt-in only; subscriptions default off.' },
    delete: { body: pushHttp.unsubscribeInput, reply: pushHttp.unsubscribeReply, description: 'B2-G X-W6: remove the caller subscription for one endpoint.' },
  },
  '/people/members': { get: { query: peopleHttp.pageQuery, reply: peopleHttp.membersReply,
    description: 'Batch 4 X-C1: the member index (active human tenant members only; guests and deactivated members are not part of X-C). Feature-gated by xc-people-messages.' } },
  '/people/users/{userId}': { get: { query: peopleHttp.pageQuery, reply: peopleHttp.pageReply,
    description: 'Batch 4 X-C1: one member page -- directory profile fields, the caller follow state and the member post stream (newest first). Deactivated members answer 404 (surface frozen, data retained).' } },
  '/people/posts': { post: { body: peopleHttp.postInput, reply: peopleHttp.postReply, status: 201,
    description: 'Batch 4 X-C1: publish a post. Posts have no visibility scoping and no edit path; mentions arrive through the notification center.' } },
  '/people/posts/{postId}': { delete: { reply: peopleHttp.deletedReply,
    description: 'Batch 4 X-C1: soft-delete a post (author only).' } },
  '/people/posts/{postId}/comments': { post: { body: peopleHttp.commentInput, reply: peopleHttp.commentReply, status: 201,
    description: 'Batch 4 X-C1: comment on a post; the post author and mentioned members are notified through the center.' } },
  '/people/posts/{postId}/comments/{commentId}': { delete: { reply: peopleHttp.deletedReply,
    description: 'Batch 4 X-C1: soft-delete a comment (comment author only).' } },
  '/people/posts/{postId}/like': {
    put: { reply: peopleHttp.likeReply, description: 'Batch 4 X-C1: like a post (idempotent); the author is notified once.' },
    delete: { reply: peopleHttp.likeReply, description: 'Batch 4 X-C1: remove a like (idempotent).' } },
  '/people/posts/{postId}/likes': { get: { query: peopleHttp.pageQuery, reply: peopleHttp.likesReply,
    description: 'Batch 4 X-C1: the liker list of a post.' } },
  '/people/follows/{userId}': {
    put: { reply: peopleHttp.followReply, description: 'Batch 4 X-C1: follow a member (free follow, no approval state; idempotent). The followed member is notified once.' },
    delete: { reply: peopleHttp.followReply, description: 'Batch 4 X-C1: unfollow a member (idempotent).' } },
  '/people/messages/{userId}': {
    get: { query: peopleHttp.threadQuery, reply: peopleHttp.threadReply,
      description: 'Batch 4 X-C2: the caller side of the 1-to-1 thread with one member (newest first). A deactivated peer keeps the history readable and answers canSend=false. There is no administrator read surface for message bodies.' },
    post: { body: peopleHttp.messageInput, reply: peopleHttp.messageReply, status: 201,
      description: 'Batch 4 X-C2: send a direct message, optionally activating staged people files onto it. The recipient is notified through the center; no email is ever sent.' },
    delete: { reply: peopleHttp.hiddenReply,
      description: 'Batch 4 X-C2: delete the thread on the caller side only (single-sided hide); the peer keeps everything and a new message lifts the hide.' } },
  '/people/files': { post: { body: z.unknown(), reply: peopleHttp.fileReply, status: 201,
    description: 'Batch 4 X-C2: stage one message attachment (raw binary body, name/type as query parameters; the space-domain staged lifecycle in the people domain).' } },
  '/people/files/{fileId}': { get: { download: ['application/octet-stream'],
    description: 'Batch 4 X-C2: download a people file (the uploader while staged, or a participant of the conversation it is attached to).' } },
  '/notifications/read-all': { post: { query: notificationHttp.appFilter, reply: result('read') } },
  '/notifications/system/deliver': { post: {
    body: systemNotificationHttp.systemNotificationInput,
    reply: z.object({ delivered: integer, inserted: integer }),
  } },
  '/notifications/{id}/read': { post: { reply: result('read') } },
  '/notifications/{id}/open': { post: { reply: z.object({ appId: id.nullable(), recordId: id.nullable() }) } },
  '/notifications/{id}/read-later': { post: { body: notificationHttp.laterInput, reply: z.object({ readLater: z.boolean() }) } },
  [applications + '/workflow/directory']: { get: { reply: selectors } },
  [applications + '/workflow/overview']: { get: { reply: workflowOverviewHttp.overviewReply } },
  [applications + '/workflow']: { get: { reply: workflowHttp.settings } },
  [applications + '/workflow/versions/{version}']: { get: { reply: workflowHttp.definition } },
  [applications + '/workflow/draft']: { put: { body: workflowHttp.graphInput, reply: workflowHttp.definition } },
  [applications + '/workflow/publish']: { post: { reply: workflowHttp.definition, conflict: errorSchema } },
  [applications + '/workflow/enabled']: { patch: { body: workflowHttp.enabledInput, reply: workflowHttp.enabledInput, conflict: errorSchema } },
  [applications + '/automation/rules']: {
    get: { reply: z.array(automationHttp.rule) },
    post: { body: automationHttp.createRuleInput, reply: z.looseObject({ rule: automationHttp.rule, version: automationHttp.version }), conflict: errorSchema },
  },
  [applications + '/automation/problem-chains']: {
    get: { reply: z.array(z.looseObject({})) },
  },
  [applications + '/automation/problem-chains/{rootCausationId}/resume']: {
    post: { reply: z.looseObject({ resumed: z.literal(true), rootCausationId: id }), conflict: errorSchema },
  },
  [applications + '/automation/rules/{ruleId}/draft']: {
    put: { body: automationHttp.draftInput, reply: automationHttp.version, conflict: errorSchema },
  },
  [applications + '/automation/rules/{ruleId}/grants']: {
    post: { body: automationHttp.grantInput, reply: automationHttp.grant, conflict: errorSchema },
  },
  [applications + '/automation/rules/{ruleId}/grants/{grantId}/revoke']: {
    post: { reply: z.looseObject({ revoked: z.literal(true) }), conflict: errorSchema },
  },
  [applications + '/automation/rules/{ruleId}/preflight']: {
    post: { body: automationHttp.versionInput, reply: z.looseObject({ publishable: z.boolean(), findings: z.array(z.looseObject({})), cycles: z.array(z.looseObject({})) }), conflict: errorSchema },
  },
  [applications + '/automation/rules/{ruleId}/dry-run']: {
    post: { body: automationHttp.versionInput.extend({ recordId: id }), reply: z.looseObject({ dryRun: z.literal(true), sideEffects: z.literal(false) }), conflict: errorSchema },
  },
  [applications + '/automation/rules/{ruleId}/publish']: {
    post: { body: automationHttp.versionInput, reply: z.looseObject({ version: automationHttp.version, warnings: z.array(z.looseObject({})) }), conflict: errorSchema },
  },
  [applications + '/automation/rules/{ruleId}/enable']: {
    post: { body: automationHttp.enableInput, reply: z.looseObject({ enabled: z.boolean() }), conflict: errorSchema },
  },
  [applications + '/automation/rules/{ruleId}']: {
    delete: { reply: z.looseObject({ archived: z.literal(true) }), conflict: errorSchema },
  },
  [applications + '/automation/runs']: {
    get: { reply: automationHttp.runPage },
  },
  [applications + '/automation/runs/{runId}']: {
    get: { reply: automationHttp.runDetail },
  },
  [applications + '/automation/runs/{runId}/retry']: {
    post: { reply: z.looseObject({ runId: id, status: z.string() }), conflict: errorSchema },
  },
  [applications + '/automation/rules/{ruleId}/manual-runs']: {
    post: { body: automationHttp.manualRunInput, reply: automationHttp.runDetail, conflict: errorSchema },
  },
  [applications + '/automation/audit']: {
    get: { reply: automationHttp.auditPage },
  },
  [applications + '/automation/summary']: {
    get: { reply: automationHttp.summary },
  },
  [applications + '/automation/webhook-endpoints']: {
    get: { reply: z.array(automationHttp.webhookEndpoint) },
    post: { body: automationHttp.webhookEndpointInput, reply: automationHttp.webhookEndpoint, conflict: errorSchema },
  },
  [applications + '/automation/webhook-endpoints/{endpointId}']: {
    put: { body: automationHttp.webhookEndpointUpdateInput, reply: automationHttp.webhookEndpoint, conflict: errorSchema },
  },
  [applications + '/automation/webhook-endpoints/{endpointId}/validate']: {
    post: { reply: automationHttp.webhookEndpoint.extend({ resolvedAddresses: integer }), conflict: errorSchema },
  },
  [applications + '/automation/webhook-endpoints/{endpointId}/rotate-secret']: {
    post: { body: automationHttp.webhookSecretInput, reply: automationHttp.webhookEndpoint, conflict: errorSchema },
  },
  [applications + '/automation/webhook-deliveries']: {
    get: { reply: automationHttp.webhookDeliveryPage },
  },
  [applications + '/automation/webhook-deliveries/{deliveryRowId}/resend']: {
    post: { reply: z.looseObject({ resent: z.literal(true), deliveryId: id, status: z.string() }), conflict: errorSchema },
  },
  [applications + '/publish']: { post: { body: appHttp.publishInput, optionalBody: true, description: publishGuardDescription,
    reply: app.extend({ migrationReport: migrationReport.optional(), skippedDependencies: z.array(text), resolvedDependencies: z.array(z.looseObject({ fieldId: text, dependency: text, reason: text })) }), conflict: publishConflict } },
  [records]: { get: { query: recordHttp.pageInput, reply: page(record).extend({ totals: listTotals.optional(),
    // CORE-B8 (U-03 / D-07): present only in numbered-page mode (page query parameter).
    page: integer.optional(), pageSize: integer.optional(), totalCount: integer.optional(), totalPages: integer.optional() }) }, post: { body: recordHttp.createInput, reply: record, conflict: errorSchema } },
  [records + '/view-preview']: { post: { status: 200, body: z.object({ view: appHttp.viewInput, after: recordHttp.pageInput.shape.after }),
    reply: page(record).extend({ totals: listTotals.optional() }) } },
  [records + '/condition-search']: { post: { body: recordHttp.conditionSearchInput, reply: page(record) } },
  [entry + '/comments']: {
    get: { query: commentHttp.listQuery, reply: commentHttp.page },
    post: { body: commentHttp.createInput, reply: z.object({ id, createdAt: timestamp, eventId: id, revision: integer }) },
  },
  [entry + '/comments/mention-options']: { get: { reply: z.array(choice.extend({ disabled: flag })) } },
  [entry + '/comments/{commentId}']: { delete: { reply: result('deleted').extend({ eventId: id, revision: integer }) } },
  [entry + '/workflow']: { get: { reply: z.object({ workflow: workflowRuntimeHttp.runtimeSummary.nullable() }) } },
  [entry + '/workflow/actions']: { post: { body: workflowRuntimeHttp.executeInput, reply: workflowRuntimeHttp.mutation, conflict: errorSchema } },
  [entry + '/workflow/reassign']: { post: { body: workflowRuntimeHttp.reassignInput, reply: workflowRuntimeHttp.mutation, conflict: errorSchema } },
  [entry + '/workflow/handoff']: { post: { body: workflowRuntimeHttp.handoffInput, reply: workflowRuntimeHttp.mutation, conflict: errorSchema } },
  [entry + '/workflow/repair']: { post: { body: workflowRuntimeHttp.repairInput, reply: workflowRuntimeHttp.mutation, conflict: errorSchema } },
  [entry + '/workflow/history']: { get: { reply: workflowRuntimeHttp.history } },
  [entry + '/workflow/comments']: { get: { reply: workflowRuntimeHttp.commentList } },
  [entry + '/workflow/comments/{commentId}/corrections']: { post: { body: workflowRuntimeHttp.correctionInput, reply: workflowRuntimeHttp.commentItem, conflict: errorSchema } },
  [entry + '/workflow/comments/{commentId}/redact']: { post: { body: workflowRuntimeHttp.redactInput, reply: z.object({ redacted: z.literal(true) }), conflict: errorSchema } },
  [applications + '/workflow/batch-actions']: { post: { body: workflowRuntimeHttp.batchInput, reply: workflowRuntimeHttp.batchResult, conflict: errorSchema } },
  [entry + '/workflow/countersign/{instanceId}/reassign']: { post: { body: workflowRuntimeHttp.countersignReassignInput, reply: z.object({ instanceId: id, executorIds: z.array(id), decided: z.array(id) }), conflict: errorSchema } },
  [entry + '/workflow/countersign/{instanceId}/on-behalf']: { post: { body: workflowRuntimeHttp.countersignOnBehalfInput, reply: workflowRuntimeHttp.mutation, conflict: errorSchema } },
  '/workflow/tasks': { get: { query: workflowRuntimeHttp.taskQuery, reply: workflowRuntimeHttp.taskPage } },
  '/workflow/unassigned': { get: { query: workflowRuntimeHttp.taskQuery, reply: workflowRuntimeHttp.taskPage } },
  [entry + '/related/{fieldId}']: { get: { query: recordHttp.relatedQuery, reply: z.object({
    columns: z.array(z.object({ fieldId: id, name: text })), items: z.array(data), next: recordNo.nullable(), count: text,
  }) } },
  [records + '/reference-search']: { get: { query: recordHttp.lookupSearchInput, reply: z.object({
    columns: z.array(z.object({ fieldId: id, name: text })), items: z.array(data), next: recordNo.nullable(),
  }) } },
  [records + '/lookup-preview']: { post: { body: recordHttp.lookupPreviewInput.extend({ recordId: id.optional() }),
    reply: z.object({ changes: z.array(z.object({ fieldId: id, name: text, current: text.nullable(), incoming: text.nullable() })) }) } },
  [entry + '/lookups/{fieldId}/refresh']: {
    get: { reply: z.object({ revision: integer, confirmation: text,
      changes: z.array(z.object({ fieldId: id, name: text, current: text.nullable(), incoming: text.nullable() })) }) },
    post: { body: recordHttp.lookupRefreshInput, reply: record, conflict: z.union([revisionConflict, errorSchema]) },
  },
  [records + '/search']: { get: { query: recordHttp.searchInput, reply: search } },
  [records + '/aggregates']: { get: { query: recordHttp.aggregateQuery, reply: aggregates } },
  [applications + '/aggregates/query']: { post: { status: 200, body: aggregateQueryInput, reply: aggregateReply,
    description: 'Runs one Aggregation Planner query (Contract I): a saved chart by id or an ad-hoc spec. Grouping, measures and sort fields the caller cannot see reject the whole query as not found. Timeout answers 503 with no partial rows.' } },
  [records + '/calendar']: { get: { query: recordHttp.calendarQuery, reply: z.object({ items: z.array(record), truncated: flag }),
    description: 'S-02: the whole visible month of a calendar view in one scoped range query, capped at 1000 rows with an explicit truncation flag.' } },
  [applications + '/charts']: { get: { reply: chartList } },
  [applications + '/charts/orphans']: { get: { reply: z.array(z.object({
    chartId: id, name: z.string(), createdBy: id, creatorState: z.enum(['disabled', 'missing']), scheduleEnabled: flag,
  })), description: 'R6-6B: charts whose creator is disabled or gone; their scheduled snapshots stop until takeover or schedule disable.' } },
  [applications + '/charts/{chartId}/takeover']: { post: { body: appHttp.takeoverInput, reply: z.object({
    chartId: id, createdBy: id.nullable(), scheduleEnabled: flag, versionsUpdated: z.number().int(),
  }), description: 'R6-6B: transfer chart ownership (createdBy) to an active member in the published and draft configurations, or disable its schedule. Exactly one mode per call.' } },
  [applications + '/charts/{chartId}/snapshots']: { get: { reply: chartSnapshots } },
  [applications + '/draft/charts']: {
    get: { reply: versionedCharts },
    post: { body: chartInput, reply: versionedCharts },
  },
  [applications + '/draft/charts/{chartId}']: {
    put: { body: chartInput, reply: versionedCharts },
    delete: { reply: versionedCharts },
  },
  [applications + '/draft/form-variants']: {
    get: { reply: formVariantsHttp.listReply, description: 'J1: draft form variants of one application (application managers). Answers 404 while the j1-form-variants gate is not usable for the caller.' },
    post: { body: formVariantInput, reply: formVariantsHttp.saveReply, status: 201, description: 'J1: create a draft form variant, validated against the draft fields: unknown fields and layouts missing a required field are refused with 422.' },
  },
  [applications + '/draft/form-variants/{variantId}']: {
    put: { body: formVariantInput, reply: formVariantsHttp.saveReply, description: 'J1: replace a draft form variant (same validation as create).' },
    delete: { reply: formVariantsHttp.deleteReply, description: 'J1: delete a draft form variant.' },
  },
  [records + '/recycle']: { get: { query: recordHttp.recycleQuery, reply: page(recycle) } },
  [records + '/calculate-preview']: { post: { status: 200, body: recordHttp.calculatePreviewInput,
    reply: z.object({ values: z.record(z.string(), z.string()) }),
    description: 'CORE-B6 (F5): live shadow calculation for the record form. Runs the published schema formula fields through the same trial engine as the designer test run over the supplied draft values; writes nothing.' } },
  [records + '/batch']: {
    post: { body: recordHttp.batchCreateInput, reply: batch },
    patch: { body: recordHttp.batchUpdateInput, reply: batchUpdate,
      description: 'Change one field on each listed record. A null value clears the field. Each row uses its own revision and reports its own outcome.' },
  },
  [entry]: {
    get: { reply: record },
    put: { body: recordHttp.updateInput, reply: record, conflict: z.union([revisionConflict, errorSchema]) },
    delete: { body: recordHttp.revisionInput, reply: record, conflict: z.union([revisionConflict, errorSchema]) },
  },
  [entry + '/permanent']: { delete: { body: recordHttp.revisionInput,
    reply: z.object({ id, recordNo, purged: z.literal(true) }), conflict: z.union([revisionConflict, errorSchema]),
    description: 'CORE-B6 (F7): permanently delete one recycled record (recycle access + application delete access, revision checked). Refused for records that are not in the recycle bin.' } },
  [entry + '/restore']: { post: { body: recordHttp.revisionInput, reply: record, conflict: z.union([revisionConflict, errorSchema]) } },
  [entry + '/restore-revision']: { post: { body: recordHttp.restoreInput, reply: record, conflict: z.union([revisionConflict, errorSchema]),
    description: 'Restores field values (including subtable rows) to a past revision as a new restored event. Workflow state is unchanged.' } },
  [entry + '/actions/{actionId}/prepare']: { post: { reply: z.object({ targetAppId: id, data }),
    description: 'Computes prefilled values for a record action button. Nothing is created; the user confirms in the target application.' } },
  [entry + '/form']: { get: { reply: recordForm } },
  [entry + '/archived-fields']: { get: { reply: archive, description: 'Requires the independent archived-field grant and record view permission.' } },
  [entry + '/history']: { get: { query: recordHttp.historyQuery, reply: history } },
  [entry + '/history/export']: { get: { query: recordHttp.historyExportQuery, reply: historyExport, download: ['application/json'],
    description: 'Include deleted field definitions and values only with the independent archived-field grant.' } },
  [tenant + '/directory']: { get: { reply: directory } },
  [tenant + '/settings']: { put: { body: tenantHttp.policy, reply: settings } },
  [tenant + '/password-policy']: {
    get: { reply: passwordPolicyView },
    put: { body: tenantHttp.passwordPolicyInput, reply: passwordPolicyView, conflict: errorSchema,
      description: 'Saves the member and administrator password policies. The administrator policy may not be weaker than the member policy on any field. Shortening a validity period requires the previewed immediately-expired count and optionally a grace period.' },
  },
  [tenant + '/password-policy/preview']: { post: { status: 200, body: tenantHttp.passwordPolicyPreviewInput, reply: z.object({
    expiredMembers: integer, expiredAdmins: integer, expiredTotal: integer, newlyExpired: integer,
  }), description: 'Counts enabled users whose password would be expired immediately under the proposed validity periods (measured from each current password change time).' } },
  [tenant + '/users']: { post: { body: tenantHttp.newUser, reply: tenantId.extend(user.shape), conflict: errorSchema } },
  [tenant + '/users/{id}']: { patch: { body: tenantHttp.userPatch, reply: tenantId.extend(user.shape) } },
  [tenant + '/users/{id}/password']: { put: { body: tenantHttp.resetInput, reply: result('updated') } },
  [tenant + '/users/{id}/disable']: { get: { reply: z.object({
    records: z.array(z.object({ id, appId: id, recordNo })),
    assignments: z.array(z.object({ id, appId: id, recordNo, revision: integer, state: text, appName: text })),
    restricted: flag, status: memberStatus, transfereeUserId: nullableId, transferee: z.enum(['none', 'valid', 'unavailable']),
  }) }, post: { reply: z.object({
    disabled: z.literal(true), status: memberStatus, alreadyDeactivated: flag.optional(), openExceptions: integer.optional(),
    revoked: z.object({ sessionVersion: integer, apiTokens: integer, oauthGrants: integer, oauthTokens: integer, oauthCodes: integer,
      directoryTokens: integer, scimTokens: integer, localLoginInvitations: integer, clientCertificates: integer }).optional(),
    transfer: z.object({ transferred: integer, queued: integer }).optional(),
  }), conflict: errorSchema,
  description: 'B2-B seg1 (U-01): two-phase deactivation. Access is revoked first and immediately (login refused, every session invalidated by a session-version bump, personal API tokens and OAuth grants/tokens revoked); pending workflow assignments are never a reason to keep access. Phase 2 hands active assignments to the preset transferee, or queues them in the management exception queue (administrators notified) without deleting tasks or choosing an administrator as recipient. State: deactivation_pending_transfer until nothing is left, then inactive.' } },
  [tenant + '/users/{id}/reactivate']: { post: { reply: z.object({ status: z.literal('active'), previousStatus: memberStatus, exceptionsClosed: integer }),
    conflict: errorSchema, description: 'Restore access of a pending or inactive member. Earlier sessions stay invalid; revoked API tokens and OAuth grants stay revoked.' } },
  [tenant + '/users/{id}/transferee']: { put: { body: tenantHttp.transfereeInput, reply: z.object({ userId: id, transfereeUserId: nullableId }),
    description: 'Preset transferee used by automatic handover at deactivation (explicit administrator choice; null clears it).' } },
  [tenant + '/users/{id}/transfer']: { post: { body: tenantHttp.transferInput, reply: z.object({ status: memberStatus, transferred: integer, failed: z.array(id) }),
    conflict: errorSchema, description: 'Administrator-chosen handover of queued responsibility items of a member waiting for handover.' } },
  [tenant + '/member-transfer-exceptions']: { get: { query: tenantHttp.exceptionQuery, reply: z.object({ items: z.array(z.object({
    id, userId: id, userName: text, itemKind: z.literal('workflow_assignment'), appId: nullableId, appName: text.nullable(), recordId: nullableId, recordNo: recordNo.nullable(), restricted: flag,
    reason: z.enum(['no_preset_transferee', 'preset_transferee_unavailable', 'transfer_rejected']), status: z.enum(['open', 'resolved']),
    resolution: z.enum(['transferred', 'handled_elsewhere', 'reactivated']).nullable(), resolvedBy: nullableId, resolvedToUserId: nullableId,
    createdAt: timestamp, resolvedAt: dateOrNull,
  })) }), description: 'Management exception queue of responsibility items that could not be handed over automatically.' } },
  [tenant + '/organizations']: { post: { body: tenantHttp.organization, reply: organization, conflict: errorSchema } },
  [tenant + '/organizations/{id}']: {
    put: { body: tenantHttp.organization, reply: organization, conflict: errorSchema },
    delete: { reply: result('deleted'), conflict: errorSchema },
  },
  [tenant + '/organization-reservations']: {
    get: { reply: z.array(organizationReservation), description: 'Organization advance reservations (X-S8), newest first. At most one active (DRAFT/SCHEDULED/APPLYING) reservation exists per tenant; history is retained.' },
    post: { reply: organizationReservation, conflict: errorSchema, description: 'Creates a DRAFT reservation: pins a baseline snapshot of the organization tree and member relations plus the tenant time zone in force. Administrator session only.' },
  },
  [tenant + '/organization-reservations/{id}']: { get: { reply: organizationReservation } },
  [tenant + '/organization-reservations/{id}/operations']: { put: { body: tenantHttp.organizationReservationOperations, reply: organizationReservation, conflict: errorSchema,
    description: 'Replaces the structured operation set while DRAFT (create/rename/move/delete organizations, move members, replace member group (role) sets). Validated against the pinned baseline; account creation, physical deletion, deactivation and password changes are out of scope.' } },
  [tenant + '/organization-reservations/{id}/schedule']: { post: { body: tenantHttp.organizationReservationSchedule, reply: organizationReservation, conflict: errorSchema,
    description: 'Pins the UTC execution instant: future, within one calendar month, 30-minute granularity. The instant never moves when the tenant default time zone changes later.' } },
  [tenant + '/organization-reservations/{id}/cancel']: { post: { reply: organizationReservation, conflict: errorSchema } },
  [tenant + '/organization-reservations/{id}/precheck']: { post: { reply: z.object({ ok: flag, errors: z.array(z.object({ index: integer, code: text, message: text })) }),
    description: 'Read-only full precheck against live data: baseline conflict detection plus structural validation. Applies nothing.' } },
  [tenant + '/organization-reservations/{id}/apply']: { post: { reply: organizationReservation, conflict: errorSchema,
    description: 'Executes the reservation now through the same path as the due-time worker run: claim, baseline conflict re-check, full precheck, then all operations atomically in one administration transaction. Any failure aborts everything and lands the reservation in FAILED with the reason; a second execution is rejected.' } },
  [tenant + '/groups']: { post: { body: tenantHttp.groupInput, reply: group } },
  [tenant + '/groups/{id}']: { patch: { body: tenantHttp.groupInput, reply: group }, delete: { reply: result('deleted'), conflict: errorSchema } },
  [tenant + '/groups/{id}/members/{userId}']: { put: { body: tenantHttp.membershipInput, reply: z.object({ included: flag }) } },
  [tenant + '/directory-tokens']: {
    get: { reply: z.object({ tokens: z.array(directoryToken) }), description: 'Directory management tokens (X-S5 closure ④). Administrator session only; secrets are never listed.' },
    post: { body: tenantHttp.directoryTokenInput, reply: directoryToken.extend({ token: text }),
      description: 'Issues a directory management token (sbd1_). Independent credential type: scopes (directory.users/organizations/groups read|write, directory.csv.import|export) are fixed at issuance and cannot be widened; an application API token can never become one. The token is shown once. Administrator session only. It acts as the issuing administrator and dies when that administrator loses the role or is deactivated.' },
  },
  [tenant + '/scim-connectors']: {
    get: { reply: z.object({ connectors: z.array(scimConnector.extend({ provisionedUsers: integer, tokens: z.array(scimToken) })) }),
      description: 'SCIM provisioning connectors (X-S6 closure ③) with their tokens: expiry, last use, revocation, rotation chain. Secrets are never listed. Administrator session holding the identity-provisioning permission only.' },
    post: { body: tenantHttp.scimConnectorInput, reply: z.object({ connector: scimConnector, token: scimSecret }), conflict: errorSchema,
      description: 'Creates a provisioning connector (the identity named in SCIM audit events) and its first SCIM token (sbs1_, default 365 days, max 730). Independent credential: never a directory, application, OAuth token or SAML material. Shown once; only a sha256 hash is stored.' },
  },
  [tenant + '/scim-connectors/{id}/rotate']: { post: { body: tenantHttp.scimRotateInput, optionalBody: true,
    reply: z.object({ token: scimSecret, previousTokenIds: z.array(id), previousValidUntil: dateOrNull }), conflict: errorSchema,
    description: 'Issues a new SCIM token. Previous live tokens stay valid for overlapHours (default 24, max 168, 0 = revoke now) and then expire; expiries are only ever shortened.' } },
  [tenant + '/scim-connectors/{id}/tokens/{tokenId}/revoke']: { post: { reply: result('revoked'), description: 'Revokes one SCIM token immediately.' } },
  [tenant + '/scim-connectors/{id}/disable']: { post: { reply: z.object({ disabled: z.literal(true), revokedTokens: integer }),
    description: 'Disables a connector and revokes all of its tokens. Members it provisioned keep their state.' } },
  [tenant + '/users/{id}/provisioning-permission']: { put: { body: tenantHttp.provisioningPermissionInput, reply: z.object({ userId: id, canManageProvisioning: flag }),
    description: 'Grants or withdraws the identity-provisioning connector permission (only an active tenant administrator can hold it). Administrator session only; audited.' } },
  [tenant + '/users/{id}/local-login-invitation']: { post: { reply: z.object({ invitationId: id, userId: id, token: text, expiresAt: timestamp }), conflict: errorSchema,
    description: 'Explicitly enables local sign-in for a member without a local password (e.g. a SCIM-provisioned account): a one-time set-password invitation (sbi1_, 7 days, shown once). The administrator never sets or sees the password.' } },
  [tenant + '/directory-tokens/{id}/revoke']: { post: { reply: result('revoked'), description: 'Revokes a directory management token. Administrator session only.' } },
  '/directory/users': {
    get: { query: directoryHttp.listQuery, reply: z.object({ users: z.array(dirUser) }), description: scoped('directory.users.read', 'Lists members. ids = comma-separated internal ids, codes = comma-separated login names (external code locator). size <= 100.') },
    post: { body: tenantHttp.newUser, reply: dirUser, conflict: errorSchema, description: scoped('directory.users.write', 'Creates a member through the shared TenantAdminService rule.') },
  },
  '/directory/users/{id}': {
    get: { reply: dirUser, description: scoped('directory.users.read', 'One member by internal id.') },
    patch: { body: directoryHttp.userPatch, reply: dirUser, description: scoped('directory.users.write', 'Updates the display name. Codes change only through PUT /directory/users/{id}/code.') },
    delete: { reply: deactivation, conflict: errorSchema, description: scoped('directory.users.write', 'DELETE = DEACTIVATION, NOT DELETION (X-S5 closure ②; deliberate deviation from the official physical delete, frozen §9-2). Runs the same two-phase deactivation as POST /directory/users/{id}/deactivate: access is revoked at once (login, sessions, personal API tokens, OAuth, directory tokens), responsibilities are handed over or queued. The account, history, approvals, audit and record-creator links are kept; reactivate restores access. Permanent deletion is not available through the User API. Tenant administrators cannot be deactivated with a directory token.') },
  },
  '/directory/users/{id}/deactivate': { post: { reply: deactivation, conflict: errorSchema, description: scoped('directory.users.write', 'Two-phase deactivation (B2-B seg1 chain).') } },
  '/directory/users/{id}/reactivate': { post: { reply: z.object({ status: z.literal('active'), previousStatus: memberStatus, exceptionsClosed: integer }), conflict: errorSchema,
    description: scoped('directory.users.write', 'Restores access of a pending or inactive member.') } },
  '/directory/users/{id}/code': { put: { body: directoryHttp.userCodeChange, reply: codeChanged, conflict: errorSchema,
    description: scoped('directory.users.write', 'Dedicated login-name (user code) change: expectedCode must equal the current code (409 directory_code_conflict otherwise), the new code must be unique in the tenant (409 directory_code_duplicate), audited. Internal references stay on the id.') } },
  '/directory/users/{id}/organization': {
    get: { reply: z.object({ userId: id, organization: dirRef.nullable() }), description: scoped('directory.users.read', 'Organization membership (one primary organization per member).') },
    put: { body: directoryHttp.userOrganization, reply: z.object({ userId: id, organization: dirRef.nullable() }), description: scoped('directory.users.write', 'Sets or clears the organization membership.') },
  },
  '/directory/users/{id}/groups': {
    get: { reply: z.object({ userId: id, groups: z.array(dirRef) }), description: scoped('directory.users.read', 'Role assignment: the member\'s groups.') },
    put: { body: directoryHttp.userGroups, reply: z.object({ userId: id, groups: z.array(dirRef) }), description: scoped('directory.users.write', 'Role assignment: replaces the member\'s group set.') },
  },
  '/directory/users/{id}/services': {
    get: { reply: z.object({ userId: id, services: dirServices }), description: scoped('directory.users.read', 'Service-use permissions (SuzuBase capability flags).') },
    put: { body: tenantHttp.servicesInput, reply: z.object({ userId: id, services: dirServices }), description: scoped('directory.users.write', 'Updates service-use permissions. The tenant administrator flag is not part of this set and cannot be granted through the User API.') },
  },
  '/directory/organizations': {
    get: { query: directoryHttp.listQuery, reply: z.object({ organizations: z.array(dirOrganization) }), description: scoped('directory.organizations.read', 'Lists organizations (ids / codes locators).') },
    post: { body: tenantHttp.organizationCreate, reply: organization, conflict: errorSchema, description: scoped('directory.organizations.write', 'Creates an organization; code optional (tenant-unique).') },
  },
  '/directory/organizations/{id}': {
    get: { reply: dirOrganization, description: scoped('directory.organizations.read', 'One organization.') },
    put: { body: tenantHttp.organization, reply: organization, conflict: errorSchema, description: scoped('directory.organizations.write', 'Renames / moves an organization (cycle check).') },
    delete: { reply: result('deleted'), conflict: errorSchema, description: scoped('directory.organizations.write', 'Protected removal: refused (409) while members, child organizations or ACL / record references exist.') },
  },
  '/directory/organizations/{id}/code': { put: { body: tenantHttp.codeChange, reply: codeChanged, conflict: errorSchema, description: scoped('directory.organizations.write', 'Dedicated organization-code change (expected code, tenant uniqueness, audit).') } },
  '/directory/organizations/{id}/users': { get: { query: directoryHttp.listQuery.pick({ offset: true, size: true }), reply: z.object({ users: z.array(dirUser) }), description: scoped('directory.organizations.read', 'Members of the organization.') } },
  '/directory/groups': {
    get: { query: directoryHttp.listQuery, reply: z.object({ groups: z.array(dirGroup) }), description: scoped('directory.groups.read', 'Lists groups (roles).') },
    post: { body: tenantHttp.groupCreate, reply: group, conflict: errorSchema, description: scoped('directory.groups.write', 'Creates a group; code optional (tenant-unique).') },
  },
  '/directory/groups/{id}': {
    get: { reply: dirGroup, description: scoped('directory.groups.read', 'One group.') },
    patch: { body: tenantHttp.groupInput, reply: group, description: scoped('directory.groups.write', 'Renames a group.') },
    delete: { reply: result('deleted'), conflict: errorSchema, description: scoped('directory.groups.write', 'Protected removal: refused (409) while members or references exist.') },
  },
  '/directory/groups/{id}/code': { put: { body: tenantHttp.codeChange, reply: codeChanged, conflict: errorSchema, description: scoped('directory.groups.write', 'Dedicated group-code change.') } },
  '/directory/groups/{id}/users': {
    get: { query: directoryHttp.listQuery.pick({ offset: true, size: true }), reply: z.object({ users: z.array(dirUser) }), description: scoped('directory.groups.read', 'Members of the group.') },
    put: { body: directoryHttp.groupUsers, reply: z.object({ groupId: id, userIds: z.array(id) }), description: scoped('directory.groups.write', 'Replaces the group\'s member set.') },
  },
  '/directory/csv/formats': { get: { reply: z.object({ targets: z.array(z.object({ target: text, columns: z.array(text), required: z.array(text), notes: text })) }),
    description: scoped('directory.csv.import', 'Directory CSV formats (users, organizations, groups, user_organizations, user_groups, user_services).') } },
  '/directory/csv/export': { get: { query: directoryHttp.csvExportQuery, download: ['text/csv'], description: scoped('directory.csv.export', 'Exports one directory CSV target (formula-escaped). Passwords are never exported.') } },
  '/directory/csv/preflight': { post: { body: directoryHttp.csvPreflight, reply: csvJob, conflict: errorSchema,
    description: scoped('directory.csv.import', 'Preflight (X-S5 closure ③): validates the file against current data, returns the impact preview (create / update / unchanged per row), row-level errors and the impactDigest to confirm. Nothing is written. requestKey guards against duplicate submission (same key + same content returns the same job; different content 409).') } },
  '/directory/csv/jobs/{id}': { get: { reply: csvJob, description: scoped('directory.csv.import', 'Job status, preview, result and row errors.') } },
  '/directory/csv/jobs/{id}/errors': { get: { download: ['text/csv'], description: scoped('directory.csv.import', 'Row-level error download (line, column, code, message).') } },
  '/directory/csv/jobs/{id}/execute': { post: { status: 200, body: directoryHttp.csvExecute, reply: csvJob, conflict: errorSchema,
    description: scoped('directory.csv.import', 'Executes a previewed job. Requires the same content and the confirmed impactDigest; data is re-validated in the execution transaction (changed since preview: 409 csv_preview_stale). mode=atomic (default): any hard error writes nothing and returns 422 csv_atomic_rejected with every row error. mode=partial must be chosen explicitly: each row is one atomic unit, rows depending on a failed row are not written (dependency_failed). Executing a finished job again replays the stored result (idempotent retry) without writing.') } },
  '/directory/compat/v1/users.json': {
    get: { query: directoryHttp.compat.listQuery, reply: z.object({ users: z.array(compatUser) }), description: scoped('directory.users.read', 'GET users.json.' + compatNote) },
    post: { body: directoryHttp.compat.usersPost, reply: z.object({ users: z.array(z.object({ id, code: text.nullable() })) }), conflict: errorSchema, description: scoped('directory.users.write', 'POST users.json (max 100).' + compatNote) },
    put: { body: directoryHttp.compat.usersPut, reply: z.object({ users: z.array(z.object({ id, code: text })) }), description: scoped('directory.users.write', 'PUT users.json.' + compatNote) },
    delete: { body: directoryHttp.compat.codesDelete, reply: z.object({ semantics: z.literal('deactivation'), users: z.array(z.object({ code: text, status: memberStatus })) }), conflict: errorSchema,
      description: scoped('directory.users.write', 'DELETE users.json = DEACTIVATION, NOT DELETION (deliberate deviation from the official physical delete, frozen §9-2).' + compatNote) },
  },
  '/directory/compat/v1/users/codes.json': { put: { body: directoryHttp.compat.codesPut, reply: z.object({ codes: z.array(codeChanged) }), conflict: errorSchema, description: scoped('directory.users.write', 'Login-name update (dedicated code change).' + compatNote) } },
  '/directory/compat/v1/user/organizations.json': {
    get: { query: directoryHttp.compat.codeQuery, reply: z.object({ organizations: z.array(dirRef) }), description: scoped('directory.users.read', 'Organization membership of a user.' + compatNote) },
    put: { body: directoryHttp.compat.userOrganizationsPut, reply: z.object({ code: text, organizations: z.array(z.object({ code: text })) }), description: scoped('directory.users.write', 'Sets the organization membership (at most one; titles are not modelled).' + compatNote) },
  },
  '/directory/compat/v1/user/groups.json': {
    get: { query: directoryHttp.compat.codeQuery, reply: z.object({ groups: z.array(dirRef) }), description: scoped('directory.users.read', 'Groups (roles) of a user.' + compatNote) },
    put: { body: directoryHttp.compat.userGroupsPut, reply: z.object({ code: text, groups: z.array(dirRef) }), description: scoped('directory.users.write', 'Replaces the groups (roles) of a user.' + compatNote) },
  },
  '/directory/compat/v1/user/services.json': {
    get: { query: directoryHttp.compat.codeQuery, reply: z.object({ services: dirServices }), description: scoped('directory.users.read', 'Service-use permissions of a user.' + compatNote) },
    put: { body: directoryHttp.compat.userServicesPut, reply: z.object({ userId: id, services: dirServices }), description: scoped('directory.users.write', 'Updates service-use permissions.' + compatNote) },
  },
  '/directory/compat/v1/organizations.json': {
    get: { query: directoryHttp.compat.listQuery, reply: z.object({ organizations: z.array(dirOrganization) }), description: scoped('directory.organizations.read', 'GET organizations.json.' + compatNote) },
    post: { body: directoryHttp.compat.organizationsPost, reply: z.object({ organizations: z.array(dirRef) }), conflict: errorSchema, description: scoped('directory.organizations.write', 'Adds organizations.' + compatNote) },
    put: { body: directoryHttp.compat.organizationsPut, reply: z.object({ organizations: z.array(dirRef) }), conflict: errorSchema, description: scoped('directory.organizations.write', 'Updates organizations.' + compatNote) },
    delete: { body: directoryHttp.compat.codesDelete, reply: z.object({ deleted: z.array(text) }), conflict: errorSchema, description: scoped('directory.organizations.write', 'Protected removal of organizations (refused while referenced).' + compatNote) },
  },
  '/directory/compat/v1/organizations/codes.json': { put: { body: directoryHttp.compat.codesPut, reply: z.object({ codes: z.array(codeChanged) }), conflict: errorSchema, description: scoped('directory.organizations.write', 'Organization-code update.' + compatNote) } },
  '/directory/compat/v1/organization/users.json': { get: { query: directoryHttp.compat.codeQuery, reply: z.object({ users: z.array(compatUser) }), description: scoped('directory.organizations.read', 'Members of an organization.' + compatNote) } },
  '/directory/compat/v1/groups.json': {
    get: { query: directoryHttp.compat.listQuery, reply: z.object({ groups: z.array(dirGroup) }), description: scoped('directory.groups.read', 'GET groups.json.' + compatNote) },
    post: { body: directoryHttp.compat.groupsPost, reply: z.object({ groups: z.array(dirRef) }), conflict: errorSchema, description: scoped('directory.groups.write', 'Adds groups.' + compatNote) },
    put: { body: directoryHttp.compat.groupsPut, reply: z.object({ groups: z.array(dirRef) }), description: scoped('directory.groups.write', 'Renames groups.' + compatNote) },
    delete: { body: directoryHttp.compat.codesDelete, reply: z.object({ deleted: z.array(text) }), conflict: errorSchema, description: scoped('directory.groups.write', 'Protected removal of groups.' + compatNote) },
  },
  '/directory/compat/v1/groups/codes.json': { put: { body: directoryHttp.compat.codesPut, reply: z.object({ codes: z.array(codeChanged) }), conflict: errorSchema, description: scoped('directory.groups.write', 'Group-code update.' + compatNote) } },
  '/directory/compat/v1/group/users.json': {
    get: { query: directoryHttp.compat.codeQuery, reply: z.object({ users: z.array(compatUser) }), description: scoped('directory.groups.read', 'Members of a group.' + compatNote) },
    put: { body: directoryHttp.compat.groupUsersPut, reply: z.object({ groupId: id, userIds: z.array(id) }), description: scoped('directory.groups.write', 'Replaces the members of a group.' + compatNote) },
  },
  [tenant + '/tokens']: { get: { reply: z.object({ tokens: z.array(z.object({
    id, appId: id, appName: text, issuedBy: id, issuerName: text, label: text, actions: z.array(text),
    createdAt: timestamp, revokedAt: timestamp.nullable(),
  })) }) } },
  [tenant + '/tokens/revoke-all']: { post: { reply: z.object({ revoked: integer }) } },
  [tenant + '/login-events']: { get: { query: tenantHttp.loginQuery, reply: z.object({
    items: z.array(z.object({ id, userId: nullableId, loginName: text, userName: text.nullable(), success: flag, ip: text.nullable(), userAgent: text.nullable(), createdAt: timestamp })),
    next: text.nullable(),
  }) } },
  [tenant + '/ip-policy']: {
    get: { reply: z.object({
      enabled: flag, version: integer,
      rules: z.array(z.object({ cidr: text, note: text.nullable() })), currentIp: text,
    }), description: 'R7 sub-gate A: tenant IP restriction policy, normalized rules, and the caller IP as the server sees it (admin only).' },
    put: { body: tenantHttp.ipPolicyInput, reply: z.object({
      enabled: flag, version: integer,
      rules: z.array(z.object({ cidr: text, note: text.nullable() })),
    }), conflict: errorSchema,
      description: 'Replaces the whole rule set under an expectedVersion check. A save that would lock out the caller requires acknowledgeLockoutRisk.' },
  },
  [tenant + '/oauth-clients']: {
    get: { reply: tenantHttp.oauthClientsReply, description: 'R7 T7: OAuth clients registered for this tenant (admin only; secrets are never returned).' },
    post: { body: tenantHttp.oauthClientCreateInput, reply: tenantHttp.oauthClientCreated, description: 'Registers an OAuth client. A confidential client secret is returned exactly once, at creation.' },
  },
  [tenant + '/oauth-clients/{id}/rotate-secret']: {
    post: { reply: tenantHttp.oauthClientRotated, description: 'Rotates the client secret and revokes every grant and token of the client in the same transaction.' },
  },
  [tenant + '/oauth-clients/{id}/disable']: {
    post: { reply: tenantHttp.oauthClientSummary, description: 'Disables the client and revokes every grant and token immediately.' },
  },
  '/tenant/saml': {
    get: { reply: samlHttp.configView },
    put: { body: samlHttp.configInput, reply: samlHttp.configView, conflict: errorSchema,
      description: 'Tenant SAML settings (single IdP). enforceSamlOnly refuses password login for ordinary users and administrators; the break-glass administrator is the only exception (local TOTP + source CIDR allow-list).' },
  },
  '/tenant/saml/certificates': { put: { body: samlHttp.certificateInput, reply: samlHttp.configView,
    description: 'Registers the IdP public signing certificate in the current or next (rotation) slot. Fingerprint and validity are parsed from the certificate.' } },
  '/tenant/saml/certificates/revoke': { post: { status: 200, body: samlHttp.revokeInput, reply: samlHttp.configView } },
  '/tenant/saml/identity-links': {
    get: { reply: samlHttp.linksReply },
    put: { body: samlHttp.linkInput, reply: z.object({ userId: id, nameId: text }), conflict: errorSchema,
      description: 'Binds a persistent NameID of the configured IdP to an existing member (immutable user id).' },
  },
  '/tenant/saml/identity-links/{userId}': { delete: { reply: z.object({ removed: z.literal(true) }) } },
  '/tenant/saml/break-glass/{userId}': { put: { body: samlHttp.breakGlassInput, reply: samlHttp.configView,
    description: 'Marks or unmarks a tenant administrator as the break-glass emergency account.' } },
  '/tenant/secure-access': {
    get: { reply: secureAccessHttp.configView },
    put: { body: secureAccessHttp.configInput, reply: secureAccessHttp.configView, conflict: errorSchema,
      description: 'Tenant Secure Access (X-S1) admission policy: off, or ip_or_certificate (a human-path request passes from a trusted CIDR or with a valid device certificate of the signed-in user). maxCertificatesPerUser is 1-20 (default 5). Refused with secure_access_lockout when the saving request itself would not be admitted. See docs/secure-access.md.' },
  },
  '/tenant/secure-access/anchors': { post: { body: secureAccessHttp.anchorInput, reply: secureAccessHttp.configView, conflict: errorSchema,
    description: 'Registers a tenant client-CA trust anchor (public CA certificate only; never a private key). At most two anchors may be active at once. Fingerprint and validity are parsed from the certificate.' } },
  '/tenant/secure-access/anchors/{id}/revoke': { post: { status: 200, reply: secureAccessHttp.configView,
    description: 'Revokes a trust anchor; every device certificate chained to it stops admitting immediately.' } },
  '/tenant/secure-access/certificates': {
    get: { query: secureAccessHttp.listQuery, reply: secureAccessHttp.certificatesReply },
    post: { body: secureAccessHttp.certificateInput, reply: secureAccessHttp.certificateView, conflict: errorSchema,
      description: 'Registers a user device certificate (public certificate). Serial number, SHA-256 fingerprint and validity are parsed from the certificate, which must be signed by an active trust anchor of the tenant. Effective expiry is the certificate notAfter capped at validityDays (default 365). Refused with certificate_limit_exceeded beyond the per-user limit (default 5, hard cap 20).' },
  },
  '/tenant/secure-access/certificates/{id}/revoke': { post: { status: 200, reply: secureAccessHttp.certificateView,
    description: 'Revokes one device certificate (other devices of the user are unaffected). Success is reported only after the revocation is committed.' } },
  '/tenant/basic-gate': {
    get: { reply: basicGateHttp.gateView,
      description: 'Tenant BASIC perimeter gate (X-S2): a shared-secret access gate in front of the human ingress. Not user authentication and not an OAuth password grant. The secret is never returned here. See docs/secure-access.md.' },
    put: { body: basicGateHttp.toggleInput, reply: basicGateHttp.gateView, conflict: errorSchema,
      description: 'Switches the gate on or off. Enabling requires a generated secret (basic_gate_secret_missing). Audited.' },
  },
  '/tenant/basic-gate/secret': { post: { body: basicGateHttp.secretInput, reply: basicGateHttp.secretReply, conflict: errorSchema,
    description: 'Generates the system-generated access password (first time) or replaces it (reason rotation, or compromised for a forced replacement after a leak). The plaintext secret appears in this response only; only its salted scrypt hash is stored, and the old secret stops working immediately. Audited without the secret.' } },
  '/tenant/basic-gate/revoke': { post: { status: 200, body: basicGateHttp.revokeInput, reply: basicGateHttp.gateView, conflict: errorSchema,
    description: 'Revokes the access password: the hash is erased and the gate is switched off. Audited.' } },
  '/auth/perimeter/{tenantId}': { get: { reply: z.object({ admitted: z.literal(true) }),
    description: 'Human-ingress perimeter probe (reverse-proxy forward_auth before the Web UI). 200 when the request passes the tenant entry policy: Secure Access admission (else 403, never a Basic challenge), then the BASIC gate (trusted CIDRs exempt; otherwise 401 with WWW-Authenticate: Basic, 429 after repeated wrong secrets). Issues nothing; passing it is not a sign-in.' } },
  '/oauth/authorize': {
    get: { query: oauthHttp.authorizeQuery, reply: oauthHttp.consentReply, description: 'Begins an authorization-code + PKCE consent transaction for the signed-in member. Errors never redirect.' },
  },
  '/oauth/authorize/decision': {
    post: { body: oauthHttp.decisionInput, reply: z.object({ location: text }), description: 'Records the consent decision and redirects (302) to the verified redirect_uri with a code or access_denied.' },
  },
  '/oauth/token': {
    post: { status: 200, body: oauthHttp.tokenInput, reply: oauthHttp.tokenReply, description: 'Exchanges an authorization code (PKCE S256) or rotates a refresh token. Client authentication: client_secret_basic for confidential clients.' },
  },
  '/oauth/revoke': {
    post: { status: 200, body: oauthHttp.revokeInput, reply: oauthHttp.revokedReply, description: 'RFC 7009 revocation. Unknown or foreign tokens still return success.' },
  },
  '/oauth/grants': {
    get: { reply: oauthHttp.grantsReply, description: 'The signed-in member lists their active OAuth authorizations.' },
  },
  '/oauth/grants/{id}/revoke': {
    post: { reply: oauthHttp.revokedReply, description: 'Revokes one of the member own grants and all of its tokens.' },
  },
  [tenant + '/usage']: { get: { reply: z.object({
    generatedAt: text, records: z.object({ total: integer, byApp: z.array(z.object({ appId: id, name: text, count: integer })) }),
    storageBytes: z.object({ apps: integer, spaces: integer, total: integer }),
    members: z.object({ total: integer, disabled: integer }),
    guests: z.object({ activeMemberships: integer, pendingInvitations: integer }),
    spaces: z.object({ total: integer }), apps: z.object({ total: integer, archived: integer }),
    notifications: z.object({ total: integer, unread: integer }), auditEvents: z.object({ total: integer }),
  }) } },
  [tenant + '/inventory']: { get: { reply: z.object({
    spaces: z.array(z.object({ id, name: text, visibility: text, state: z.enum(['active', 'deleted']), memberCount: integer, appCount: integer, topicCount: integer })),
    templates: z.array(z.object({ id, name: text, createdByName: text.nullable(), appCount: integer, createdAt: text })),
  }) } },
  [tenant + '/worker-health']: { get: { reply: z.array(z.object({
    id, component: z.string(), category: z.string(), failures: z.number().int(), sample: z.string().nullable(),
    windowStart: timestamp, windowEnd: timestamp,
  })), description: 'R6-6C: worker failure classification for this tenant, latest first (admin only).' } },
  [tenant + '/audit-events']: { get: { query: tenantHttp.auditQuery, reply: z.object({
    items: z.array(z.object({ id, actorId: id, actorName: text.optional(), action: text, targetType: text.nullable(), targetId: text.nullable(), detail: z.record(z.string(), z.unknown()), createdAt: timestamp })),
    next: text.nullable(),
  }) } },
  [tenant + '/audit-events/export']: { get: { query: tenantHttp.auditQuery, download: ['text/csv'] } },
  [tenant + '/permission-overview']: { get: { query: tenantHttp.permissionQuery, reply: z.object({ subjects: z.array(z.object({
    userId: id, userName: text, disabled: flag,
    apps: z.array(z.object({ appId: id, appName: text, groupId: nullableId, effective: z.record(z.string(), z.unknown()).nullable(), configured: z.object({ app: z.array(z.unknown()), record: z.array(z.unknown()), field: z.array(z.unknown()) }) })),
  })) }) } },
  [tenant + '/app-groups']: {
    get: { reply: z.object({ groups: z.array(tenantId.extend({ id, name: text, createdBy: id, createdAt: timestamp })), apps: z.array(z.object({ id, name: text, groupId: nullableId })) }) },
    post: { body: z.object({ name: text }), reply: tenantId.extend({ id, name: text, createdBy: id, createdAt: timestamp }), conflict: errorSchema },
  },
  [tenant + '/app-groups/{id}']: { patch: { body: z.object({ name: text }), reply: tenantId.extend({ id, name: text, createdBy: id, createdAt: timestamp }) }, delete: { reply: result('deleted'), conflict: errorSchema } },
  [tenant + '/app-groups/apps/{appId}']: { put: { body: z.object({ groupId: nullableId }), reply: z.object({ appId: id, groupId: nullableId }) } },
  [applications + '/bulk-delete/settings']: { put: { body: bulkDeleteHttp.bulkSettingsInput, reply: z.object({ appId: id, bulkDeleteEnabled: flag }) } },
  [applications + '/bulk-delete/tasks']: {
    post: { body: bulkDeleteHttp.bulkCreateInput, reply: z.object({ id, total: integer, done: integer, status: text, conditionSummary: text, createdAt: timestamp }), conflict: errorSchema },
    get: { reply: z.array(z.object({ id, total: integer, done: integer, status: text, conditionSummary: text, failed: z.array(z.object({ recordId: id, error: text })), createdAt: timestamp, completedAt: timestamp.nullable() })) },
  },
  [applications + '/bulk-delete/tasks/{taskId}/execute']: { post: { reply: z.object({ id, total: integer, done: integer, status: text, failed: z.array(z.object({ recordId: id, error: text })) }), conflict: errorSchema } },
  [applications + '/bulk-delete/tasks/{taskId}/retry']: { post: { reply: z.object({ id, total: integer, done: integer, status: text, failed: z.array(z.object({ recordId: id, error: text })) }), conflict: errorSchema } },
  [applications + '/purge-tasks']: {
    post: { reply: z.looseObject({ id, appId: id, status: text, step: text.nullable() }), conflict: errorSchema },
    get: { reply: z.array(z.looseObject({ id, appId: id, status: text, step: text.nullable() })) },
  },
  [applications + '/purge-tasks/{taskId}/execute']: { post: { reply: z.looseObject({ id, appId: id, status: text, step: text.nullable() }), conflict: errorSchema } },
  [applications + '/purge-tasks/{taskId}/retry']: { post: { reply: z.looseObject({ id, appId: id, status: text, step: text.nullable() }), conflict: errorSchema } },
  [applications + '/webhook-config']: {
    get: { reply: z.object({ endpointId: nullableId, events: z.array(text), enabled: flag, ruleIds: z.record(z.string(), id) }) },
    put: { body: appWebhookHttp.webhookConfigInput, reply: z.object({ endpointId: id, events: z.array(text), enabled: flag, ruleIds: z.record(z.string(), id) }), conflict: errorSchema },
  },
  [applications + '/files']: { post: { query: fileHttp.uploadInput, binaryBody: true, reply: file } },
  [applications + '/files/{id}']: { get: { download: ['application/octet-stream'] } },
  [applications + '/files/{id}/extraction']: { get: { reply: fileHttp.extractionStatus } },
  [applications + '/files/{id}/thumbnail']: { get: { query: fileHttp.thumbnailQuery, download: ['image/png', 'image/jpeg'] } },
  [csv + '/mappings']: {
    get: { reply: z.array(csvMappingSummary) },
    post: { body: csvHttp.mappingInput, reply: csvMapping, conflict: errorSchema },
  },
  [csv + '/mappings/{mappingId}']: { get: { reply: csvMapping }, delete: { reply: result('deleted') } },
  [csv + '/preflight']: { post: { body: csvHttp.preflightInput, reply: importJob } },
  [csv + '/{jobId}/apply']: { post: { body: csvHttp.batchInput, reply: importJob, conflict: errorSchema } },
  [csv + '/{jobId}/errors']: { get: { download: ['text/csv'] } },
  [csv + '/export']: { get: { query: csvHttp.exportQuery, download: ['text/csv', 'application/zip'],
    description: 'Supply field and query together for search export. An attachment bundle includes a manifest and the authorized file bytes.' } },
  [applications + '/tokens']: {
    get: { reply: z.array(token) },
    post: { body: tokenHttp.issueInput, reply: token.extend({ token: text }), conflict: errorSchema,
      description: 'The bearer secret appears only in this issuance response.' },
  },
  [applications + '/tokens/{tokenId}']: { delete: { reply: token } },
  [indexes]: {
    get: { reply: z.array(runtimeIndex.extend({ name: text, fieldName: text })) },
    post: { body: indexHttp.indexInput, reply: runtimeIndex, conflict: errorSchema },
  },
  [indexes + '/{indexId}/retry']: { post: { reply: runtimeIndex, conflict: errorSchema } },
  [indexes + '/{indexId}']: { delete: { reply: runtimeIndex } },
  [applications + '/exports']: {
    get: { reply: z.array(exportJob) },
    post: { reply: exportJob, description: 'Creates a background export job. The package contains complete business data and must be handled as sensitive data.' },
  },
  [applications + '/exports/{exportId}']: { get: { reply: exportDetail } },
  [applications + '/exports/{exportId}/run']: { post: { reply: exportDetail } },
  [applications + '/exports/{exportId}/resume']: { post: { reply: exportJob, conflict: errorSchema } },
  [applications + '/exports/{exportId}/cancel']: { post: { reply: exportJob, conflict: errorSchema } },
  [applications + '/exports/{exportId}/package']: { get: { download: ['application/zip'],
    description: 'Downloads the sealed package. Only sealed packages can be downloaded.' } },
  [applications + '/token-reissues']: { get: { reply: z.array(z.looseObject({})),
    description: 'API tokens of the source deployment are never restored with secrets; this lists the metadata an administrator must re-issue (decision 6).' } },
  [applications + '/token-reissues/{jobId}/mark']: { post: { body: importHttp2.markReissuedInput,
    reply: z.looseObject({}), conflict: errorSchema } },
  ['/imports']: { get: { reply: z.array(migrationJob) } },
  ['/imports/upload']: { post: { binaryBody: true, reply: migrationJob, conflict: errorSchema,
    description: 'Uploads a sealed migration package (zip bytes). Tenant administrators only. Re-importing the same package warns that a second copy will be created.' } },
  ['/imports/{jobId}']: { get: { reply: migrationJob.extend({
    suggestions: z.looseObject({}) }) } },
  ['/imports/{jobId}/error-report']: { get: { reply: z.looseObject({}),
    description: 'Object/row/field-level preflight error report for a failed validation.' } },
  ['/imports/{jobId}/audit']: { get: { reply: z.array(migrationAuditEntry) } },
  ['/imports/{jobId}/automation-dry-run']: { post: { reply: z.looseObject({
    automation: z.unknown(), willCreate: z.looseObject({}), unresolved: z.array(z.looseObject({})),
    manualActions: z.array(z.looseObject({})), cycleFindings: z.array(z.looseObject({})),
  }), conflict: errorSchema } },
  ['/imports/{jobId}/validate']: { post: { reply: migrationJob, conflict: errorSchema,
    description: 'Runs full preflight: package integrity, version compatibility, item-by-item reference integrity and field-structure checks. Format 1.1 packages must carry chartConfiguration and actions in every schema version (missing -> job failed, named in the error report); record-action target applications must resolve (in the package, through an earlier import, or in this tenant) or the job fails naming them. Charts referencing a deleted field / subtable column of their own schema version are refused with 409 before anything is written (the job stays uploaded). On success pending.preflight.components holds chart counts by type and action counts by target application.' } },
  ['/imports/{jobId}/resume']: { post: { reply: migrationJob, conflict: errorSchema } },
  ['/imports/{jobId}/mappings']: { put: { body: importHttp.mappingsInput, reply: migrationJob, conflict: errorSchema,
    description: 'User/group/organization mapping decisions. Targets must be existing directory entries; accounts are never created by an import (decision 4).' } },
  ['/imports/{jobId}/migration-token']: { post: { reply: z.object({ token: text, expiresAt: timestamp }),
    conflict: errorSchema,
    description: 'Issues the one-time migration token for this job and target application (decision 7). The plaintext is shown only here; expiry is the earlier of 24 hours or the job reaching a terminal state.' } },
  ['/imports/{jobId}/run']: { post: { reply: migrationJob, conflict: errorSchema,
    description: 'Migration channel (migration token required): executes the staged restore. Idempotent; produces zero notification/outbox side effects.' } },
  ['/imports/{jobId}/queue-run']: { post: { reply: migrationJob, conflict: errorSchema,
    description: 'Migration channel (migration token required): queues the staged restore on the worker.' } },
  ['/imports/{jobId}/resolve-assignees']: { post: { body: importHttp2.resolveAssigneesInput,
    reply: migrationJob, conflict: errorSchema,
    description: 'Migration channel: per-item assignee disposition for unmapped assignees (decision 5). userId null explicitly accepts no assignee.' } },
  ['/imports/{jobId}/resolve-dependencies']: { post: { body: importHttp3.dependencyDecisionsInput,
    reply: migrationJob, conflict: errorSchema,
    description: 'Migration channel: map a cross-application lookup/related field to an existing target application, or explicitly disable/skip it (decision 4).' } },
  ['/imports/{jobId}/activate']: { post: { reply: migrationJob, conflict: errorSchema,
    description: 'Activates the restored application. Requires the verification and difference report to exist and every pending item to be resolved; audit-logged.' } },
  ['/imports/{jobId}/cancel']: { post: { reply: migrationJob, conflict: errorSchema,
    description: 'Cancels the job and purges every staged object to zero.' } },
  '/tenant/public-forms/settings': {
    get: { reply: publicFormsHttp.settingsReply, description: 'J2: tenant public-form settings (layers 1+2) plus the tenant application list. Tenant administrators only, behind the j2-public-forms gate.' },
    put: { body: publicFormsHttp.settingsInput, reply: publicFormsHttp.settingsReply, description: 'J2: update the tenant public-form switch and the allowed application list; audited as public_form.settings.updated.' } },
  '/apps/{appId}/public-forms': {
    get: { reply: publicFormsHttp.formListReply, description: 'J2: public form definitions of one application (application managers).' },
    post: { body: publicFormsHttp.formInput, reply: publicFormsHttp.formReply, status: 201, description: 'J2: create a public form definition; the app must be on the tenant allowed list and the layout may only contain publishable input fields.' } },
  '/apps/{appId}/public-forms/{id}': {
    get: { reply: publicFormsHttp.formReply, description: 'J2: one public form definition.' },
    put: { body: publicFormsHttp.formInput, reply: publicFormsHttp.formReply, description: 'J2: replace a public form definition (the public token is unchanged).' },
    delete: { reply: z.object({ id: z.string(), deleted: z.boolean() }), description: 'J2: soft-delete a public form definition; its public path answers 404 from then on.' } },
  '/apps/{appId}/public-forms/{id}/regenerate-token': {
    post: { reply: publicFormsHttp.tokenReply, description: 'J2: regenerate the public token; the old token stops resolving immediately.' } },
  '/apps/{appId}/public-form-submissions': {
    get: { query: publicFormsHttp.submissionListQuery, reply: publicFormsHttp.submissionListReply, description: 'J2: the quarantine inbox of one application. Requires the app create grant; members without it are refused 403.' } },
  '/apps/{appId}/public-form-submissions/{id}': {
    get: { reply: publicFormsHttp.submissionReply, description: 'J2: one quarantined submission with its staged attachment list.' } },
  '/apps/{appId}/public-form-submissions/{id}/files/{fileId}': {
    get: { download: ['application/octet-stream'], description: 'J2: download one staged attachment of a quarantined submission (reviewers with the create grant only).' } },
  '/apps/{appId}/public-form-submissions/{id}/approve': {
    post: { reply: z.object({ id: z.string(), status: z.string(), recordId: z.string() }), description: 'J2: import a pending submission as a record (source import, created by the reviewer). Schema drift answers 422 and the submission stays pending.' } },
  '/apps/{appId}/public-form-submissions/{id}/discard': {
    post: { body: publicFormsHttp.discardInput, reply: z.object({ id: z.string(), status: z.string() }), description: 'J2: discard a pending submission; its payload and staged files are purged, only the metadata row and the audit entry remain.' } },
  '/public/forms/{token}': {
    get: { reply: publicFormsHttp.definitionReply, description: 'J2: the anonymous public form definition (minimal field set only). Unknown tokens and closed gate layers answer 404; a form that is not accepting answers a generalized 403.' } },
  '/public/forms/{token}/files': {
    post: { binaryBody: true, query: publicFormsHttp.uploadQuery, reply: publicFormsHttp.uploadReply, status: 201, description: 'J2: stage one attachment for a public form (Turnstile header x-turnstile-token required, fail-closed). The file stays in quarantine until a reviewer imports the submission.' } },
  '/public/forms/{token}/submissions': {
    post: { body: publicFormsHttp.submissionBody, reply: publicFormsHttp.submitReply, status: 201, description: 'J2: submit to a public form (Turnstile header x-turnstile-token required, fail-closed). The submission lands in the quarantine inbox as pending; it never becomes a record directly.' } },
  '/tenant/profile-fields': {
    get: { reply: profileFieldHttp.fieldListReply, description: 'X-S7: custom profile field definitions of the tenant (administrators only), including archived fields.' },
    post: { body: profileFieldHttp.createFieldInput, reply: profileFieldHttp.fieldReply, status: 201, description: 'X-S7: create a custom profile field. Types SINGLE_LINE_TEXT / USER_SELECT are the official set; NUMBER / DATE are SuzuBase extensions. A type never changes after creation (house rule). At most 50 active fields per tenant.' } },
  '/tenant/profile-fields/reorder': {
    post: { body: profileFieldHttp.reorderInput, reply: profileFieldHttp.fieldListReply, status: 201, description: 'X-S7: set the display order of every active profile field at once (administrators only).' } },
  '/tenant/profile-fields/{fieldId}': {
    patch: { body: profileFieldHttp.updateFieldInput, reply: profileFieldHttp.fieldReply, description: 'X-S7: update a profile field (name, visibility, self-edit switch, workflow-assignee flag). Type and code are immutable; sending either is rejected with profile_field_type_immutable.' } },
  '/tenant/profile-fields/{fieldId}/references': {
    get: { reply: profileFieldHttp.referencesReply, description: 'X-S7: reference listing of a profile field (value holders and the workflow-assignee flag), shown before archiving.' } },
  '/tenant/profile-fields/{fieldId}/archive': {
    post: { body: profileFieldHttp.archiveInput, reply: profileFieldHttp.fieldReply, status: 201, description: 'X-S7: archive a profile field (deletion is archive-only; values are preserved). Archiving a field that still holds values needs confirm=true, otherwise 409 with the reference listing.' } },
  '/profile/custom-fields': {
    get: { reply: profileFieldHttp.profileReply, description: 'X-S7: the signed-in member profile custom fields with their own values (every active field).' } },
  '/users/{userId}/custom-fields': {
    get: { reply: profileFieldHttp.profileReply, description: 'X-S7: a member profile custom fields, viewer-relative: PRIVATE fields appear only for the member themself and tenant administrators.' } },
  '/users/{userId}/custom-fields/{fieldId}': {
    put: { body: profileFieldHttp.valueInput, reply: profileFieldHttp.valueReply, description: 'X-S7: set (or clear with null) a profile field value. The member themself may write only fields whose self-edit switch is on; administrators may always write.' } },
  '/users/{userId}/custom-fields/{fieldId}/assignee': {
    get: { reply: profileFieldHttp.assigneeReply, description: 'X-S7: resolve the workflow assignee named by a flagged USER_SELECT profile field on the subject member.' } },
  '/mail/settings': {
    get: { reply: mailSharingHttp.settingsView, description: 'J4: tenant mail settings (notification switch, trash retention, storage cap, address book designation). Tenant administrators only, behind the j4-mail-sharing gate.' },
    put: { body: mailSharingHttp.settingsInput, reply: mailSharingHttp.settingsView, description: 'J4: update the tenant mail settings; audited as mail.settings.updated.' } },
  '/mail/address-book': {
    get: { query: mailSharingHttp.addressBookQuery, reply: mailSharingHttp.addressBookList, description: 'J4: search the designated address book application (name + email fields) for compose completion.' } },
  '/mail/applications': {
    get: { reply: mailSharingHttp.applicationList, description: 'J4: mail applications the caller can view (level bitmask view=1).' },
    post: { body: mailSharingHttp.applicationInput, reply: mailSharingHttp.applicationView, status: 201, description: 'J4: create a mail application with its four system folders. Tenant administrators only.' } },
  '/mail/applications/{applicationId}': {
    put: { body: mailSharingHttp.applicationInput, reply: mailSharingHttp.applicationView, description: 'J4: update a mail application (edit level).' },
    delete: { reply: mailSharingHttp.okView, description: 'J4: delete a mail application with all accounts, threads, messages and stored bytes (delete level).' } },
  '/mail/applications/{applicationId}/accounts': {
    get: { reply: mailSharingHttp.accountList, description: 'J4: mail accounts of one application. Passwords are never returned, only configured flags.' },
    post: { body: mailSharingHttp.accountInput, reply: mailSharingHttp.accountView, status: 201, description: 'J4: register an existing mailbox (IMAP + SMTP). The password is stored only as gcm1 ciphertext (edit level).' } },
  '/mail/applications/{applicationId}/accounts/{accountId}': {
    put: { body: mailSharingHttp.accountInput, reply: mailSharingHttp.accountView, description: 'J4: update a mail account; password fields are write-only and optional (edit level).' },
    delete: { reply: mailSharingHttp.okView, description: 'J4: delete a mail account with its pulled messages (delete level).' } },
  '/mail/applications/{applicationId}/accounts/{accountId}/test-imap': {
    post: { reply: mailSharingHttp.testView, description: 'J4: receive connection test (IMAP login only). Failures answer mail_connection_failed with a category of auth / connection / tls / other; raw server text is never returned.' } },
  '/mail/applications/{applicationId}/accounts/{accountId}/test-smtp': {
    post: { reply: mailSharingHttp.testView, description: 'J4: send connection test (SMTP verify only, through the account own SMTP settings). Same categorized failure shape as the IMAP probe.' } },
  '/mail/applications/{applicationId}/folders': {
    get: { reply: mailSharingHttp.folderList, description: 'J4: folders of one mail application with thread counts.' },
    post: { body: mailSharingHttp.folderInput, reply: mailSharingHttp.folderView, status: 201, description: 'J4: create a custom folder (edit level).' } },
  '/mail/applications/{applicationId}/folders/{folderId}': {
    put: { body: mailSharingHttp.folderInput, reply: mailSharingHttp.folderView, description: 'J4: rename a folder (edit level).' },
    delete: { reply: mailSharingHttp.okView, description: 'J4: delete a custom folder; its threads move to the inbox (delete level). System folders cannot be deleted.' } },
  '/mail/applications/{applicationId}/item-defs': {
    get: { reply: mailSharingHttp.itemDefList, description: 'J4: mail item definitions (text / choice / member) of one application.' },
    post: { body: mailSharingHttp.itemDefInput, reply: mailSharingHttp.itemDefView, status: 201, description: 'J4: create a mail item definition (edit level).' } },
  '/mail/applications/{applicationId}/item-defs/{itemDefId}': {
    put: { body: mailSharingHttp.itemDefInput, reply: mailSharingHttp.itemDefView, description: 'J4: update a mail item definition (edit level).' },
    delete: { reply: mailSharingHttp.okView, description: 'J4: delete a mail item definition (delete level).' } },
  '/mail/applications/{applicationId}/sort-rules': {
    get: { reply: mailSharingHttp.sortRuleList, description: 'J4: automatic sort rules of one application.' },
    post: { body: mailSharingHttp.sortRuleInput, reply: mailSharingHttp.sortRuleView, status: 201, description: 'J4: create a sort rule (from/to/subject/body conditions; folder/status/assignee/item actions) (edit level).' } },
  '/mail/applications/{applicationId}/sort-rules/{ruleId}': {
    put: { body: mailSharingHttp.sortRuleInput, reply: mailSharingHttp.sortRuleView, description: 'J4: update a sort rule (edit level).' },
    delete: { reply: mailSharingHttp.okView, description: 'J4: delete a sort rule (delete level).' } },
  '/mail/applications/{applicationId}/grants': {
    get: { reply: mailSharingHttp.grantList, description: 'J4: per-application level grants (user/group bitmask). Tenant administrators only.' },
    post: { body: mailSharingHttp.grantInput, reply: mailSharingHttp.grantView, status: 201, description: 'J4: upsert a level grant (view=1/edit=2/delete=4/send=8). Tenant administrators only.' } },
  '/mail/applications/{applicationId}/grants/{grantId}': {
    delete: { reply: mailSharingHttp.okView, description: 'J4: delete a level grant. Tenant administrators only.' } },
  '/mail/applications/{applicationId}/signatures/{accountId}': {
    get: { reply: mailSharingHttp.signatureView, description: 'J4: the caller signature for one account.' },
    put: { body: mailSharingHttp.signatureInput, reply: mailSharingHttp.signatureView, description: 'J4: save the caller signature for one account.' } },
  '/mail/applications/{applicationId}/threads': {
    get: { query: mailSharingHttp.threadListQuery, reply: mailSharingHttp.threadList, description: 'J4: thread list of one mail application (folder/account/status/search filters, cursor paging).' } },
  '/mail/applications/{applicationId}/threads/{threadId}': {
    get: { reply: mailSharingHttp.threadDetailView, description: 'J4: one thread with all of its messages and attachment metadata.' },
    patch: { body: mailSharingHttp.threadPatchInput, reply: mailSharingHttp.threadView, description: 'J4: update thread processing fields (status/assignee/confirmer/urgency/warning/memo/folder/item values) (edit level). Assignment changes notify the member.' } },
  '/mail/applications/{applicationId}/threads/bulk': {
    post: { body: mailSharingHttp.bulkInput, reply: mailSharingHttp.threadList, description: 'J4: bulk-update threads (status/assignee/folder) (edit level).' } },
  '/mail/applications/{applicationId}/threads/trash': {
    post: { body: mailSharingHttp.bulkInput, reply: mailSharingHttp.okView, description: 'J4: move threads to the trash folder (delete level). Purged by the worker after the retention.' } },
  '/mail/applications/{applicationId}/threads/restore': {
    post: { body: mailSharingHttp.bulkInput, reply: mailSharingHttp.okView, description: 'J4: restore threads from trash to the inbox (edit level).' } },
  '/mail/applications/{applicationId}/drafts': {
    post: { body: mailSharingHttp.composeInput, reply: mailSharingHttp.messageView, status: 201, description: 'J4: save a draft message (send level).' } },
  '/mail/applications/{applicationId}/drafts/{messageId}': {
    put: { body: mailSharingHttp.composeInput, reply: mailSharingHttp.messageView, description: 'J4: replace a draft message (send level).' },
    delete: { reply: mailSharingHttp.okView, description: 'J4: delete a draft message and its attachment bytes (delete level).' } },
  '/mail/applications/{applicationId}/drafts/{messageId}/attachments': {
    post: { binaryBody: true, query: z.strictObject({ name: z.string(), type: z.string() }), reply: mailSharingHttp.messageFileView, status: 201, description: 'J4: stage one attachment onto a draft message (raw binary body) (send level).' } },
  '/mail/applications/{applicationId}/messages/send': {
    post: { body: mailSharingHttp.composeInput, reply: mailSharingHttp.messageView, status: 201, description: 'J4: send a message through the account own SMTP server (never the platform relay); failures land in mail_send_failures with the account id (send level).' } },
  '/mail/applications/{applicationId}/messages/{messageId}/reply': {
    post: { body: mailSharingHttp.composeInput, reply: mailSharingHttp.messageView, status: 201, description: 'J4: reply to (or forward / resend) a message in its thread through the account SMTP server (send level).' } },
  '/mail/applications/{applicationId}/files/{fileId}': {
    get: { download: ['application/octet-stream'], description: 'J4: download one mail attachment (view level).' },
    delete: { reply: mailSharingHttp.okView, description: 'J4: delete one mail attachment (bytes removed, row tombstoned) when the application allows it (delete level).' } },
  '/mail/applications/{applicationId}/export.csv': {
    get: { query: mailSharingHttp.threadListQuery, download: ['text/csv'], description: 'J4: CSV export of the thread processing list (max 10000 rows) (view level).' } },
  '/mail/applications/{applicationId}/pull-logs': {
    get: { query: mailSharingHttp.pullLogQuery, reply: mailSharingHttp.pullLogList, description: 'J4: pull log of one application (oversize skips, errors, info).' } },
  '/mail/applications/{applicationId}/transfer-configs': {
    get: { reply: mailSharingHttp.transferConfigList, description: 'J4: transfer configurations of one mail application (up to two targets each).' },
    post: { body: mailSharingHttp.transferConfigInput, reply: mailSharingHttp.transferConfigView, status: 201, description: 'J4: create a transfer configuration; automatic conditions reuse the sort-rule condition shape in up to two groups (edit level).' } },
  '/mail/applications/{applicationId}/transfer-configs/{configId}': {
    put: { body: mailSharingHttp.transferConfigInput, reply: mailSharingHttp.transferConfigView, description: 'J4: update a transfer configuration (edit level).' },
    delete: { reply: mailSharingHttp.okView, description: 'J4: delete a transfer configuration (delete level).' } },
  '/mail/applications/{applicationId}/transfers': {
    post: { body: mailSharingHttp.manualTransferInput, reply: mailSharingHttp.transferResult, status: 201, description: 'J4: manually transfer one message into up to two target applications (records created with source mail); per-target results are logged (edit level).' } },
  '/mail/applications/{applicationId}/transfer-logs': {
    get: { query: z.strictObject({ messageId: identifier.optional() }), reply: mailSharingHttp.transferLogList, description: 'J4: transfer execution log (succeeded/failed) of one mail application.' } },
  '/mail/transfer-logs/{logId}/retry': {
    post: { reply: mailSharingHttp.transferResult, status: 201, description: 'J4: retry a failed transfer from its frozen request snapshot (edit level on the mail application).' } },
  '/records/{recordId}/mail': {
    get: { query: mailSharingHttp.recordMailQuery, reply: mailSharingHttp.recordMailList, description: 'J4: mails transferred into one record (record detail panel); entries the caller cannot view in the mail application are hidden.' } },
};

function schema(value: z.ZodType, io: 'input' | 'output' = 'output'): SchemaObject {
  const { $schema: _version, ...document } = z.toJSONSchema(value, { target: 'openapi-3.0', io, unrepresentable: 'any' });
  return document as SchemaObject;
}

function queryParameters(value: z.ZodType): ParameterObject[] {
  const object = schema(value, 'input');
  const variants = (object.anyOf ?? object.oneOf ?? [object]) as SchemaObject[];
  const properties = Object.assign({}, ...variants.map((entry) => entry.properties)) as NonNullable<SchemaObject['properties']>;
  return Object.entries(properties).map(([name, schema]) => ({
    name, in: 'query', schema, required: variants.every((entry) => entry.required?.includes(name)),
  }));
}

function jsonResponse(description: string, response: z.ZodType): ResponseObject {
  return { description, content: { 'application/json': { schema: schema(response) } } };
}

function apply(path: string, method: Method, operation: OperationObject) {
  const contract = contracts[path]?.[method];
  if (!contract) throw new Error('Missing OpenAPI contract for ' + method + ' ' + path);
  if (contract.description) operation.description = contract.description;
  const configured = operation.parameters ?? [];
  const queries = contract.query ? queryParameters(contract.query) : [];
  operation.parameters = [...configured.filter((parameter) => '$ref' in parameter || parameter.in !== 'query'), ...queries];
  for (const parameter of operation.parameters) {
    if (!('$ref' in parameter) && parameter.in === 'path') parameter.schema = parameter.name === 'version'
      ? { type: 'integer', minimum: 1, maximum: 2147483647 }
      : parameter.name === 'key'
        // X-W5: `key` is an external primary key -- an arbitrary string
        // or integer on the external side, never a SuzuBase uuid.
        ? { type: 'string', minLength: 1, maxLength: 2048 }
        : { type: 'string', format: 'uuid' };
  }
  const binary: SchemaObject = { type: 'string', format: 'binary' };
  if (contract.formBody) {
    operation.requestBody = { required: true, content: { 'application/x-www-form-urlencoded': { schema: schema(contract.formBody, 'input') } } };
  }
  if (contract.body || contract.binaryBody) {
    operation.requestBody = {
      required: !contract.optionalBody, content: contract.binaryBody
        ? { 'application/octet-stream': { schema: binary } }
        : { 'application/json': { schema: schema(contract.body!, 'input') } },
    };
  }
  const status = contract.status ?? (method === 'post' ? 201 : 200);
  const success: ResponseObject = contract.download ? {
    description: 'Download',
    headers: { 'Content-Disposition': { schema: { type: 'string' }, description: 'Attachment filename' } },
    content: Object.fromEntries(contract.download.map((media) => [
      media, { schema: media === 'application/json' ? schema(contract.reply!) : binary },
    ])),
  } : jsonResponse('Success', contract.reply!);
  operation.responses[String(status)] = success;
  if (contract.body || contract.binaryBody || contract.formBody || contract.query || path.includes('{')) operation.responses['400'] = jsonResponse('Invalid input', errorSchema);
  if (operation.security?.length) {
    operation.responses['401'] = jsonResponse('Invalid or expired credentials', errorSchema);
    operation.responses['403'] = jsonResponse('Permission denied', errorSchema);
    if (path.includes('{')) operation.responses['404'] = jsonResponse('Resource unavailable', errorSchema);
  }
  if (path === '/auth/login') operation.responses['401'] = jsonResponse('Credentials or verification code rejected', errorSchema);
  if (path === '/health' || ['/search/global', records + '/search', records + '/aggregates', applications + '/aggregates/query', csv + '/export', applications + '/permissions/preview'].includes(path)) {
    operation.responses['503'] = jsonResponse('Unavailable or query timed out', errorSchema);
  }
  if (contract.conflict) operation.responses['409'] = jsonResponse('Conflict', contract.conflict);
}

export function completeOpenApi(document: OpenAPIObject) {
  const methods = ['get', 'post', 'put', 'patch', 'delete'] as const;
  for (const [path, item] of Object.entries(document.paths)) {
    for (const method of methods) {
      const operation = item[method];
      if (operation) apply(path, method, operation);
    }
  }
  return document;
}
